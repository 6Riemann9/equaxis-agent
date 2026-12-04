import fs from "node:fs";
import path from "node:path";
import { createContainerSession } from "./container-session.mjs";
import { executeInSandbox } from "./executor.mjs";
import { createNetworkFilterProxy, parseHostPort } from "./network-proxy.mjs";
import { probeSandboxEnvironments } from "./probe.mjs";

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

/**
 * 解析当前平台用于 Pi `bash` 工具的 Shell 可执行文件（POSIX bash 或 Windows Git Bash）。
 */
export function resolveDefaultBashShell({ platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32") {
    for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/sh"]) {
      if (fs.existsSync(candidate)) {
        return { shell: candidate, args: ["-c"], kind: "bash" };
      }
    }
    return { shell: env.SHELL || "sh", args: ["-c"], kind: "sh" };
  }

  // Windows: 优先 Git for Windows 自带 bash.exe，避免踩到 WSL System32/bash.exe
  const candidates = [
    env.EQUAXIS_BASH_PATH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe"
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { shell: c, args: ["-c"], kind: "bash" };
    }
  }

  for (const dir of String(env.PATH || env.Path || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "bash.exe");
    if (fs.existsSync(candidate) && !/system32/i.test(candidate)) {
      return { shell: candidate, args: ["-c"], kind: "bash" };
    }
  }

  return {
    shell: path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command"],
    kind: "powershell"
  };
}

/**
 * 解析 Windows PowerShell 运行器。
 */
export function resolveDefaultPowerShell({ env = process.env } = {}) {
  for (const dir of String(env.PATH || env.Path || "").split(path.delimiter)) {
    if (!dir) continue;
    const pwsh = path.join(dir, "pwsh.exe");
    if (fs.existsSync(pwsh)) {
      return { shell: pwsh, args: ["-NoProfile", "-NonInteractive", "-Command"], kind: "pwsh" };
    }
  }
  return {
    shell: path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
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
 * 为 Windows os-sandbox 下自动路由到 PowerShell 的命令注入 UTF-8 输出与常用 `ls` 兼容前导函数。
 */
export function wrapCommandForWindowsSandboxPowerShell(command) {
  const preamble =
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
    "Remove-Item Alias:ls -ErrorAction SilentlyContinue; " +
    "function ls { param([Parameter(ValueFromRemainingArguments=$true)][string[]]$a); " +
    "$p = @($a | Where-Object { $_ -and -not $_.StartsWith('-') }); " +
    "$all = [bool]($a | Where-Object { $_ -match '^-[A-Za-z]*[aA]' }); " +
    "if ($p.Count -eq 0) { $p = @('.') }; " +
    "Get-ChildItem -Force:$all -Path $p }";
  return `${preamble}\n${command}`;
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

        if (spec.tier === "ssh") {
          runCommand = command;
          runArgs = [];
          rawCommand = true;
        } else {
          const shellCfg = resolveShell({ spec, cwd });
          if (platform === "win32" && spec.tier === "os-sandbox" && isMsysBashShell(shellCfg)) {
            const probe = await ensureProbe(false);
            const winTier = probe.byTier?.["os-sandbox"];
            if (winTier?.available && winTier?.engine === "windows-restricted-token") {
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
          } else {
            runCommand = shellCfg.shell;
            runArgs = [...(shellCfg.args ?? ["-c"]), command];
          }
        }

        const result = await execWithEscalation(spec, {
          command: runCommand,
          args: runArgs,
          rawCommand,
          onData,
          signal,
          baseEnv: mergedEnv,
          onEscalation
        });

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
          onData(
            Buffer.from(
              "\n[equaxis-sandbox] Note: Windows os-sandbox runs commands via PowerShell (MSYS2 Git Bash cannot start under Windows Restricted Token); retry with PowerShell syntax if bash-only syntax failed.\n",
              "utf8"
            )
          );
        }

        return { exitCode: result.exitCode };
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
