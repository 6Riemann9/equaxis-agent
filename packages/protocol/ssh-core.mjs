import { redactSecretText } from "./secrets.mjs";

/**
 * SSH 目标解析、主机/路径/端口安全校验、~/.ssh/config 纯文本解析与隧道参数构造（零外部包依赖）。
 * 供 `#sandbox/ssh-backend`、`src/ssh-remote-workspace.mjs` 与桌面端共享复用。
 */

export const DEFAULT_EQUAXIS_PACKAGE = "equaxis-agent";
export const DEFAULT_MIN_NODE_MAJOR = 22;
export const STRICT_TUNNEL_LOCAL_HOST = "127.0.0.1";
export const STRICT_TUNNEL_REMOTE_HOST = "127.0.0.1";
export const REMOTE_WORKSPACE_CHANNELS = Object.freeze(["file", "diff", "pty", "preview"]);

export const DEFAULT_REMOTE_TUNNEL_SPECS = Object.freeze([
  Object.freeze({
    channel: "file",
    label: "Remote File Bridge",
    localPort: 30241,
    remotePort: 30241
  }),
  Object.freeze({
    channel: "diff",
    label: "Remote Diff / Git Bridge",
    localPort: 30242,
    remotePort: 30242
  }),
  Object.freeze({
    channel: "pty",
    label: "Remote PTY / Terminal Bridge",
    localPort: 30243,
    remotePort: 30243
  }),
  Object.freeze({
    channel: "preview",
    label: "Remote App Preview Bridge",
    localPort: 30244,
    remotePort: 5173
  })
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;|&$`><(){}'"\\\t!*?]/;
const HOST_FORBIDDEN_META_RE = /[;|&$`><(){}'"\\\t!*?/#~]/;
const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9._@:\-\[\]]+$/;
const BRACKETED_IPV6_RE = /^\[[0-9A-Fa-f:.%]+\]$/;
const SAFE_NPM_PKG_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+(?:@[A-Za-z0-9._^~+-]+)?$/;
const SAFE_CHANNEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_STRICT_HOST_KEY_VALUES = new Set(["yes", "no", "accept-new", "ask", "off"]);

/**
 * 递归脱敏 SSH 响应或诊断数据中的凭据信息。
 */
export function sanitizeSshRedacted(value) {
  if (typeof value === "string") {
    return redactSecretText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSshRedacted(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeSshRedacted(v);
    }
    return out;
  }
  return value;
}

function tokenizeSshConfigLine(line) {
  const tokens = [];
  let current = "";
  let inQuotes = false;
  let escapeNext = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === "#") break;
    if (!inQuotes && (ch === " " || ch === "\t")) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isConcreteSshAlias(pattern) {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("!")) return false;
  if (trimmed.includes("*") || trimmed.includes("?")) return false;
  if (trimmed.startsWith("-")) return false;
  return true;
}

/**
 * 只读解析 `~/.ssh/config` 文本，过滤通配符 `*`/`?` 与 `!`，提取 Host alias、HostName、User、Port、IdentityFile。
 */
export function parseSshConfigContent(content) {
  const entries = new Map();
  let activeAliases = [];

  for (const line of String(content ?? "").split(/\r?\n/)) {
    const tokens = tokenizeSshConfigLine(line);
    if (tokens.length === 0) continue;

    let keyword = tokens[0];
    let rest = tokens.slice(1);

    const eqIdx = keyword.indexOf("=");
    if (eqIdx > 0) {
      const rhs = keyword.slice(eqIdx + 1).trim();
      keyword = keyword.slice(0, eqIdx);
      if (rhs) rest = [rhs, ...rest];
    } else if (rest.length > 0 && rest[0] === "=") {
      rest = rest.slice(1);
    } else if (rest.length > 0 && rest[0].startsWith("=")) {
      const trimmedVal = rest[0].slice(1).trim();
      rest = trimmedVal ? [trimmedVal, ...rest.slice(1)] : rest.slice(1);
    }

    const lower = keyword.toLowerCase();
    if (lower === "host") {
      activeAliases = [];
      for (const pattern of rest) {
        if (!isConcreteSshAlias(pattern)) continue;
        const alias = pattern.trim();
        if (!entries.has(alias)) {
          entries.set(alias, { alias });
        }
        activeAliases.push(alias);
      }
      continue;
    }

    if (lower === "match") {
      activeAliases = [];
      continue;
    }

    if (activeAliases.length === 0 || rest.length === 0) continue;
    const value = rest[0].trim();
    if (!value) continue;

    if (lower === "hostname") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.hostName === undefined) entry.hostName = value;
      }
    } else if (lower === "user") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.user === undefined) entry.user = value;
      }
    } else if (lower === "port") {
      const portNum = Number(value);
      if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        for (const alias of activeAliases) {
          const entry = entries.get(alias);
          if (entry && entry.port === undefined) entry.port = portNum;
        }
      }
    } else if (lower === "identityfile") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.identityFile === undefined) entry.identityFile = value;
      }
    }
  }

  return [...entries.values()].map((entry) => ({ ...entry }));
}

