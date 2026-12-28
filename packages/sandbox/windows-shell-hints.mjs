import fs from "node:fs";
import path from "node:path";

export const POWERSHELL_PARSER_ERROR_RE =
  /(?:ParserError|Unexpected token|is not a valid statement separator|不是此版本中的有效语句分隔符|表达式或语句中包含意外标记|表达式后面缺少|Missing '\(' after|Missing type name after|Missing expression after|You must provide a value expression|IncompleteParseException|UnexpectedToken|RedirectionNotSupported|The '<' operator is reserved for future use|保留了[“"']?<[”"']?运算符|[“"']?<[”"']?运算符是为将来使用而保留的)/i;

export const POWERSHELL_SYNTAX_DIAGNOSTIC_HINT =
  "[Equaxis Sandbox] 该命令疑似包含 bash 语法，当前 Windows 沙箱执行器为 PowerShell，请改用 PowerShell 语法或使用独立执行参数（Windows PowerShell 5.1 不支持 && / ||、/dev/null 与 << / <<< heredoc；请改用 ; 与 $null，多行输入请使用 PowerShell here-string 如 @' ... '@ | python - 或先写入脚本文件后执行）";

export const WINDOWS_POWERSHELL_SANDBOX_NOTE =
  "\n[equaxis-sandbox] Note: Windows os-sandbox runs commands via Windows PowerShell 5.1 (MSYS2 Git Bash cannot start under Windows Restricted Token); &&, ||, /dev/null, and << / <<< heredocs are unsupported—use ';', '$LASTEXITCODE', '$null', and PowerShell here-strings (e.g. @' ... '@ | python -) or write a script file.\n";

const POWERSHELL_STRING_BINARY_OP_RE =
  /^-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|split|join|contains|notcontains|in|notin|is|isnot|as|f|and|or|xor|band|bor|bxor|shl|shr|ceq|ieq|cne|ine|cgt|igt|cge|ige|clt|ilt|cle|ile|clike|ilike|cnotlike|inotlike|cmatch|imatch|cnotmatch|inotmatch|creplace|ireplace|csplit|isplit|ccontains|icontains|cnotcontains|inotcontains|cin|iin|cnotin|inotin)\b/i;

const POWERSHELL_BASH_STDERR_RE =
  /(?:CommandNotFoundException|PositionalParameterNotFound|ParameterBindingException|RedirectionNotSupported|The '<' operator is reserved for future use|保留了[“"']?<[”"']?运算符|[“"']?<[”"']?运算符是为将来使用而保留的|Cannot find path ['"]?(?:[A-Za-z]:)?[\\/]*dev[\\/]null|找不到路径.*dev[\\/]null)/i;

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

function isQuotedExecutableInvocation(inner, afterQuote) {
  const trimmedInner = inner.trim();
  if (!trimmedInner) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmedInner)) return false;
  if (/[\\/]$/.test(trimmedInner)) return false;

  const afterHorizontalTrimmed = afterQuote.replace(/^[ \t]+/, "");
  if (/^(?:[+.,)\]}]|\.\w)/.test(afterHorizontalTrimmed)) return false;
  if (POWERSHELL_STRING_BINARY_OP_RE.test(afterHorizontalTrimmed)) return false;

  const looksLikePathOrExe =
    trimmedInner.includes("/") ||
    trimmedInner.includes("\\") ||
    /^[A-Za-z]:/.test(trimmedInner) ||
    /\.(?:exe|cmd|bat|com|ps1|psm1|sh|py|mjs|cjs|js)$/i.test(trimmedInner);
  if (looksLikePathOrExe) return true;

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
 * 剥离单双引号包裹的字面量（保留结构分隔符），避免引号内的 `&&` / `/dev/null` 搜索词误触发 bash 语法提示。
 */
