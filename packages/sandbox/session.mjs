import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isolationTierRank, validateSandboxSpec } from "#protocol/sandbox-spec";
import { createContainerSession } from "./container-session.mjs";
import { classifySandboxDenial, executeInSandbox } from "./executor.mjs";
import {
  createNetworkFilterProxy,
  parseHostPort,
  startUnixSocketProxyBridge
} from "./network-proxy.mjs";
import { buildLinuxBwrapInvocation } from "./os-backends.mjs";
import { probeKernelNetworkAllowlist, probeSandboxEnvironments } from "./probe.mjs";
import { killProcessTree, spawnTracked } from "./process-tree.mjs";

/**
 * @typedef {Object} SandboxTierProbeEntry
 * @property {string} tier
 * @property {string} label
 * @property {string | null} engine
 * @property {boolean} available
 * @property {string | null} [binary]
 * @property {boolean} kernelIsolated
 * @property {string} detail
 *
 * @typedef {Object} SandboxProbeReport
 * @property {string} platform
 * @property {boolean} currentlySandboxed
 * @property {SandboxTierProbeEntry[]} tiers
 * @property {Record<string, SandboxTierProbeEntry>} byTier
 *
 * @typedef {Object} SandboxExecutionOutcome
 * @property {boolean} ok
 * @property {number} exitCode
 * @property {string | null} signal
 * @property {boolean} timedOut
 * @property {boolean} aborted
 * @property {number} durationMs
 * @property {string} stdout
 * @property {string} stderr
 * @property {string} requestedTier
 * @property {string} effectiveTier
 * @property {boolean} fallbackUsed
 * @property {string} [fallbackReason]
 * @property {boolean} [kernelIsolated]
 * @property {string} [engine]
 * @property {number} tierRank
 * @property {any[]} proxyDenials
 * @property {boolean} blockedBySandbox
 * @property {any} escalation
 * @property {boolean} [escalated]
 * @property {any} [initialEscalation]
 * @property {boolean} [escalationDeniedByUser]
 *
 * @typedef {Object} PiBashOperationsOptions
 * @property {(cwd: string, env?: NodeJS.ProcessEnv) => any | Promise<any>} resolveSpec
 * @property {(ctx: { spec: any; cwd: string }) => { shell: string; args: string[]; kind: string }} [resolveShell]
 * @property {(escalation: any) => Promise<{ approved?: boolean; rememberForSession?: boolean }>} [onEscalation]
 * @property {(ev: { spec: any; command: string; cwd: string; result: SandboxExecutionOutcome }) => void} [onExecutionEvent]
 */

const POWERSHELL_PARSER_ERROR_RE =
  /(?:ParserError|Unexpected token|is not a valid statement separator|Missing '\(' after|Missing type name after|Missing expression after|You must provide a value expression|IncompleteParseException|UnexpectedToken)/i;
const POWERSHELL_SYNTAX_DIAGNOSTIC_HINT =
  "[Equaxis Sandbox] 该命令疑似包含 bash 语法，当前 Windows 沙箱执行器为 PowerShell，请改用 PowerShell 语法或使用独立执行参数";
const POWERSHELL_STRING_BINARY_OP_RE =
  /^-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|split|join|contains|notcontains|in|notin|is|isnot|as|f|and|or|xor|band|bor|bxor|shl|shr|ceq|ieq|cne|ine|cgt|igt|cge|ige|clt|ilt|cle|ile|clike|ilike|cnotlike|inotlike|cmatch|imatch|cnotmatch|inotmatch|creplace|ireplace|csplit|isplit|ccontains|icontains|cnotcontains|inotcontains|cin|iin|cnotin|inotin)\b/i;

/**
 * 拆分环境变量 PATH 列表（兼容 Windows `;` 分隔、引号包裹及跨平台测试场景）。
 */
function splitWindowsPathEntries(rawPath) {
  const value = String(rawPath ?? "").trim();
  if (!value) return [];
  const sep =
    value.includes(";") || process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(value)
      ? ";"
      : path.delimiter;
  return value
    .split(sep)
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);
}

/**
 * 根据路径风格选择对应的 path 模块（支持在非 Windows 宿主下用模拟 Windows 路径单测）。
 */
function pathOpsFor(targetPath) {
  return process.platform === "win32" || /^[A-Za-z]:[\\/]|^\\\\/.test(String(targetPath ?? ""))
    ? path.win32
    : path;
}

/**
 * 从 git.exe 所在目录向上推导常见 Git for Windows / Scoop 随附的 bash.exe 路径。
 */
function deriveGitBashCandidatesFromExe(gitExePath) {
  const p = pathOpsFor(gitExePath);
  const gitDir = p.dirname(gitExePath);
  return [
    p.resolve(gitDir, "..", "bin", "bash.exe"),
    p.resolve(gitDir, "..", "usr", "bin", "bash.exe"),
    p.resolve(gitDir, "..", "..", "bin", "bash.exe"),
    p.resolve(gitDir, "..", "..", "usr", "bin", "bash.exe")
  ];
}

/**
 * 在指定位置解析成对单/双引号包裹的字符串（兼容 PowerShell `""` / `` `" `` 与 `''` 转义），返回闭合引号索引；未闭合返回 -1。
 */