/**
 * 严格校验 SSH 目标参数，阻断以 `-` 开头的 OpenSSH 选项注入（如 `-oProxyCommand=...`）。
 */
export function validateSshTarget(sshConfig) {
  if (!sshConfig || typeof sshConfig !== "object" || Array.isArray(sshConfig)) {
    throw new Error("SSH target configuration is required");
  }
  const host = String(sshConfig.host ?? "").trim();
  if (!host || host.startsWith("-") || /[\s\0\r\n]/.test(host)) {
    throw new Error(`Invalid or unsafe SSH host: "${host}"`);
  }
  const user = sshConfig.user !== undefined ? String(sshConfig.user).trim() : undefined;
  if (user !== undefined && (!user || user.startsWith("-") || /[\s\0\r\n]/.test(user))) {
    throw new Error(`Invalid or unsafe SSH user: "${user}"`);
  }
  const port = sshConfig.port !== undefined && sshConfig.port !== null
    ? Number(sshConfig.port)
    : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`Invalid SSH port: ${sshConfig.port}`);
  }
  const identityFile = sshConfig.identityFile !== undefined ? String(sshConfig.identityFile).trim() : undefined;
  if (identityFile !== undefined && (!identityFile || identityFile.startsWith("-") || /[\0\r\n]/.test(identityFile))) {
    throw new Error("Invalid SSH identityFile");
  }
  return { ...sshConfig, host, user, port, identityFile };
}

/**
 * POSIX 单引号安全转义，避免远端命令拼接注入。
 */
export function shellQuotePosix(value) {
  return `'${String(value ?? "").replaceAll("'", "'\\''")}'`;
}

/**
 * 严格校验 SSH 主机别名或 `user@host` 目标，阻断 `-` 前导选项注入、控制字符、通配符与 Shell 元字符。
 */
export function validateSshHostAlias(rawHost) {
  if (typeof rawHost !== "string") {
    throw new Error("Invalid or unsafe SSH host alias: expected non-empty string");
  }
  if (CONTROL_CHAR_RE.test(rawHost)) {
    throw new Error("Invalid or unsafe SSH host alias: control characters are forbidden");
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255 || /\s/.test(trimmed)) {
    throw new Error(`Invalid or unsafe SSH host alias: "${trimmed}"`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Unsafe SSH host alias rejected (must not start with "-"): "${trimmed}"`);
  }
  if (HOST_FORBIDDEN_META_RE.test(trimmed) || !SAFE_SSH_ALIAS_RE.test(trimmed)) {
    throw new Error(`Invalid or unsafe SSH host alias: "${trimmed}"`);
  }
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid or unsafe SSH host alias: "${trimmed}"`);
  }

  const atParts = trimmed.split("@");
  if (atParts.length > 2) {
    throw new Error(`Invalid or unsafe SSH host alias: "${trimmed}"`);
  }
  const userPart = atParts.length === 2 ? atParts[0] : null;
  const hostPart = atParts.length === 2 ? atParts[1] : atParts[0];

  if (userPart !== null) {
    if (!userPart || userPart.startsWith("-") || userPart.includes("[") || userPart.includes("]")) {
      throw new Error(`Invalid or unsafe SSH user in host alias: "${trimmed}"`);
    }
  }
  if (!hostPart || hostPart.startsWith("-") || hostPart === "." || hostPart === "..") {
    throw new Error(`Invalid or unsafe SSH host alias: "${trimmed}"`);
  }
  if ((hostPart.includes("[") || hostPart.includes("]")) && !BRACKETED_IPV6_RE.test(hostPart)) {
    throw new Error(`Invalid or unsafe SSH host alias brackets: "${trimmed}"`);
  }

  return trimmed;
}

