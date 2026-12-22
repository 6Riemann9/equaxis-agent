/**
 * Shell AST 词法与语义共享常量、PowerShell 反混淆与基础校验工具。
 */

export const MAX_AST_DEPTH = 10;

export const POWERSHELL_CMDLET_PREFIXES = new Set([
  "get", "set", "add", "clear", "out", "new", "copy", "move", "remove", "rename",
  "invoke", "start", "stop", "restart", "export", "import", "write", "read",
  "foreach", "where", "select", "convertfrom", "convertto", "test", "resolve",
  "split", "join", "format", "measure", "compare", "sort", "group", "tee"
]);

export const POWERSHELL_HOSTS = new Set(["powershell", "powershell.exe", "pwsh", "pwsh.exe"]);
export const BASH_SHELL_HOSTS = new Set(["bash", "sh", "zsh", "dash", "ash", "ksh", "mksh"]);
export const SCRIPT_INTERPRETERS = new Set(["node", "nodejs", "python", "python3", "python2", "ruby", "perl", "php", "deno", "bun"]);

export const KNOWN_POWERSHELL_DEOBFUSCATED_WORDS = new Set([
  "iex", "invoke-expression", "iwr", "invoke-webrequest", "irm", "invoke-restmethod",
  "curl", "wget", "bash", "sh", "zsh", "pwsh", "pwsh.exe", "powershell", "powershell.exe",
  "set-content", "add-content", "clear-content", "out-file", "remove-item", "new-item",
  "copy-item", "move-item", "rename-item", "set-item", "start-process", "export-csv",
  "export-clixml", "stop-computer", "restart-computer", "stop-process", "spps",
  "format-volume", "clear-disk", "initialize-disk", "set-executionpolicy",
  "ri", "clc", "sc", "ac", "saps", "rm", "del", "sudo", "chmod",
  "chown", "mkfs", "diskpart", "format", "-e", "-en", "-enc", "-enco", "-encod",
  "-encode", "-encoded", "-encodedc", "-encodedco", "-encodedcom", "-encodedcomm",
  "-encodedcomma", "-encodedcomman", "-encodedcommand", "-c", "-co", "-com", "-comm",
  "-comma", "-comman", "-command"
]);

export const MUTATING_FILE_COMMANDS = new Set([
  "cp", "mv", "copy", "move", "xcopy", "robocopy", "mklink", "ren", "rename",
  "del", "erase", "rm", "rmdir", "rd", "touch", "truncate", "shred", "ln",
  "install", "chmod", "chown", "rsync", "tee", "dd", "unlink"
]);

export const POWERSHELL_WRITE_CMDLETS = new Set([
  "set-content", "sc", "add-content", "ac", "clear-content", "clc", "out-file",
  "new-item", "ni", "copy-item", "cpi", "move-item", "mi", "remove-item", "ri",
  "rename-item", "rni", "set-item", "si", "export-csv", "epcsv", "export-clixml",
  "export-alias"
]);

export const WRAPPER_COMMANDS = new Set([
  "sudo", "doas", "pkexec", "runas", "nohup", "time", "nice", "command", "builtin", "exec", "env"
]);

export const BASH_CONTROL_PREFIXES = new Set(["then", "else", "do"]);

/** 提取路径末段并转为小写，用于统一命令名匹配（避免切分 `::` 静态方法括号参数内的路径分隔符）。 */
export function normalizeCommandBasename(rawToken) {
  const token = String(rawToken ?? "").trim();
  if (!token) return "";
  const parenIdx = token.indexOf("(");
  const head = parenIdx > 0 ? token.slice(0, parenIdx) : token;
  if (head.includes("::")) {
    return token.toLowerCase();
  }
  if (head.includes("/") || head.includes("\\")) {
    const base = head.split(/[\\/]/).pop() ?? head;
    return (parenIdx > 0 ? `${base}${token.slice(parenIdx)}` : base).toLowerCase();
  }
  return token.toLowerCase();
}