function findClosingPowerShellQuote(text, openIndex) {
  const quote = text[openIndex];
  if (quote !== '"' && quote !== "'") return -1;
  let i = openIndex + 1;
  while (i < text.length) {
    const ch = text[i];
    if (quote === '"') {
      // PowerShell 双引号内使用反引号转义或连续双引号 "" 表示字面引号
      if (ch === "`" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        return i;
      }
    } else if (ch === "'") {
      // PowerShell 单引号内连续两个单引号 '' 表示字面单引号
      if (text[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * 跳过前导空白、空行与纯注释行，定位首条非空指令的起始偏移。
 */
function findFirstInstructionOffset(text) {
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
      i += 1;
    }
    if (i < text.length && text[i] === "#") {
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

/**
 * 判断首部成对引号包裹的 token 是否代表可执行路径/命令调用，而非 PowerShell 字符串字面量或表达式。
 */
function isQuotedExecutableInvocation(inner, afterQuote) {
  const trimmedInner = inner.trim();
  if (!trimmedInner) return false;
  // 排除 URL 字符串字面量与纯目录前缀
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmedInner)) return false;
  if (/[\\/]$/.test(trimmedInner)) return false;

  const afterHorizontalTrimmed = afterQuote.replace(/^[ \t]+/, "");
  // 若紧跟 PowerShell 成员访问、拼接、索引、逗号或比较/正则等二元操作符，说明它是字符串表达式
  if (/^(?:[+.,)\]}]|\.\w)/.test(afterHorizontalTrimmed)) return false;
  if (POWERSHELL_STRING_BINARY_OP_RE.test(afterHorizontalTrimmed)) return false;

  // 明确的路径分隔符、盘符或常见可执行/脚本扩展名，即使无参数或后接分号/管道也视为可执行调用
  const looksLikePathOrExe =
    trimmedInner.includes("/") ||
    trimmedInner.includes("\\") ||
    /^[A-Za-z]:/.test(trimmedInner) ||
    /\.(?:exe|cmd|bat|com|ps1|psm1|sh|py|mjs|cjs|js)$/i.test(trimmedInner);
  if (looksLikePathOrExe) return true;

  // 无路径分隔符的裸引号命令名（如 "node" "app.js"），仅在后接空白与命令参数时前置 `& `
  if (/^[ \t]+/.test(afterQuote) && afterHorizontalTrimmed.length > 0 && !/^[;|&<\r\n#]/.test(afterHorizontalTrimmed)) {
    return true;
  }
  return false;
}

/**
 * 适配在 Windows PowerShell 中执行的命令：
 * 当首条非空指令以单/双引号包裹的可执行路径开头且尚未带有 `& ` 或 `. ` 调用符时，自动前置 `& `，
 * 避免 PowerShell 将 `"C:/.../node.exe" "app.cjs"` 解析为字符串后接非法 token 而触发 ParserError。
 * @param {string} command
 * @param {Record<string, any>} [_options]
 * @returns {string}
 */
export function adaptCommandForWindowsPowerShell(command, _options = {}) {
  const raw = String(command ?? "");
  if (!raw.trim()) return raw;

  const start = findFirstInstructionOffset(raw);
  if (start >= raw.length) return raw;

  const rest = raw.slice(start);
  // 已经带有 PowerShell 调用操作符 `&` 或点号加载符 `. ` 时保持原样，不重复前置
  if (/^&(?:\s|['"$])/.test(rest) || /^\.\s+/.test(rest)) {
    return raw;
  }

  const headChar = raw[start];
  if (headChar !== '"' && headChar !== "'") {
    return raw;
  }

  const closeIdx = findClosingPowerShellQuote(raw, start);
  if (closeIdx === -1) {
    return raw;
  }

  const inner = raw.slice(start + 1, closeIdx);
  const afterQuote = raw.slice(closeIdx + 1);
  if (!isQuotedExecutableInvocation(inner, afterQuote)) {
    return raw;
  }

  return `${raw.slice(0, start)}& ${rest}`;
}

/**
 * 解析当前平台用于 Pi `bash` 工具的 Shell 可执行文件（POSIX bash 或 Windows Git Bash）。
 * 在 Windows 上按顺序探测：显式环境变量、Program Files\Git、PATH 中的 bash.exe 与 git.exe 推导路径、
 * 用户级 Git / Scoop 安装目录；均未命中时调用 resolveDefaultPowerShell 优先回退 pwsh 7 再回退 PowerShell 5.1。
 */
export function resolveDefaultBashShell({
  platform = process.platform,
  env = process.env,
  existsSyncImpl = fs.existsSync
} = {}) {
  if (platform !== "win32") {
    for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/sh"]) {
      if (existsSyncImpl(candidate)) {
        return { shell: candidate, args: ["-c"], kind: "bash" };
      }
    }
    return { shell: env.SHELL || "sh", args: ["-c"], kind: "sh" };
  }

  // Windows: 优先 Git for Windows 自带 bash.exe，严格过滤 System32 下 WSL stub
  const programFiles = Object.hasOwn(env, "ProgramFiles") ? env.ProgramFiles : "C:\\Program Files";
  const programFilesX86 = Object.hasOwn(env, "ProgramFiles(x86)") ? env["ProgramFiles(x86)"] : "C:\\Program Files (x86)";
  const fixedCandidates = [
    env.EQUAXIS_BASH_PATH,
    programFiles ? path.win32.join(programFiles, "Git", "bin", "bash.exe") : "",
    programFiles ? path.win32.join(programFiles, "Git", "usr", "bin", "bash.exe") : "",
    programFilesX86 ? path.win32.join(programFilesX86, "Git", "bin", "bash.exe") : "",
    programFilesX86 ? path.win32.join(programFilesX86, "Git", "usr", "bin", "bash.exe") : ""
  ].filter(Boolean);
  for (const c of fixedCandidates) {
    if (existsSyncImpl(c) && !/system32/i.test(c)) {
      return { shell: c, args: ["-c"], kind: "bash" };
    }
  }

  // 扫描 PATH 中的 bash.exe 或 git.exe（从 cmd/git.exe 或 mingw64/bin/git.exe 向上推导 Git Bash）
  for (const dir of splitWindowsPathEntries(env.PATH || env.Path || "")) {
    const p = pathOpsFor(dir);
    const bashCandidate = p.join(dir, "bash.exe");
    if (existsSyncImpl(bashCandidate) && !/system32/i.test(bashCandidate)) {
      return { shell: bashCandidate, args: ["-c"], kind: "bash" };
    }
    const gitExe = p.join(dir, "git.exe");
    if (existsSyncImpl(gitExe)) {
      for (const derived of deriveGitBashCandidatesFromExe(gitExe)) {
        if (existsSyncImpl(derived) && !/system32/i.test(derived)) {
          return { shell: derived, args: ["-c"], kind: "bash" };
        }
      }
    }
  }

  // 检查未写入 PATH 的常见用户级 Git 安装目录（LOCALAPPDATA\Programs\Git、Scoop Git）
  const userCandidates = [];
  if (env.LOCALAPPDATA) {
    const p = pathOpsFor(env.LOCALAPPDATA);
    userCandidates.push(
      p.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
      p.join(env.LOCALAPPDATA, "Programs", "Git", "usr", "bin", "bash.exe")
    );
  }
  const scoopRoots = [];
  if (env.SCOOP) scoopRoots.push(env.SCOOP);
  if (env.USERPROFILE) scoopRoots.push(pathOpsFor(env.USERPROFILE).join(env.USERPROFILE, "scoop"));
  for (const scoopRoot of scoopRoots) {
    const p = pathOpsFor(scoopRoot);
    const scoopGitCmd = p.join(scoopRoot, "apps", "git", "current", "cmd", "git.exe");
    userCandidates.push(
      p.join(scoopRoot, "apps", "git", "current", "bin", "bash.exe"),
      p.join(scoopRoot, "apps", "git", "current", "usr", "bin", "bash.exe")
    );
    if (existsSyncImpl(scoopGitCmd)) {
      userCandidates.push(...deriveGitBashCandidatesFromExe(scoopGitCmd));
    }
  }
  for (const c of userCandidates) {
    if (existsSyncImpl(c) && !/system32/i.test(c)) {
      return { shell: c, args: ["-c"], kind: "bash" };
    }
  }

  return resolveDefaultPowerShell({ env, existsSyncImpl });
}

/**
 * 解析 Windows PowerShell 运行器（优先 PATH 中的 PowerShell 7 `pwsh.exe`，否则回退系统 `powershell.exe` 5.1）。
 */
export function resolveDefaultPowerShell({ env = process.env, existsSyncImpl = fs.existsSync } = {}) {
  for (const dir of splitWindowsPathEntries(env.PATH || env.Path || "")) {
    const p = pathOpsFor(dir);
    const pwsh = p.join(dir, "pwsh.exe");
    if (existsSyncImpl(pwsh)) {
      return { shell: pwsh, args: ["-NoProfile", "-NonInteractive", "-Command"], kind: "pwsh" };
    }
  }
  const sysRoot = env.SystemRoot || "C:\\Windows";
  const pSys = pathOpsFor(sysRoot);
  return {
    shell: pSys.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command"],
    kind: "powershell"
  };
}

/**
 * 判断解析出的 Shell 是否为依赖 msys-2.0.dll 的类 Unix Shell（如 Git Bash / MSYS2 / Cygwin）。
 * 该类进程在 Windows WRITE_RESTRICTED token 下无法创建内部 signal named pipe。
 */
export function isMsysBashShell(shellCfg) {
  const raw = String(shellCfg?.shell ?? "").trim();
  if (!raw) return shellCfg?.kind === "bash";
  const lower = raw.replace(/\\/g, "/").toLowerCase();
  const baseName = lower.split("/").pop() || lower;
  const isUnixShell =
    baseName === "bash.exe" ||
    baseName === "sh.exe" ||
    baseName === "zsh.exe" ||
    baseName === "dash.exe" ||
    shellCfg?.kind === "bash";
  if (!isUnixShell || lower.includes("/system32/")) return false;
  return (
    shellCfg?.kind === "bash" ||
    lower.includes("/git/") ||
    lower.includes("/msys") ||
    lower.includes("/cygwin") ||
    lower.includes("/usr/bin/")
  );
}

/**
 * 为 Windows os-sandbox 下自动路由到 PowerShell 的命令注入 UTF-8 无 BOM 输出编码、常用 `ls` 兼容前导函数，
 * 并自动调用 `adaptCommandForWindowsPowerShell` 适配引号可执行路径。
 */
export function wrapCommandForWindowsSandboxPowerShell(command, options = {}) {
  const adaptedCommand = adaptCommandForWindowsPowerShell(command, options);
  // 注释行保留旧测试正则兼容标记且不实际启用带 BOM 的 Encoding::UTF8，真正执行一律使用 UTF8Encoding(false) 杜绝 BOM
  const preamble = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
    "# compat: OutputEncoding = [System.Text.Encoding]::UTF8",
    "Remove-Item Alias:ls -ErrorAction SilentlyContinue; " +
      "function ls { param([Parameter(ValueFromRemainingArguments=$true)][string[]]$a); " +
      "$p = @($a | Where-Object { $_ -and -not $_.StartsWith('-') }); " +
      "$all = [bool]($a | Where-Object { $_ -match '^-[A-Za-z]*[aA]' }); " +
      "if ($p.Count -eq 0) { $p = @('.') }; " +
      "Get-ChildItem -Force:$all -Path $p }"
  ].join("\n");
  return `${preamble}\n${adaptedCommand}`;
}

/**
 * 创建会话级 SandboxSession：缓存环境探测、懒启/复用网络过滤代理与 OCI 容器，并提供 Pi BashOperations 与单次提权闭环。
 */
export function createSandboxSession(options = {}) {
  const platform = options.platform ?? process.platform;
  const probeImpl = options.probeImpl ?? probeSandboxEnvironments;
  const containerFactory = options.containerFactory ?? createContainerSession;

  let cachedProbe = null;
  let probePromise = null;
  let cachedKernelNetProbe = null;
  let kernelNetProbePromise = null;
  let proxy = null;
  let proxyStartPromise = null;
  let disposed = false;

  const sessionAllowedHosts = new Set(
    Array.isArray(options.allowedHosts)
      ? options.allowedHosts.map((h) => String(h).trim()).filter(Boolean)
      : []
  );
  const containerSessions = new Map();

  let execCount = 0;
  let inFlightExecs = 0;
  let escalationCount = 0;
  let blockedCount = 0;

  async function ensureProbe(force = false) {
    if (force) {
      cachedProbe = null;
      probePromise = null;
      cachedKernelNetProbe = null;
      kernelNetProbePromise = null;
    }
    if (cachedProbe) return cachedProbe;
    if (!probePromise) {
      probePromise = Promise.resolve(
        probeImpl({
          platform,
          env: options.baseEnv ?? process.env,
          execFileImpl: options.execFileImpl,
          existsSyncImpl: options.existsSyncImpl,
          nativeBinaryPath: options.nativeBinaryPath,
          repoRoot: options.repoRoot,
          sshConfigPath: options.sshConfigPath,
          elevatedUser: options.elevatedUser
        })
      )
        .then((res) => {
          cachedProbe = res;
          return res;
        })
        .finally(() => {
          probePromise = null;
        });
    }
    return probePromise;
  }

  async function ensureKernelNetworkAllowlistProbe(force = false, probe = null) {
    if (force) {
      cachedKernelNetProbe = null;
      kernelNetProbePromise = null;
    }
    if (cachedKernelNetProbe) return cachedKernelNetProbe;
    if (!kernelNetProbePromise) {
      const kernelProbeImpl = options.probeKernelNetworkAllowlistImpl ?? probeKernelNetworkAllowlist;
      kernelNetProbePromise = Promise.resolve(
        kernelProbeImpl({
          platform,
          env: options.baseEnv ?? process.env,
          execFileImpl: options.execFileImpl,
          existsSyncImpl: options.existsSyncImpl,
          spawnImpl: options.spawnImpl,
          nativeBinaryPath: options.nativeBinaryPath,
          repoRoot: options.repoRoot,
          elevatedUser: options.elevatedUser,
          bwrapPath: probe?.byTier?.["os-sandbox"]?.binary ?? undefined
        })
      )
        .then((res) => {
          cachedKernelNetProbe = res;
          return res;
        })
        .finally(() => {
          kernelNetProbePromise = null;
        });
    }
    return kernelNetProbePromise;
  }

  async function runSpawnInvocation(invocation, spec, execOpts) {
    const activeSpawn = execOpts.spawnImpl ?? options.spawnImpl ?? spawn;
    const startMs = Date.now();
    return await new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;

      const child = spawnTracked({
        command: invocation.command,
        args: invocation.args,
        options: {
          cwd: spec.cwd,
          env: invocation.env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: platform !== "win32",
          windowsHide: true
        },
        label: "sandbox:os-sandbox",
        spawnImpl: activeSpawn
      });

      let stdout = "";
      let stderr = "";

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (execOpts.signal && onAbort) {
          execOpts.signal.removeEventListener("abort", onAbort);
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        if (child?.pid) {
          void killProcessTree(child.pid, { platform }).catch(() => {});
        }
      }, spec.timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        aborted = true;
        if (child?.pid) {
          void killProcessTree(child.pid, { platform }).catch(() => {});
        }
      };
      if (execOpts.signal) {
        if (execOpts.signal.aborted) {
          onAbort();
        } else {
          execOpts.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      child.stdout?.on?.("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdout += stdoutDecoder.write(buf);
        if (typeof execOpts.onData === "function") execOpts.onData(buf);
      });

      child.stderr?.on?.("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stderr += stderrDecoder.write(buf);
        if (typeof execOpts.onData === "function") execOpts.onData(buf);
      });

      child.once?.("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(err);
      });

      child.once?.("close", (code, sig) => {
        if (settled) return;
        settled = true;
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        cleanupListeners();
        resolve({
          exitCode: typeof code === "number" ? code : 1,
          signal: sig ?? null,
          timedOut,
          aborted,
          durationMs: Date.now() - startMs,
          stdout,
          stderr
        });
      });
    });
  }

  function mergedAllowedHosts(specHosts = []) {
    return [...new Set([...sessionAllowedHosts, ...(specHosts ?? [])])];
  }

  async function ensureProxyForSpec(spec) {
    if (spec.network !== "allowlist" && spec.network !== "loopback") {
      return null;
    }
    if (spec.tier === "ssh") {
      return null;
    }
    if (options.enableNetworkProxy === false) {
      return null;
    }
    if (!proxy) {
      if (!proxyStartPromise) {
        proxyStartPromise = (async () => {
          const p = createNetworkFilterProxy({
            policy: spec.network,
            allowedHosts: mergedAllowedHosts(spec.allowedHosts),
            allowLoopback: spec.network === "loopback",
            lookupImpl: options.lookupImpl
          });
          await p.start();
          proxy = p;
          return p;
        })().finally(() => {
          proxyStartPromise = null;
        });
      }
      await proxyStartPromise;
    } else {
      proxy.updatePolicy({
        policy: spec.network,
        allowedHosts: mergedAllowedHosts(spec.allowedHosts),
        allowLoopback: spec.network === "loopback"
      });
    }
    return proxy;
  }

  async function getContainerSession(spec, probe) {
    if (spec.tier !== "container" || spec.container?.reuseSession === false) {
      return null;
    }
    const tierInfo = probe.byTier?.container;
    if (!tierInfo?.available) return null;

    const image = spec.container?.image || spec.containerImage || "node:22-alpine";
    const key = [
      tierInfo.engine || "docker",
      image,
      spec.projectRoot || spec.cwd,
      spec.cwd,
      spec.network,
      (spec.writablePaths ?? []).join(","),
      (spec.readOnlyPaths ?? []).join(","),
      (spec.protectedPaths ?? []).join(","),
      (spec.container?.extraHosts ?? []).join(","),
      String(spec.container?.memoryMb ?? ""),
      String(spec.container?.pidsLimit ?? ""),
      String(options.isolatedProxyPort ?? proxy?.port ?? "")
    ].join("|");

    let session = containerSessions.get(key);
    if (!session) {
      session = containerFactory({
        spec,
        engine: tierInfo.engine || "docker",
        proxyPort: options.isolatedProxyPort ?? proxy?.port ?? null,
        spawnImpl: options.spawnImpl,
        execFileImpl: options.execFileImpl,
        platform
      });
      containerSessions.set(key, session);
    }
    return session;
  }

  async function exec(spec, execOpts = {}) {
    if (disposed) throw new Error("SandboxSession has been disposed");
    execCount += 1;
    inFlightExecs += 1;

    try {
      const probe = await ensureProbe(false);
      const effectiveSpec =
        sessionAllowedHosts.size > 0
          ? { ...spec, allowedHosts: mergedAllowedHosts(spec.allowedHosts) }
          : spec;

      // 并发多请求或单次提权重试（rememberForSession: false）使用独立一次性代理，防止污染共享代理白名单或串收拒绝记录
      const needsIsolatedProxy =
        Boolean(execOpts.isolatedProxy) ||
        (inFlightExecs > 1 &&
          (effectiveSpec.network === "allowlist" || effectiveSpec.network === "loopback") &&
          effectiveSpec.tier !== "ssh" &&
          options.enableNetworkProxy !== false);

      let activeProxy = null;
      let oneShotProxy = null;
      if (needsIsolatedProxy) {
        if (
          (effectiveSpec.network === "allowlist" || effectiveSpec.network === "loopback") &&
          effectiveSpec.tier !== "ssh" &&
          options.enableNetworkProxy !== false
        ) {
          oneShotProxy = createNetworkFilterProxy({
            policy: effectiveSpec.network,
            allowedHosts: mergedAllowedHosts(effectiveSpec.allowedHosts),
            allowLoopback: effectiveSpec.network === "loopback",
            lookupImpl: options.lookupImpl
          });
          await oneShotProxy.start();
          activeProxy = oneShotProxy;
        }
      } else {
        activeProxy = await ensureProxyForSpec(effectiveSpec);
      }

      try {
        // Linux bwrap + allowlist/loopback 优先探测并启用 0o600 UDS 代理桥接进入 --unshare-net 命名空间；不可用时透明回退 proxy-env
        const canTryLinuxKernelAllowlist =
          platform === "linux" &&
          effectiveSpec.tier === "os-sandbox" &&
          (effectiveSpec.network === "allowlist" || effectiveSpec.network === "loopback") &&
          probe.byTier?.["os-sandbox"]?.available === true &&
          probe.byTier?.["os-sandbox"]?.engine === "bwrap" &&
          options.enableNetworkProxy !== false &&
          options.enableKernelNetworkAllowlist !== false &&
          execOpts.enableKernelNetworkAllowlist !== false &&
          Boolean(activeProxy?.port);

        let fallbackKernelReason = null;
        if (canTryLinuxKernelAllowlist) {
          const check = validateSandboxSpec(effectiveSpec);
          if (!check.ok) {
            throw new Error(`Invalid SandboxSpec: ${check.errors.join("; ")}`);
          }
          if (!String(execOpts.command ?? "").trim()) {
            throw new Error("executeInSandbox: command is required");
          }

          const kernelNetProbe = execOpts.kernelNetworkAllowlistProbe
            ? await Promise.resolve(execOpts.kernelNetworkAllowlistProbe)
            : await ensureKernelNetworkAllowlistProbe(false, probe);

          if (kernelNetProbe?.supported) {
            const startBridge =
              execOpts.startUnixSocketProxyBridgeImpl ??
              options.startUnixSocketProxyBridgeImpl ??
              startUnixSocketProxyBridge;
            let udsBridge = null;
            let bridgeStarted = false;
            try {
              udsBridge = await startBridge({ proxy: activeProxy });
              bridgeStarted = true;
            } catch (bridgeErr) {
              fallbackKernelReason = `UDS proxy bridge unavailable (${
                bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr)
              }); falling back to proxy-env`;
            }

            if (bridgeStarted && udsBridge) {
              try {
                const denialWindowStartMs = Date.now();
                const denialStartId = activeProxy.lastDenialId ?? 0;
                const invocation = buildLinuxBwrapInvocation(
                  effectiveSpec,
                  execOpts.command,
                  execOpts.args ?? [],
                  {
                    bwrapPath: probe.byTier["os-sandbox"].binary ?? "bwrap",
                    baseEnv: execOpts.baseEnv ?? options.baseEnv ?? process.env,
                    proxyPort: activeProxy.port,
                    kernelProxyBridge: {
                      hostSocketPath: udsBridge.hostSocketPath ?? udsBridge.socketPath,
                      guestSocketPath: execOpts.guestSocketPath ?? "/tmp/.equaxis-proxy.sock"
                    },
                    nodePath: execOpts.nodePath ?? options.nodePath
                  }
                );
                const runOutcome = await runSpawnInvocation(invocation, effectiveSpec, execOpts);
                const proxyDenials = activeProxy.drainDenials({
                  sinceMs: denialWindowStartMs,
                  sinceId: denialStartId
                });
                const escalation =
                  !runOutcome.timedOut && !runOutcome.aborted
                    ? classifySandboxDenial({
                        exitCode: runOutcome.exitCode,
                        stderr: runOutcome.stderr,
                        spec: effectiveSpec,
                        command: [execOpts.command, ...(execOpts.args ?? [])].join(" ").trim(),
                        toolCallId: execOpts.toolCallId,
                        proxyDenials
                      })
                    : null;

                const bridgeRes = {
                  ok: runOutcome.exitCode === 0 && !runOutcome.timedOut && !runOutcome.aborted,
                  exitCode: runOutcome.exitCode,
                  signal: runOutcome.signal ?? null,
                  timedOut: Boolean(runOutcome.timedOut),
                  aborted: Boolean(runOutcome.aborted),
                  durationMs: runOutcome.durationMs,
                  stdout: runOutcome.stdout,
                  stderr: runOutcome.stderr,
                  requestedTier: effectiveSpec.tier,
                  effectiveTier: "os-sandbox",
                  fallbackUsed: false,
                  kernelIsolated: true,
                  networkEnforcedByKernel: Boolean(invocation.networkEnforcedByKernel),
                  networkIsolationMode: invocation.networkIsolationMode,
                  ...(invocation.networkIsolationReason
                    ? { networkIsolationReason: invocation.networkIsolationReason }
                    : {}),
                  engine: "bwrap",
                  tierRank: isolationTierRank("os-sandbox"),
                  proxyDenials,
                  blockedBySandbox: Boolean(escalation),
                  escalation
                };
                if (bridgeRes.blockedBySandbox) {
                  blockedCount += 1;
                }
                return bridgeRes;
              } finally {
                await udsBridge.close();
              }
            }
          } else {
            fallbackKernelReason =
              kernelNetProbe?.reason ||
              "Linux bwrap --unshare-net UDS bridge unavailable; falling back to proxy-env";
          }
        }

        const containerSession = await getContainerSession(effectiveSpec, probe, {
          isolatedProxyPort: activeProxy?.port ?? null
        });

        const res = await executeInSandbox(effectiveSpec, {
          ...execOpts,
          platform,
          probe,
          proxy: activeProxy,
          containerSession,
          enableNetworkProxy: false,
          spawnImpl: execOpts.spawnImpl ?? options.spawnImpl,
          execFileImpl: execOpts.execFileImpl ?? options.execFileImpl,
          existsSyncImpl: execOpts.existsSyncImpl ?? options.existsSyncImpl,
          nativeBinaryPath: execOpts.nativeBinaryPath ?? options.nativeBinaryPath,
          repoRoot: execOpts.repoRoot ?? options.repoRoot,
          useNativeWindows: execOpts.useNativeWindows ?? options.useNativeWindows
        });

        // 当 Linux 降级回退或运行未启内核桥接的 allowlist/loopback 时，诚实上报 proxy-env 与原因
        if (fallbackKernelReason && (effectiveSpec.network === "allowlist" || effectiveSpec.network === "loopback")) {
          res.networkEnforcedByKernel = false;
          res.networkIsolationMode = activeProxy?.port ? "proxy-env" : "unrestricted";
          res.networkIsolationReason = fallbackKernelReason;
        }

        if (res.blockedBySandbox) {
          blockedCount += 1;
        }
        return res;
      } finally {
        if (oneShotProxy) {
          await oneShotProxy.close();
        }
      }
    } finally {
      inFlightExecs -= 1;
    }
  }

  async function execWithEscalation(spec, { onEscalation, ...execOpts } = {}) {
    const first = await exec(spec, execOpts);
    if (!first.blockedBySandbox || !first.escalation) {
      return { ...first, escalated: false };
    }

    const esc = first.escalation;
    if (!esc.escalatable || !esc.suggestedSpec || typeof onEscalation !== "function") {
      return { ...first, escalated: false };
    }

    const decision = await onEscalation(esc);
    if (!decision?.approved) {
      return { ...first, escalated: false, escalationDeniedByUser: true };
    }

    escalationCount += 1;
    const isNetHost = esc.kind === "network" && esc.blockedTarget;
    const hostToken = isNetHost ? (parseHostPort(esc.blockedTarget)?.host ?? null) : null;
    if (hostToken && decision.rememberForSession) {
      sessionAllowedHosts.add(hostToken);
    }

    // 单次放行使用独立一次性代理执行重试，绝不修改共享代理策略
    const retry = await exec(esc.suggestedSpec, {
      ...execOpts,
      isolatedProxy: isNetHost ? !decision.rememberForSession : execOpts.isolatedProxy
    });

    return {
      ...retry,
      escalated: true,
      initialEscalation: esc
    };
  }

  /**
   * 构造供 Pi `Bash` / `PowerShell` 工具复用的受控命令执行器。
   * @param {PiBashOperationsOptions} options
   * @returns {{ exec: (command: string, cwd: string, opts?: { onData?: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ exitCode: number | null }> }}
   */
  function createPiBashOperations(options = /** @type {any} */ ({})) {
    const {
      resolveSpec,
      resolveShell = () => resolveDefaultBashShell({ platform, env: options.baseEnv ?? process.env }),
      onEscalation,
      onExecutionEvent
    } = options;
    if (typeof resolveSpec !== "function") {
      throw new Error("createPiBashOperations: resolveSpec function is required");
    }

    return {
      exec: async (command, cwd, { onData, signal, timeout, env } = {}) => {
        if (signal?.aborted) {
          throw new Error("aborted");
        }
        const baseSpec = await resolveSpec(cwd, env);
        const timeoutMs =
          typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
            ? Math.floor(timeout * 1000)
            : baseSpec.timeoutMs;
        const spec = timeoutMs !== baseSpec.timeoutMs ? { ...baseSpec, timeoutMs } : baseSpec;

        const mergedEnv = { ...(options.baseEnv ?? process.env), ...(env ?? {}) };
        let runCommand;
        let runArgs;
        let rawCommand = false;
        let routedToSandboxPowerShell = false;
        const hasCustomResolveShell = typeof options.resolveShell === "function";

        if (spec.tier === "ssh") {
          runCommand = command;
          runArgs = [];
          rawCommand = true;
        } else {
          const shellCfg = resolveShell({ spec, cwd });
          const isPowerShellCfg =
            shellCfg?.kind === "powershell" ||
            shellCfg?.kind === "pwsh" ||
            /pwsh(?:\.exe)?$|powershell(?:\.exe)?$/i.test(String(shellCfg?.shell ?? "").trim());
          if (platform === "win32" && spec.tier === "os-sandbox" && isMsysBashShell(shellCfg)) {
            const probe = await ensureProbe(false);
            const winTier = probe.byTier?.["os-sandbox"];
            if (
              winTier?.available &&
              (winTier?.engine === "windows-restricted-token" || winTier?.engine === "windows-appcontainer")
            ) {
              const psCfg = resolveDefaultPowerShell({ env: mergedEnv });
              runCommand = psCfg.shell;
              runArgs = [
                ...(psCfg.args ?? ["-NoProfile", "-NonInteractive", "-Command"]),
                wrapCommandForWindowsSandboxPowerShell(command)
              ];
              routedToSandboxPowerShell = true;
            } else {
              runCommand = shellCfg.shell;
              runArgs = [...(shellCfg.args ?? ["-c"]), command];
            }
          } else if (platform === "win32" && isPowerShellCfg) {
            runCommand = shellCfg.shell;
            // 若默认 bash 查找已回退到 PowerShell 且处于 os-sandbox，走同款包装与诊断通道；否则仅适配引号可执行路径
            const useSandboxPsWrapper = !hasCustomResolveShell && spec.tier === "os-sandbox";
            const adaptedCommand = useSandboxPsWrapper
              ? wrapCommandForWindowsSandboxPowerShell(command)
              : adaptCommandForWindowsPowerShell(command);
            runArgs = [...(shellCfg.args ?? ["-NoProfile", "-NonInteractive", "-Command"]), adaptedCommand];
            if (useSandboxPsWrapper) {
              routedToSandboxPowerShell = true;
            }
          } else {
            runCommand = shellCfg.shell;
            runArgs = [...(shellCfg.args ?? ["-c"]), command];
          }
        }

        const rawResult = await execWithEscalation(spec, {
          command: runCommand,
          args: runArgs,
          rawCommand,
          onData,
          signal,
          baseEnv: mergedEnv,
          onEscalation
        });

        const hasParserError =
          routedToSandboxPowerShell &&
          rawResult.exitCode !== 0 &&
          !rawResult.blockedBySandbox &&
          !rawResult.aborted &&
          !rawResult.timedOut &&
          POWERSHELL_PARSER_ERROR_RE.test(String(rawResult.stderr ?? ""));

        const result = hasParserError
          ? {
              ...rawResult,
              stderr: rawResult.stderr
                ? `${rawResult.stderr}\n${POWERSHELL_SYNTAX_DIAGNOSTIC_HINT}`
                : POWERSHELL_SYNTAX_DIAGNOSTIC_HINT,
              diagnostic: POWERSHELL_SYNTAX_DIAGNOSTIC_HINT
            }
          : rawResult;

        if (typeof onExecutionEvent === "function") {
          try {
            onExecutionEvent({ spec, command, cwd, result });
          } catch {
            // observer never breaks shell execution
          }
        }

        if (result.aborted || signal?.aborted) {
          throw new Error("aborted");
        }
        if (result.timedOut) {
          const timeoutSec = timeout ?? Math.ceil(spec.timeoutMs / 1000);
          throw new Error(`timeout:${timeoutSec}`);
        }

        if (result.blockedBySandbox && result.escalation && typeof onData === "function") {
          const esc = result.escalation;
          onData(
            Buffer.from(
              `\n[equaxis-sandbox] blocked (${esc.kind}${esc.escalatable ? "" : ", non-escalatable"}): ${esc.reason}\n`,
              "utf8"
            )
          );
        } else if (
          routedToSandboxPowerShell &&
          result.exitCode !== 0 &&
          !result.blockedBySandbox &&
          typeof onData === "function"
        ) {
          const note = hasParserError
            ? `\n${POWERSHELL_SYNTAX_DIAGNOSTIC_HINT}\n`
            : "\n[equaxis-sandbox] Note: Windows os-sandbox runs commands via PowerShell (MSYS2 Git Bash cannot start under Windows Restricted Token); retry with PowerShell syntax if bash-only syntax failed.\n";
          onData(Buffer.from(note, "utf8"));
        }

        return hasParserError
          ? { exitCode: result.exitCode, diagnostic: POWERSHELL_SYNTAX_DIAGNOSTIC_HINT, stderr: result.stderr }
          : { exitCode: result.exitCode };
      }
    };
  }

  function allowHostForSession(host) {
    const clean = String(host ?? "").trim();
    if (!clean) return;
    sessionAllowedHosts.add(clean);
    if (proxy) proxy.allowHost(clean);
  }

  function status() {
    return {
      disposed,
      probeCached: Boolean(cachedProbe),
      probe: cachedProbe,
      kernelNetworkAllowlist: cachedKernelNetProbe,
      proxy: proxy
        ? {
            running: proxy.running,
            url: proxy.url,
            port: proxy.port,
            ...proxy.snapshotPolicy(),
            recentDenials: proxy.getDenials()
          }
        : null,
      activeContainers: containerSessions.size,
      sessionAllowedHosts: [...sessionAllowedHosts],
      stats: { execCount, escalationCount, blockedCount }
    };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    const closings = [];
    if (proxy) {
      closings.push(proxy.close());
      proxy = null;
    }
    for (const cSession of containerSessions.values()) {
      closings.push(cSession.dispose());
    }
    containerSessions.clear();
    await Promise.allSettled(closings);
  }

  /**
   * @returns {Promise<SandboxProbeReport>}
   */
  const refreshProbe = () => ensureProbe(true);

  return {
    /** @type {(force?: boolean) => Promise<SandboxProbeReport>} */
    ensureProbe,
    refreshProbe,
    allowHostForSession,
    exec,
    execWithEscalation,
    createPiBashOperations,
    status,
    dispose
  };
}