/**
 * 拆分 `user@host` 目标字符串。
 */
export function splitSshUserAndHost(validatedHost) {
  const idx = validatedHost.indexOf("@");
  if (idx === -1) return { user: undefined, host: validatedHost };
  return {
    user: validatedHost.slice(0, idx),
    host: validatedHost.slice(idx + 1)
  };
}

/**
 * 严格校验远端 POSIX 工作区路径，阻断 `-` 前导参数注入、空字节、换行、Shell 元字符及 `..` 目录穿越。
 */
export function validateRemoteWorkspacePath(rawPath) {
  if (typeof rawPath !== "string") {
    throw new Error("Invalid or unsafe remote workspace path: expected non-empty string");
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error("Invalid or unsafe remote workspace path: control characters are forbidden");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new Error("Invalid or unsafe remote workspace path: path is empty or too long");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Unsafe remote workspace path rejected (must not start with "-"): "${trimmed}"`);
  }
  if (SHELL_META_RE.test(trimmed)) {
    throw new Error(`Unsafe remote workspace path rejected (forbidden shell metacharacters): "${trimmed}"`);
  }

  const tildeIdx = trimmed.indexOf("~");
  if (tildeIdx !== -1 && (tildeIdx !== 0 || (trimmed !== "~" && !trimmed.startsWith("~/")))) {
    throw new Error(`Invalid or unsafe remote workspace path tilde usage: "${trimmed}"`);
  }

  for (const seg of trimmed.split("/")) {
    if (seg === "..") {
      throw new Error(`Unsafe remote workspace path traversal rejected: "${trimmed}"`);
    }
  }

  if (trimmed === "/" || trimmed === "~") {
    return trimmed;
  }
  return trimmed.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

/**
 * 校验 npm 包名规范，避免远端引导脚本包安装命令注入。
 */
export function validateNpmPackageSpec(rawPackage = DEFAULT_EQUAXIS_PACKAGE) {
  if (typeof rawPackage !== "string") {
    throw new Error("Invalid equaxisPackage: expected non-empty string");
  }
  if (CONTROL_CHAR_RE.test(rawPackage)) {
    throw new Error("Invalid equaxisPackage: control characters are forbidden");
  }
  const trimmed = rawPackage.trim();
  if (
    !trimmed ||
    trimmed.length > 214 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    SHELL_META_RE.test(trimmed) ||
    !SAFE_NPM_PKG_RE.test(trimmed)
  ) {
    throw new Error(`Invalid or unsafe equaxisPackage specification: "${trimmed}"`);
  }
  return trimmed;
}

/**
 * 校验 TCP 端口号，仅允许 `[1, 65535]` 整数。
 */
export function validateTcpPort(rawPort, label = "port") {
  if (typeof rawPort === "boolean" || rawPort === null || rawPort === undefined || rawPort === "") {
    throw new Error(`Invalid ${label}: expected TCP port in range 1..65535`);
  }
  if (typeof rawPort === "string" && (!/^\d+$/.test(rawPort.trim()) || rawPort.trim().length > 5)) {
    throw new Error(`Invalid ${label}: "${rawPort}"`);
  }
  const portNum = Number(rawPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`Invalid ${label}: ${String(rawPort)} (must be integer 1..65535)`);
  }
  return portNum;
}

/**
 * 强制校验隧道绑定地址必须为 loopback（严格规范化为 `127.0.0.1`），拒绝 `0.0.0.0`、`::` 与非回环地址。
 */
export function validateLoopbackTunnelBindHost(rawBindHost, label = "bindHost") {
  if (rawBindHost === undefined) {
    return STRICT_TUNNEL_LOCAL_HOST;
  }
  if (typeof rawBindHost !== "string" || CONTROL_CHAR_RE.test(rawBindHost)) {
    throw new Error(`Refusing non-loopback ${label}: invalid address`);
  }
  const normalized = rawBindHost.trim().toLowerCase();
  if (normalized === "127.0.0.1" || normalized === "localhost") {
    return STRICT_TUNNEL_LOCAL_HOST;
  }
  throw new Error(
    `Refusing non-loopback ${label} "${rawBindHost}" (SSH tunnels must bind strictly to 127.0.0.1)`
  );
}

/**
 * 校验隧道通道/标识符命名安全。
 */
export function validateTunnelChannel(rawChannel) {
  if (rawChannel === undefined) return "bridge";
  if (typeof rawChannel !== "string" || CONTROL_CHAR_RE.test(rawChannel)) {
    throw new Error("Invalid tunnel channel");
  }
  const trimmed = rawChannel.trim();
  if (!SAFE_CHANNEL_RE.test(trimmed)) {
    throw new Error(`Invalid tunnel channel: "${trimmed}"`);
  }
  return trimmed;
}

/**
 * 校验自定义 OpenSSH `-F` 配置文件路径，阻断 `-` 前导选项注入与控制字符/换行。
 */
export function validateSshConfigPath(rawPath) {
  if (rawPath === undefined || rawPath === null || rawPath === "") {
    return undefined;
  }
  if (typeof rawPath !== "string") {
    throw new Error("Invalid SSH configPath: expected string");
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error("Invalid SSH configPath: control characters are forbidden");
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("Invalid SSH configPath: path must not be blank");
  }
  if (trimmed.length > 4096) {
    throw new Error("Invalid SSH configPath: path is too long");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Unsafe SSH configPath rejected (must not start with "-"): "${trimmed}"`);
  }
  return trimmed;
}