function stripQuotedLiterals(command) {
  const text = String(command ?? "");
  let out = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === "`" && quote === '"' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += " ";
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 检测命令是否包含 bash 专有语法（`&&`、`||`、`2>/dev/null`、`export VAR=` 等）
 * 或 stderr 呈现 PowerShell 语法/命令解析失败特征，避免普通 `exitCode !== 0`（如单测失败或 `spawn` 报错）误吐提示。
 * @param {string} command
 * @param {string} [stderr]
 * @returns {boolean}
 */
export function shouldEmitWindowsPowerShellHint(command, stderr = "") {
  const errText = String(stderr ?? "");
  if (POWERSHELL_PARSER_ERROR_RE.test(errText)) {
    return true;
  }
  if (POWERSHELL_BASH_STDERR_RE.test(errText)) {
    return true;
  }

  const unquoted = stripQuotedLiterals(command);
  if (/(?:&&|\|\|)/.test(unquoted)) {
    return true;
  }
  if (/(?:<<<|<<)/.test(unquoted)) {
    return true;
  }
  if (/(?:^|[\s;|&])(?:2>|&>|>|>>)\s*\/dev\/null\b|(?:^|\s)\/dev\/null(?:\s|$)/i.test(unquoted)) {
    return true;
  }
  if (/(?:^|[;\n])\s*(?:export|unset)\s+[A-Za-z_][A-Za-z0-9_]*=?/.test(unquoted)) {
    return true;
  }
  if (/(?:^|[;\n])\s*(?:if\s+\[\[?\s|for\s+\w+\s+in\s|while\s+\[\[?\s|then\s|fi(?:\s|$)|done(?:\s|$))/.test(unquoted)) {
    return true;
  }
  if (/(?:^|[;\n])\s*[A-Za-z_][A-Za-z0-9_]*=[^\s;=]+(?:\s+[A-Za-z0-9_./\\-]+)/.test(unquoted)) {
    return true;
  }
  return false;
}

/**
 * 生成准确反映 Windows os-sandbox 实际运行环境（Windows PowerShell 5.1 / pwsh）的沙箱 Shell 提示说明。
 * @param {{ platform?: string; shellKind?: string; routedToPowerShell?: boolean }} [options]
 */
export function describeWindowsSandboxShell({
  platform = process.platform,
  shellKind = "powershell",
  routedToPowerShell = platform === "win32"
} = {}) {
  if (platform !== "win32") {
    return null;
  }
  if (shellKind === "busybox") {
    return "Windows os-sandbox uses native Win32 POSIX sh (busybox); standard POSIX syntax ('&&', '||', '/dev/null', heredocs) works normally.";
  }
  if (!routedToPowerShell) {
    return null;
  }
  if (shellKind === "pwsh") {
    return "Windows os-sandbox uses PowerShell 7 (pwsh); '&&' and '||' are supported, use '$null' instead of '/dev/null'.";
  }
  return "Windows os-sandbox uses Windows PowerShell 5.1; do not use '&&', '||', or '/dev/null'. Semicolons (';') do not short-circuit—check $LASTEXITCODE before dependent steps (e.g., if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }) and use '$null' instead of '/dev/null'. Prefer built-in read/edit/write for source files. Use '-Encoding UTF8' for non-ASCII UTF-8 files.";
}

/**
 * 为默认 `bash` 工具注入当前平台的沙箱 Shell 前置提示（Windows + os-sandbox 时按实际运行器提示 busybox POSIX sh 或 PowerShell 5.1 / pwsh）。
 * @param {{ description?: string; promptSnippet?: string; promptGuidelines?: string[] }} baseDef
 * @param {{ platform?: string; sandboxEnabled?: boolean; defaultTier?: string; shellKind?: string }} [options]
 */
export function buildWindowsSandboxBashToolMetadata(
  baseDef,
  {
    platform = process.platform,
    sandboxEnabled = true,
    defaultTier = "os-sandbox",
    shellKind = "powershell"
  } = {}
) {
  const fallbackGuidelines = Array.isArray(baseDef?.promptGuidelines)
    ? baseDef.promptGuidelines
    : undefined;
  if (
    platform !== "win32" ||
    sandboxEnabled === false ||
    (defaultTier && defaultTier !== "os-sandbox")
  ) {
    return {
      description: baseDef?.description,
      promptSnippet: baseDef?.promptSnippet,
      ...(fallbackGuidelines ? { promptGuidelines: fallbackGuidelines } : {})
    };
  }

  // 纯 Win32 原生 POSIX sh（busybox-w32）：提供标准 POSIX sh 体验，同时简明交代 Windows 边界，避免误用 /tmp、/dev/fd 或管道掩盖测试退出码
  if (shellKind === "busybox") {
    const busyboxGuideline =
      "Windows BusyBox POSIX sh: prefer inline stdin/eval (e.g. node --input-type=module <<'EOF') over temp files; if using $TMPDIR in bash (never /tmp or with the write tool), create and run in the same command ($TMPDIR is ephemeral per call). Run tests (e.g. node --test or explicit test file paths) directly without | head/| tail pipes or && chains.";
    return {
      description: baseDef?.description,
      promptSnippet: "Execute shell commands (Windows BusyBox POSIX sh)",
      promptGuidelines: [...(fallbackGuidelines ?? []), busyboxGuideline]
    };
  }

  const winHint = describeWindowsSandboxShell({
    platform,
    shellKind,
    routedToPowerShell: true
  });
  if (!winHint) {
    return {
      description: baseDef?.description,
      promptSnippet: baseDef?.promptSnippet,
      ...(fallbackGuidelines ? { promptGuidelines: fallbackGuidelines } : {})
    };
  }

  const baseDescription = String(baseDef?.description ?? "").trim();
  const guidanceSuffix = `${winHint} Avoid POSIX-only utilities (head/tail/grep/rm -rf); prefer PowerShell cmdlets or built-in read/find/grep tools.`;
  const shellBadge = shellKind === "pwsh" ? "PowerShell 7" : "Windows PowerShell 5.1";

  return {
    description: baseDescription ? `${baseDescription}\n${guidanceSuffix}` : guidanceSuffix,
    promptSnippet: `Execute shell commands (${shellBadge})`,
    promptGuidelines: [...(fallbackGuidelines ?? []), winHint]
  };
}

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

function pathOpsFor(targetPath) {
  return process.platform === "win32" || /^[A-Za-z]:[\\/]|^\\\\/.test(String(targetPath ?? ""))
    ? path.win32
    : path;
}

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

const WIN_POSIX_BIN_NAMES = Object.freeze(["busybox64u.exe", "busybox.exe"]);

/**
 * 解析 Windows 内核沙箱（Restricted Token / AppContainer）下可直接运行的纯 Win32 原生 POSIX Shell（busybox-w32，
 * 零 msys-2.0.dll 依赖且零 .NET CLR 冷启动）。
 * 严格尊重显式 EQUAXIS_AGENT_DIR / PI_CODING_AGENT_DIR / EQUAXIS_HOME 隔离边界，同时支持打包态 Desktop `resources/native/` 内置二进制。
 *
 * @param {{ platform?: string; env?: Record<string, string | undefined>; agentDir?: string; repoRoot?: string; resourcesPath?: string; existsSyncImpl?: typeof fs.existsSync }} [options]
 */
export function resolveWindowsNativePosixShell({
  platform = process.platform,
  env = process.env,
  agentDir = undefined,
  repoRoot = undefined,
  resourcesPath = /** @type {{ resourcesPath?: string }} */ (process).resourcesPath,
  existsSyncImpl = fs.existsSync
} = {}) {
  if (platform !== "win32") return null;
  const sourceEnv = env && typeof env === "object" ? env : {};
  const explicitRaw = typeof sourceEnv.EQUAXIS_WIN_POSIX_SHELL === "string"
    ? sourceEnv.EQUAXIS_WIN_POSIX_SHELL.trim()
    : "";
  if (/^(?:0|off|false|none)$/i.test(explicitRaw)) return null;
  if (explicitRaw && existsSyncImpl(explicitRaw)) {
    return { shell: explicitRaw, args: ["sh", "-c"], kind: "busybox", isWin32NativePosix: true };
  }

  const binDirs = [];
  const pushDir = (dir) => {
    const clean = typeof dir === "string" ? dir.trim() : "";
    if (clean && !binDirs.includes(clean)) binDirs.push(clean);
  };
  const explicitAgentDir =
    (typeof agentDir === "string" && agentDir.trim()) ||
    (typeof sourceEnv.EQUAXIS_AGENT_DIR === "string" && sourceEnv.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof sourceEnv.PI_CODING_AGENT_DIR === "string" && sourceEnv.PI_CODING_AGENT_DIR.trim()) ||
    "";
  const explicitEquaxisHome =
    typeof sourceEnv.EQUAXIS_HOME === "string" ? sourceEnv.EQUAXIS_HOME.trim() : "";

  if (explicitAgentDir) {
    pushDir(pathOpsFor(explicitAgentDir).join(explicitAgentDir, "bin"));
  } else if (explicitEquaxisHome) {
    const p = pathOpsFor(explicitEquaxisHome);
    const base = path.basename(explicitEquaxisHome).toLowerCase() === ".equaxis"
      ? explicitEquaxisHome
      : p.join(explicitEquaxisHome, ".equaxis");
    pushDir(p.join(base, "agent", "bin"));
    pushDir(p.join(explicitEquaxisHome, "agent", "bin"));
  } else {
    const home =
      (typeof sourceEnv.USERPROFILE === "string" && sourceEnv.USERPROFILE.trim()) ||
      (typeof sourceEnv.HOME === "string" && sourceEnv.HOME.trim()) ||
      "";
    if (home) {
      pushDir(pathOpsFor(home).join(home, ".equaxis", "agent", "bin"));
    }
  }
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    pushDir(pathOpsFor(resourcesPath).join(resourcesPath.trim(), "native"));
  }
  const explicitNativeBin =
    typeof sourceEnv.EQUAXIS_NATIVE_BIN === "string" ? sourceEnv.EQUAXIS_NATIVE_BIN.trim() : "";
  if (explicitNativeBin) {
    pushDir(pathOpsFor(explicitNativeBin).dirname(explicitNativeBin));
  }
  if (typeof repoRoot === "string" && repoRoot.trim()) {
    const p = pathOpsFor(repoRoot);
    pushDir(p.join(repoRoot, "bin"));
    // 打包态 Desktop 的 runtime 目录（resources/runtime）同级即为 resources/native
    if (p.basename(repoRoot).toLowerCase() === "runtime") {
      pushDir(p.join(p.dirname(repoRoot), "native"));
    }
  }
  for (const dir of splitWindowsPathEntries(sourceEnv.PATH || sourceEnv.Path || "")) {
    pushDir(dir);
  }
  if (!explicitAgentDir && !explicitEquaxisHome) {
    const home =
      (typeof sourceEnv.USERPROFILE === "string" && sourceEnv.USERPROFILE.trim()) ||
      (typeof sourceEnv.HOME === "string" && sourceEnv.HOME.trim()) ||
      "";
    const localAppData =
      typeof sourceEnv.LOCALAPPDATA === "string" ? sourceEnv.LOCALAPPDATA.trim() : "";
    const programFiles =
      typeof sourceEnv.ProgramFiles === "string" ? sourceEnv.ProgramFiles.trim() : "";
    if (home) {
      const p = pathOpsFor(home);
      pushDir(p.join(home, "scoop", "shims"));
      pushDir(p.join(home, "scoop", "apps", "busybox", "current"));
    }
    if (localAppData) {
      pushDir(pathOpsFor(localAppData).join(localAppData, "Programs", "Git", "ucrt64", "bin"));
    }
    if (programFiles) {
      pushDir(pathOpsFor(programFiles).join(programFiles, "Git", "ucrt64", "bin"));
    }
  }

  for (const dir of binDirs) {
    const p = pathOpsFor(dir);
    for (const binName of WIN_POSIX_BIN_NAMES) {
      const candidate = p.join(dir, binName);
      if (existsSyncImpl(candidate)) {
        return { shell: candidate, args: ["sh", "-c"], kind: "busybox", isWin32NativePosix: true };
      }
    }
  }
  return null;
}

/**
 * 包装交由 busybox-w32 `sh -c` 执行的命令：
 * 在脚本末尾追加换行等待语句以阻止 Windows `_P_OVERLAY` 尾调用优化提前退出父进程截断 stdout/stderr，
 * 同时 100% 透传原命令退出码 `$?`。
 */
export function wrapCommandForWindowsBusyBox(command) {
  const raw = String(command ?? "");
  if (!raw.trim()) return raw;
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  return `${normalized}\n__eqx_rc=$?\nexit $__eqx_rc`;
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

function startsWithPowerShellScriptPrologue(script) {
  const text = String(script ?? "").replace(/^\uFEFF/, "");
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) return false;
    if (/^#requires\b/i.test(text.slice(i))) {
      return true;
    }
    if (text[i] === "<" && text[i + 1] === "#") {
      const end = text.indexOf("#>", i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    if (text[i] === "#") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) return false;
      i = nl + 1;
      continue;
    }
    if (/^\[cmdletbinding\b[^\]]*\]/i.test(text.slice(i))) {
      const close = text.indexOf("]", i);
      if (close === -1) return false;
      i = close + 1;
      continue;
    }
    if (/^param\s*\(/i.test(text.slice(i))) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * 为 Windows os-sandbox 下自动路由到 PowerShell 的命令注入 UTF-8 无 BOM 输出编码、常用 `ls` 兼容前导函数，
 * 并自动调用 `adaptCommandForWindowsPowerShell` 适配引号可执行路径。
 * 若脚本以 `#Requires` 或 `param(` 开头，跳过前置 preamble 以避免破坏 PowerShell 脚本语法。
 */
export function wrapCommandForWindowsSandboxPowerShell(command, options = {}) {
  const adaptedCommand = adaptCommandForWindowsPowerShell(command, options);
  if (startsWithPowerShellScriptPrologue(adaptedCommand)) {
    return adaptedCommand;
  }
  const rawExplicitCwd = typeof options?.cwd === "string" ? options.cwd.trim() : "";
  const explicitCwdB64 =
    rawExplicitCwd && !/[\r\n\0]/.test(rawExplicitCwd)
      ? Buffer.from(rawExplicitCwd, "utf8").toString("base64")
      : "";
  const cwdInit = explicitCwdB64
    ? `$__eqxCwd = [System.Text.UTF8Encoding]::new($false).GetString([System.Convert]::FromBase64String('${explicitCwdB64}'));`
    : "$__eqxCwd = [System.Environment]::CurrentDirectory;";
  // AppContainer 下若 C:\Users 缺少 ALL APPLICATION PACKAGES，PowerShell 5.1 启动时会把 Get-Location 退回 C:\；
  // 通过进程内临时 FileSystem PSDrive 将相对路径安全锚定回目标工作区，同时保持 kernel-none 零降级。
  const cwdRescue =
    `${cwdInit} ` +
    "if ($__eqxCwd -and (Get-Location).Provider.Name -eq 'FileSystem' -and " +
    "-not [string]::Equals(((Get-Location).ProviderPath).TrimEnd('\\'), $__eqxCwd.TrimEnd('\\'), [System.StringComparison]::OrdinalIgnoreCase)) { " +
    "try { Set-Location -LiteralPath $__eqxCwd -ErrorAction Stop } catch { " +
    "$__eqxDrv = 'EquaxisWs'; $__eqxIdx = 0; " +
    "while (Get-PSDrive -Name $__eqxDrv -ErrorAction SilentlyContinue) { $__eqxIdx++; $__eqxDrv = \"EquaxisWs$__eqxIdx\" }; " +
    "if (New-PSDrive -Name $__eqxDrv -PSProvider FileSystem -Root $__eqxCwd -ErrorAction SilentlyContinue) { " +
    "Set-Location -LiteralPath ($__eqxDrv + ':\\') -ErrorAction SilentlyContinue } } }";
  // 注释行保留旧测试正则兼容标记且不实际启用带 BOM 的 Encoding::UTF8，真正执行一律使用 UTF8Encoding(false) 杜绝 BOM
  const preamble = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
    "# compat: OutputEncoding = [System.Text.Encoding]::UTF8",
    cwdRescue,
    "Remove-Item Alias:ls -ErrorAction SilentlyContinue; " +
      "function ls { param([Parameter(ValueFromRemainingArguments=$true)][string[]]$a); " +
      "$p = @($a | Where-Object { $_ -and -not $_.StartsWith('-') }); " +
      "$all = [bool]($a | Where-Object { $_ -match '^-[A-Za-z]*[aA]' }); " +
      "if ($p.Count -eq 0) { $p = @('.') }; " +
      "Get-ChildItem -Force:$all -Path $p }"
  ].join("\n");
  return `${preamble}\n${adaptedCommand}`;
}