/** 去除 PowerShell 反引号转义，还原诸如 ``i`ex`` / ``c`url`` 的真实语义词。 */
export function deobfuscatePowerShellText(raw) {
  let out = "";
  const str = String(raw ?? "");
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === "`" && i + 1 < str.length) {
      i += 1;
      out += str[i];
      continue;
    }
    out += str[i];
  }
  return out;
}

/** 判定参数是否属于 PowerShell `-EncodedCommand`（含 `/` 前缀与合法最短缩写 `-e`..`-encodedcommand`）。 */
export function isPowerShellEncodedFlag(rawFlag) {
  const normalized = deobfuscatePowerShellText(String(rawFlag ?? "")).trim().toLowerCase();
  const bare = normalized.split(/[:=]/)[0];
  if (!bare || (bare[0] !== "-" && bare[0] !== "/")) return false;
  const name = bare.slice(1);
  if (!name) return false;
  return "encodedcommand".startsWith(name);
}

/** 判定参数是否属于 PowerShell `-Command` 缩写（`-c`..`-command`）。 */
export function isPowerShellCommandFlag(rawFlag) {
  const normalized = deobfuscatePowerShellText(String(rawFlag ?? "")).trim().toLowerCase();
  const bare = normalized.split(/[:=]/)[0];
  if (!bare || (bare[0] !== "-" && bare[0] !== "/")) return false;
  const name = bare.slice(1);
  if (!name) return false;
  return "command".startsWith(name);
}

/** 判定参数是否属于 PowerShell 前缀选项（如 `-Path`、`-RedirectStandardOutput` 等）。 */
export function matchesPowerShellFlag(rawFlag, fullFlagName) {
  const normalized = deobfuscatePowerShellText(String(rawFlag ?? "")).trim().toLowerCase();
  const bare = normalized.split(/[:=]/)[0];
  if (!bare || (bare[0] !== "-" && bare[0] !== "/")) return false;
  const name = bare.slice(1);
  return name.length >= 1 && fullFlagName.toLowerCase().startsWith(name);
}

export function isPowerShellVerbNoun(name) {
  const idx = name.indexOf("-");
  if (idx <= 0 || idx === name.length - 1) return false;
  const verb = name.slice(0, idx).toLowerCase();
  return POWERSHELL_CMDLET_PREFIXES.has(verb);
}

export function isDigitString(text) {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

export function isWordBoundaryTerminator(ch) {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "<" ||
    ch === ">" ||
    ch === "(" ||
    ch === ")" ||
    ch === "{" ||
    ch === "}"
  );
}

/** 尝试将 PowerShell `-EncodedCommand` 的 Base64 UTF-16LE 载荷安全解码为可读文本。 */
export function tryDecodeEncodedCommand(payload) {
  if (typeof payload !== "string") return null;
  const trimmed = payload.trim().replace(/^["']|["']$/g, "");
  if (trimmed.length < 4 || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) {
    return null;
  }
  try {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length < 2) return null;
    // PowerShell 原生使用 UTF-16LE；若偶数字节且高字节多为 0x00，优先按 utf16le 解码
    let zeroHighBytes = 0;
    const pairs = Math.floor(buf.length / 2);
    for (let i = 1; i < buf.length; i += 2) {
      if (buf[i] === 0) zeroHighBytes += 1;
    }
    const decoded = pairs > 0 && zeroHighBytes >= Math.ceil(pairs * 0.5)
      ? buf.toString("utf16le")
      : buf.toString("utf8");
    const clean = decoded.replace(/\0+$/g, "");
    if (!clean || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(clean)) {
      return null;
    }
    return clean;
  } catch {
    // catch-ok: 非法 Base64 或解码失败时返回 null，交由上层保持原编码告警拦截。
    return null;
  }
}

/** 根据字符偏移计算行列号，用于精确报告 `parseError`。 */
export function computeLineColumn(text, index) {
  let line = 1;
  let col = 1;
  const limit = Math.max(0, Math.min(index, text.length));
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return { line, column: col };
}