/**
 * 校验并标准化完整的 SSH 连接选项。
 */
export function validateSshConnectionOptions({
  host,
  user,
  port,
  identityFile,
  sshConfigPath,
  connectTimeoutSec,
  strictHostKeyChecking
}) {
  const validatedAlias = validateSshHostAlias(host);
  const split = splitSshUserAndHost(validatedAlias);
  const resolvedUser = user !== undefined && user !== null && user !== "" ? String(user).trim() : split.user;
  const resolvedPort = port !== undefined && port !== null && port !== "" ? validateTcpPort(port, "sshPort") : undefined;

  if (strictHostKeyChecking !== undefined) {
    const mode = String(strictHostKeyChecking).trim();
    if (!SAFE_STRICT_HOST_KEY_VALUES.has(mode)) {
      throw new Error(`Invalid strictHostKeyChecking value: "${mode}"`);
    }
  }

  let validatedIdentity;
  if (identityFile !== undefined && identityFile !== null && identityFile !== "") {
    const rawId = String(identityFile);
    if (CONTROL_CHAR_RE.test(rawId) || rawId.trim().startsWith("-")) {
      throw new Error("Invalid SSH identityFile");
    }
    validatedIdentity = rawId.trim();
  }
  const validatedConfigPath = validateSshConfigPath(sshConfigPath);

  const validatedTarget = validateSshTarget({
    host: split.host,
    ...(resolvedUser !== undefined ? { user: resolvedUser } : {}),
    ...(resolvedPort !== undefined ? { port: resolvedPort } : {}),
    ...(validatedIdentity !== undefined ? { identityFile: validatedIdentity } : {}),
    ...(connectTimeoutSec !== undefined ? { connectTimeoutSec } : {}),
    ...(strictHostKeyChecking !== undefined ? { strictHostKeyChecking } : {})
  });

  return { validatedAlias, sshTarget: validatedTarget, sshConfigPath: validatedConfigPath };
}

/**
 * 构造严格绑定 `127.0.0.1` 的 SSH `-L` 隧道参数数组。
 */
export function buildSshTunnelArgs(options = {}, { defaultConnectTimeoutSec = 15 } = {}) {
  const { validatedAlias, sshTarget, sshConfigPath } = validateSshConnectionOptions({
    host: options.host,
    user: options.user,
    port: options.port,
    identityFile: options.identityFile,
    sshConfigPath: options.sshConfigPath,
    connectTimeoutSec: options.connectTimeoutSec ?? defaultConnectTimeoutSec,
    strictHostKeyChecking: options.strictHostKeyChecking
  });

  const rawBindHost =
    options.bindAddress ?? options.bindHost ?? options.localHost ?? options.listenHost;
  const localHost = validateLoopbackTunnelBindHost(rawBindHost, "local bindHost");

  const rawRemoteBindHost = options.remoteBindHost ?? options.remoteHost;
  const remoteHost = validateLoopbackTunnelBindHost(rawRemoteBindHost, "remote forwardHost");

  const localPort = validateTcpPort(options.localPort, "localPort");
  const remotePort = validateTcpPort(options.remotePort, "remotePort");
  const channel = validateTunnelChannel(options.channel ?? options.service ?? options.name);

  const forwardSpec = `${localHost}:${localPort}:${remoteHost}:${remotePort}`;
  const args = [
    "-N",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    `ConnectTimeout=${sshTarget.connectTimeoutSec ?? defaultConnectTimeoutSec}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-L",
    forwardSpec
  ];

  if (sshTarget.strictHostKeyChecking) {
    args.push("-o", `StrictHostKeyChecking=${sshTarget.strictHostKeyChecking}`);
  }
  if (sshTarget.port) {
    args.push("-p", String(sshTarget.port));
  }
  if (sshTarget.identityFile) {
    args.push("-i", sshTarget.identityFile);
  }
  if (sshConfigPath) {
    args.push("-F", sshConfigPath);
  }

  const destination = sshTarget.user ? `${sshTarget.user}@${sshTarget.host}` : sshTarget.host;
  args.push("--", destination);

  return {
    validatedAlias,
    sshTarget,
    ...(sshConfigPath ? { sshConfigPath } : {}),
    channel,
    localHost,
    localPort,
    remoteHost,
    remotePort,
    forwardSpec,
    args
  };
}

/**
 * 生成远端 File / Diff / PTY / Preview Bridge 推荐端口映射清单（严格绑定 `127.0.0.1`）。
 */
export function buildRecommendedTunnelMappings({ host, user, port, sshConfigPath, ports = {} } = {}) {
  const validatedHost = validateSshHostAlias(host);
  const split = splitSshUserAndHost(validatedHost);
  const effectiveUser = user !== undefined && user !== null && user !== "" ? String(user).trim() : split.user;
  const effectivePort = port !== undefined && port !== null && port !== "" ? validateTcpPort(port, "sshPort") : undefined;
  const validatedConfigPath = validateSshConfigPath(sshConfigPath);
  const destination = effectiveUser ? `${effectiveUser}@${split.host}` : split.host;

  const usedLocalPorts = new Set();
  return DEFAULT_REMOTE_TUNNEL_SPECS.map((spec) => {
    const override = ports?.[spec.channel];
    const localPort = validateTcpPort(override?.localPort ?? spec.localPort, `${spec.channel}.localPort`);
    const remotePort = validateTcpPort(override?.remotePort ?? spec.remotePort, `${spec.channel}.remotePort`);
    const localHost = validateLoopbackTunnelBindHost(override?.localHost ?? override?.bindHost, `${spec.channel}.localHost`);
    const remoteHost = validateLoopbackTunnelBindHost(override?.remoteHost, `${spec.channel}.remoteHost`);

    if (usedLocalPorts.has(localPort)) {
      throw new Error(`Duplicate recommended local tunnel port: 127.0.0.1:${localPort}`);
    }
    usedLocalPorts.add(localPort);

    const forwardSpec = `${localHost}:${localPort}:${remoteHost}:${remotePort}`;
    const sshArgs = [
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-L",
      forwardSpec,
      ...(effectivePort ? ["-p", String(effectivePort)] : []),
      ...(validatedConfigPath ? ["-F", validatedConfigPath] : []),
      "--",
      destination
    ];

    return {
      channel: spec.channel,
      label: spec.label,
      localHost,
      localPort,
      remoteHost,
      remotePort,
      forwardSpec,
      localEndpoint: `${localHost}:${localPort}`,
      sshArgs
    };
  });
}

/**
 * 构造安全引用的 SSH 命令行文本。
 */
export function formatSshCommandLine(command, args = []) {
  return [command, ...args].map((part) => shellQuotePosix(part)).join(" ");
}
