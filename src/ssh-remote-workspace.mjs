import { execFile, spawn } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import { redactSecretText } from "#protocol/secrets";
import { killProcessTree } from "#sandbox/process-tree";
import {
  buildSshInvocation,
  listSshHosts,
  shellQuotePosix,
  validateSshTarget
} from "#sandbox/ssh-backend";

const execFileAsync = promisify(execFile);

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

function sanitizeRedacted(value) {
  if (typeof value === "string") {
    return redactSecretText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRedacted(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeRedacted(v);
    }
    return out;
  }
  return value;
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

  // 仅允许形如 `~` 或 `~/...` 的主目录前缀，拒绝路径中间或 `~user` 展开
  const tildeIdx = trimmed.indexOf("~");
  if (tildeIdx !== -1 && (tildeIdx !== 0 || (trimmed !== "~" && !trimmed.startsWith("~/")))) {
    throw new Error(`Invalid or unsafe remote workspace path tilde usage: "${trimmed}"`);
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`Unsafe remote workspace path traversal rejected: "${trimmed}"`);
    }
  }

  // 折叠连续斜杠并去除尾部多余斜杠，但保留根路径 `/` 与 `~`
  if (trimmed === "/" || trimmed === "~") {
    return trimmed;
  }
  const collapsed = trimmed.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return collapsed || "/";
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
 * 强制校验本地与远端隧道绑定地址必须为 loopback（严格规范化为 `127.0.0.1`），拒绝 `0.0.0.0`、`::` 与非回环地址。
 */
function validateLoopbackTunnelBindHost(rawBindHost, label = "bindHost") {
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

function validateTunnelChannel(rawChannel) {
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

function resolveRemoteDirShellExpr(validatedDir) {
  if (!validatedDir) return null;
  if (validatedDir === "~") {
    return '"${HOME:-$(pwd)}"';
  }
  if (validatedDir.startsWith("~/")) {
    const suffix = validatedDir.slice(2);
    return `"${"${HOME:-$(pwd)}"}/"${shellQuotePosix(suffix)}`;
  }
  return shellQuotePosix(validatedDir);
}

/**
 * 生成安全、幂等的 POSIX `/bin/sh` 远端探测与运行态引导脚本。
 * 探测远端 OS/arch、Node >= 22 版本、`equaxis` CLI 与 `equaxis-native` 可执行状态，
 * 并支持在缺失时按配置幂等安装。
 */
export function buildRemoteBootstrapScript({
  remoteDir,
  installNative = true,
  installEquaxis = true,
  probeOnly = false,
  equaxisPackage = DEFAULT_EQUAXIS_PACKAGE,
  minNodeMajor = DEFAULT_MIN_NODE_MAJOR
} = {}) {
  const validatedDir = remoteDir !== undefined ? validateRemoteWorkspacePath(remoteDir) : null;
  const validatedPkg = validateNpmPackageSpec(equaxisPackage);
  const parsedMinMajor = Number(minNodeMajor);
  if (!Number.isInteger(parsedMinMajor) || parsedMinMajor < 18 || parsedMinMajor > 99) {
    throw new Error(`Invalid minNodeMajor: ${String(minNodeMajor)}`);
  }

  const shouldInstallEquaxis = !probeOnly && installEquaxis !== false ? 1 : 0;
  const shouldInstallNative = !probeOnly && installNative !== false ? 1 : 0;
  const dirExpr = resolveRemoteDirShellExpr(validatedDir);

  const lines = [
    "#!/bin/sh",
    "set -eu",
    'if [ -n "${HOME:-}" ]; then',
    '  PATH="$HOME/.local/bin:$HOME/.cargo/bin:$HOME/.equaxis/bin:$HOME/.equaxis/runtime/node_modules/.bin:$PATH"',
    "  export PATH",
    "fi"
  ];

  if (dirExpr) {
    lines.push(
      `EQX_TARGET_DIR=${dirExpr}`,
      'mkdir -p "$EQX_TARGET_DIR"',
      'cd "$EQX_TARGET_DIR"',
      'EQX_DIR_RESOLVED=$(pwd)'
    );
  } else {
    lines.push('EQX_DIR_RESOLVED=$(pwd)');
  }

  lines.push(
    'if [ -d "$EQX_DIR_RESOLVED" ] && [ -w "$EQX_DIR_RESOLVED" ]; then EQX_DIR_WRITABLE=1; else EQX_DIR_WRITABLE=0; fi',
    "EQX_OS=$(uname -s 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '[ -n "$EQX_OS" ] || EQX_OS="unknown"',
    "EQX_ARCH=$(uname -m 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '[ -n "$EQX_ARCH" ] || EQX_ARCH="unknown"',
    "EQX_NODE_BIN=$(command -v node 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    'EQX_NODE_RAW=""',
    'EQX_NODE_MAJOR=""',
    "EQX_NODE_OK=0",
    'if [ -n "$EQX_NODE_BIN" ]; then',
    '  EQX_NODE_RAW=$("$EQX_NODE_BIN" -v 2>/dev/null | head -n 1 | tr -d \'\\r\\n\' || true)',
    '  EQX_NODE_CLEAN="${EQX_NODE_RAW#v}"',
    '  EQX_NODE_MAJOR="${EQX_NODE_CLEAN%%.*}"',
    '  case "$EQX_NODE_MAJOR" in',
    "    ''|*[!0-9]*) EQX_NODE_MAJOR=\"\" ;;",
    "    *)",
    `      if [ "$EQX_NODE_MAJOR" -ge ${parsedMinMajor} ]; then`,
    "        EQX_NODE_OK=1",
    "      fi",
    "      ;;",
    "  esac",
    "fi",
    "EQX_NPM_BIN=$(command -v npm 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    "",
    "# 幂等探测与按需引导 equaxis CLI",
    "EQX_CLI_BIN=$(command -v equaxis 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    'if [ -z "$EQX_CLI_BIN" ] && [ -n "${HOME:-}" ] && [ -x "$HOME/.equaxis/runtime/node_modules/.bin/equaxis" ]; then',
    '  EQX_CLI_BIN="$HOME/.equaxis/runtime/node_modules/.bin/equaxis"',
    "fi",
    'if [ -z "$EQX_CLI_BIN" ] && [ -f "$EQX_DIR_RESOLVED/scripts/equaxis.mjs" ] && [ "$EQX_NODE_OK" -eq 1 ]; then',
    '  EQX_CLI_BIN="$EQX_DIR_RESOLVED/scripts/equaxis.mjs"',
    "fi",
    'EQX_CLI_ACTION="present"',
    `EQX_PKG=${shellQuotePosix(validatedPkg)}`,
    'if [ -z "$EQX_CLI_BIN" ]; then',
    `  if [ ${shouldInstallEquaxis} -eq 1 ] && [ "$EQX_NODE_OK" -eq 1 ] && [ -n "$EQX_NPM_BIN" ]; then`,
    '    if "$EQX_NPM_BIN" install -g --no-audit --no-fund "$EQX_PKG" >/dev/null 2>&1; then',
    '      EQX_CLI_ACTION="installed_global"',
    "      EQX_CLI_BIN=$(command -v equaxis 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '    elif [ -n "${HOME:-}" ]; then',
    '      mkdir -p "$HOME/.equaxis/runtime"',
    '      if "$EQX_NPM_BIN" install --prefix "$HOME/.equaxis/runtime" --no-save --no-audit --no-fund "$EQX_PKG" >/dev/null 2>&1; then',
    '        EQX_CLI_ACTION="installed_user"',
    '        if [ -x "$HOME/.equaxis/runtime/node_modules/.bin/equaxis" ]; then',
    '          EQX_CLI_BIN="$HOME/.equaxis/runtime/node_modules/.bin/equaxis"',
    "        fi",
    "      else",
    '        EQX_CLI_ACTION="install_failed"',
    "      fi",
    "    else",
    '      EQX_CLI_ACTION="install_failed"',
    "    fi",
    `  elif [ ${shouldInstallEquaxis} -eq 0 ]; then`,
    '    EQX_CLI_ACTION="probe_only"',
    "  else",
    '    EQX_CLI_ACTION="missing_prereq"',
    "  fi",
    "fi",
    "EQX_CLI_OK=0",
    'EQX_CLI_VER=""',
    'if [ -n "$EQX_CLI_BIN" ]; then',
    '  if [ -x "$EQX_CLI_BIN" ]; then',
    "    EQX_CLI_OK=1",
    '    EQX_CLI_VER=$("$EQX_CLI_BIN" --version 2>/dev/null | head -n 1 | tr -d \'\\r\\n\' || true)',
    '  elif [ -f "$EQX_CLI_BIN" ] && [ "$EQX_NODE_OK" -eq 1 ] && [ -n "$EQX_NODE_BIN" ]; then',
    "    EQX_CLI_OK=1",
    '    EQX_CLI_VER=$("$EQX_NODE_BIN" "$EQX_CLI_BIN" --version 2>/dev/null | head -n 1 | tr -d \'\\r\\n\' || true)',
    "  fi",
    "fi",
    "",
    "# 幂等探测与按需构建 equaxis-native 原生内核",
    'EQX_NATIVE_BIN=""',
    "EQX_NATIVE_PATH_CAND=$(command -v equaxis-native 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    'if [ -n "$EQX_NATIVE_PATH_CAND" ] && [ -x "$EQX_NATIVE_PATH_CAND" ]; then',
    '  EQX_NATIVE_BIN="$EQX_NATIVE_PATH_CAND"',
    'elif [ -x "$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native" ]; then',
    '  EQX_NATIVE_BIN="$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native"',
    'elif [ -n "${HOME:-}" ] && [ -x "$HOME/.equaxis/bin/equaxis-native" ]; then',
    '  EQX_NATIVE_BIN="$HOME/.equaxis/bin/equaxis-native"',
    "fi",
    'EQX_NATIVE_ACTION="present"',
    'if [ -z "$EQX_NATIVE_BIN" ]; then',
    `  if [ ${shouldInstallNative} -eq 1 ]; then`,
    "    EQX_CARGO_BIN=$(command -v cargo 2>/dev/null | head -n 1 | tr -d '\\r\\n' || true)",
    '    EQX_NATIVE_MANIFEST="$EQX_DIR_RESOLVED/crates/equaxis-native/Cargo.toml"',
    '    if [ -n "$EQX_CARGO_BIN" ] && [ -f "$EQX_NATIVE_MANIFEST" ]; then',
    '      if "$EQX_CARGO_BIN" build --release --manifest-path "$EQX_NATIVE_MANIFEST" >/dev/null 2>&1; then',
    '        if [ -x "$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native" ]; then',
    '          EQX_NATIVE_BIN="$EQX_DIR_RESOLVED/crates/equaxis-native/target/release/equaxis-native"',
    '          EQX_NATIVE_ACTION="built_release"',
    "        else",
    '          EQX_NATIVE_ACTION="build_missing_output"',
    "        fi",
    "      else",
    '        EQX_NATIVE_ACTION="build_failed"',
    "      fi",
    "    else",
    '      EQX_NATIVE_ACTION="unavailable_source_or_cargo"',
    "    fi",
    "  else",
    '    EQX_NATIVE_ACTION="probe_only"',
    "  fi",
    "fi",
    "EQX_NATIVE_OK=0",
    'if [ -n "$EQX_NATIVE_BIN" ] && [ -x "$EQX_NATIVE_BIN" ]; then',
    "  EQX_NATIVE_OK=1",
    "fi",
    "",
    "printf '__EQUAXIS_BOOTSTRAP_BEGIN__\\n'",
    "printf 'os=%s\\n' \"$EQX_OS\"",
    "printf 'arch=%s\\n' \"$EQX_ARCH\"",
    "printf 'remote_dir=%s\\n' \"$EQX_DIR_RESOLVED\"",
    "printf 'remote_dir_writable=%s\\n' \"$EQX_DIR_WRITABLE\"",
    "printf 'node_bin=%s\\n' \"$EQX_NODE_BIN\"",
    "printf 'node_version=%s\\n' \"$EQX_NODE_RAW\"",
    "printf 'node_major=%s\\n' \"$EQX_NODE_MAJOR\"",
    "printf 'node_ok=%s\\n' \"$EQX_NODE_OK\"",
    "printf 'npm_bin=%s\\n' \"$EQX_NPM_BIN\"",
    "printf 'equaxis_bin=%s\\n' \"$EQX_CLI_BIN\"",
    "printf 'equaxis_version=%s\\n' \"$EQX_CLI_VER\"",
    "printf 'equaxis_ok=%s\\n' \"$EQX_CLI_OK\"",
    "printf 'equaxis_action=%s\\n' \"$EQX_CLI_ACTION\"",
    "printf 'native_bin=%s\\n' \"$EQX_NATIVE_BIN\"",
    "printf 'native_ok=%s\\n' \"$EQX_NATIVE_OK\"",
    "printf 'native_action=%s\\n' \"$EQX_NATIVE_ACTION\"",
    "printf '__EQUAXIS_BOOTSTRAP_END__\\n'"
  );

  return lines.join("\n");
}

function normalizeRemoteOs(rawOs) {
  const lower = String(rawOs ?? "").trim().toLowerCase();
  if (!lower || lower === "unknown") return "unknown";
  if (lower.includes("linux")) return "linux";
  if (lower.includes("darwin") || lower.includes("macos")) return "darwin";
  if (lower.includes("freebsd")) return "freebsd";
  if (lower.includes("mingw") || lower.includes("msys") || lower.includes("cygwin") || lower.includes("win")) {
    return "win32";
  }
  return lower;
}

function normalizeRemoteArch(rawArch) {
  const lower = String(rawArch ?? "").trim().toLowerCase();
  if (!lower || lower === "unknown") return "unknown";
  if (lower === "x86_64" || lower === "amd64" || lower === "x64") return "x64";
  if (lower === "aarch64" || lower === "arm64") return "arm64";
  if (lower === "armv7l" || lower === "armv7" || lower === "arm") return "arm";
  if (lower === "i386" || lower === "i686" || lower === "x86" || lower === "ia32") return "ia32";
  if (lower === "ppc64le" || lower === "ppc64") return "ppc64";
  return lower;
}

function parseBoolFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

function parseNodeMajor(rawVersion, rawMajor) {
  const fromMajor = Number(String(rawMajor ?? "").trim());
  if (Number.isInteger(fromMajor) && fromMajor > 0) return fromMajor;
  const verMatch = /^v?(\d+)/.exec(String(rawVersion ?? "").trim());
  if (verMatch) {
    const parsed = Number(verMatch[1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * 解析远端引导脚本输出，标准化 OS/架构、Node 版本、`equaxis` CLI 与 `equaxis-native` 状态。
 */
export function parseBootstrapProbeOutput(
  stdout,
  { minNodeMajor = DEFAULT_MIN_NODE_MAJOR, equaxisPackage = DEFAULT_EQUAXIS_PACKAGE } = {}
) {
  const text = String(stdout ?? "");
  const trimmed = text.trim();

  // 兼容结构化 JSON 响应格式
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const json = JSON.parse(trimmed);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        const rawOs = String(json.rawOs ?? json.os ?? "unknown");
        const rawArch = String(json.rawArch ?? json.arch ?? "unknown");
        const version = String(json.node?.version ?? json.nodeVersion ?? "").trim() || null;
        const major = parseNodeMajor(version, json.node?.major ?? json.nodeMajor);
        const nodeSupported = major !== null ? major >= minNodeMajor : Boolean(json.node?.supported);
        const equaxisAvailable = Boolean(json.equaxis?.available ?? json.equaxisOk);
        const nativeExecutable = Boolean(
          json.equaxisNative?.executable ?? json.equaxisNative?.available ?? json.nativeOk
        );
        const missingRequirements = [];
        if (!nodeSupported) missingRequirements.push(`node>=${minNodeMajor}`);
        if (!equaxisAvailable) missingRequirements.push("equaxis");
        if (!nativeExecutable) missingRequirements.push("equaxis-native");
        return sanitizeRedacted({
          parsed: true,
          os: normalizeRemoteOs(rawOs),
          rawOs,
          arch: normalizeRemoteArch(rawArch),
          rawArch,
          remoteDir: typeof json.remoteDir === "string" ? json.remoteDir : null,
          remoteDirWritable: json.remoteDirWritable !== false,
          node: {
            available: Boolean(version || major !== null),
            version,
            major,
            minRequired: minNodeMajor,
            supported: nodeSupported,
            binary: json.node?.binary ?? null
          },
          equaxis: {
            available: equaxisAvailable,
            binary: json.equaxis?.binary ?? null,
            version: json.equaxis?.version ?? null,
            action: json.equaxis?.action ?? (equaxisAvailable ? "present" : "missing"),
            package: equaxisPackage
          },
          equaxisNative: {
            available: nativeExecutable,
            executable: nativeExecutable,
            binary: json.equaxisNative?.binary ?? null,
            action: json.equaxisNative?.action ?? (nativeExecutable ? "present" : "missing")
          },
          missingRequirements,
          ready: missingRequirements.length === 0
        });
      }
    } catch {
      // 非 JSON 格式时继续走 KV 解析
    }
  }

  const lines = text.split(/\r?\n/);
  const beginIdx = lines.findIndex((line) => line.trim() === "__EQUAXIS_BOOTSTRAP_BEGIN__");
  const endIdx = lines.findIndex((line, idx) => idx > beginIdx && line.trim() === "__EQUAXIS_BOOTSTRAP_END__");
  const targetLines =
    beginIdx !== -1 && endIdx !== -1 ? lines.slice(beginIdx + 1, endIdx) : lines;

  const kv = new Map();
  for (const line of targetLines) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (/^[A-Za-z0-9_.-]+$/.test(key)) {
      kv.set(key, val);
    }
  }

  const hasKnownKeys =
    kv.has("os") || kv.has("arch") || kv.has("node_version") || kv.has("node_ok") || kv.has("equaxis_ok");
  const rawOs = kv.get("os") || "unknown";
  const rawArch = kv.get("arch") || "unknown";
  const nodeVersion = kv.get("node_version") || null;
  const nodeMajor = parseNodeMajor(nodeVersion, kv.get("node_major"));
  const nodeBin = kv.get("node_bin") || null;
  const nodeSupported = nodeMajor !== null ? nodeMajor >= minNodeMajor : parseBoolFlag(kv.get("node_ok"));

  const equaxisBin = kv.get("equaxis_bin") || null;
  const equaxisVersion = kv.get("equaxis_version") || null;
  const equaxisAvailable = parseBoolFlag(kv.get("equaxis_ok")) || Boolean(equaxisBin);
  const equaxisAction = kv.get("equaxis_action") || (equaxisAvailable ? "present" : "missing");

  const nativeBin = kv.get("native_bin") || null;
  const nativeExecutable = parseBoolFlag(kv.get("native_ok")) || Boolean(nativeBin);
  const nativeAction = kv.get("native_action") || (nativeExecutable ? "present" : "missing");

  const missingRequirements = [];
  if (!nodeSupported) missingRequirements.push(`node>=${minNodeMajor}`);
  if (!equaxisAvailable) missingRequirements.push("equaxis");
  if (!nativeExecutable) missingRequirements.push("equaxis-native");

  return sanitizeRedacted({
    parsed: hasKnownKeys,
    os: normalizeRemoteOs(rawOs),
    rawOs,
    arch: normalizeRemoteArch(rawArch),
    rawArch,
    remoteDir: kv.get("remote_dir") || null,
    remoteDirWritable: kv.has("remote_dir_writable") ? parseBoolFlag(kv.get("remote_dir_writable")) : true,
    node: {
      available: Boolean(nodeBin || nodeVersion || nodeMajor !== null),
      version: nodeVersion,
      major: nodeMajor,
      minRequired: minNodeMajor,
      supported: nodeSupported,
      binary: nodeBin
    },
    equaxis: {
      available: equaxisAvailable,
      binary: equaxisBin,
      version: equaxisVersion,
      action: equaxisAction,
      package: equaxisPackage
    },
    equaxisNative: {
      available: nativeExecutable,
      executable: nativeExecutable,
      binary: nativeBin,
      action: nativeAction
    },
    missingRequirements,
    ready: hasKnownKeys && missingRequirements.length === 0
  });
}

async function runExecCommand(execImpl, command, args, options = {}) {
  if (!execImpl) {
    const { stdout = "", stderr = "" } = await execFileAsync(command, args, {
      ...options,
      encoding: "utf8",
      shell: false,
      windowsHide: true
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (err) {
        const wrapped = err instanceof Error ? err : new Error(String(err));
        if (stderr && !wrapped.stderr) wrapped.stderr = String(stderr);
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    };

    try {
      const execOptions = { ...options, encoding: "utf8", shell: false, windowsHide: true };
      const ret = execImpl(command, args, execOptions, finish);
      if (ret && typeof ret.then === "function") {
        ret.then(
          (res) => {
            if (typeof res === "string") finish(null, res, "");
            else finish(null, res?.stdout ?? "", res?.stderr ?? "");
          },
          (err) => finish(err)
        );
      } else if (ret !== undefined && typeof ret === "object" && ("stdout" in ret || "stderr" in ret)) {
        finish(null, ret.stdout ?? "", ret.stderr ?? "");
      } else if (typeof ret === "string") {
        finish(null, ret, "");
      }
    } catch (err) {
      finish(err);
    }
  });
}

function splitUserAndHost(validatedHost) {
  const idx = validatedHost.indexOf("@");
  if (idx === -1) return { user: undefined, host: validatedHost };
  return {
    user: validatedHost.slice(0, idx),
    host: validatedHost.slice(idx + 1)
  };
}

function validateSshConnectionOptions({
  host,
  user,
  port,
  identityFile,
  connectTimeoutSec,
  strictHostKeyChecking
}) {
  const validatedAlias = validateSshHostAlias(host);
  const split = splitUserAndHost(validatedAlias);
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

  const validatedTarget = validateSshTarget({
    host: split.host,
    ...(resolvedUser !== undefined ? { user: resolvedUser } : {}),
    ...(resolvedPort !== undefined ? { port: resolvedPort } : {}),
    ...(validatedIdentity !== undefined ? { identityFile: validatedIdentity } : {}),
    ...(connectTimeoutSec !== undefined ? { connectTimeoutSec } : {}),
    ...(strictHostKeyChecking !== undefined ? { strictHostKeyChecking } : {})
  });

  return {
    validatedAlias,
    sshTarget: validatedTarget
  };
}

function buildBootstrapPlan({ host, remoteDir, installNative, installEquaxis, probeOnly, equaxisPackage, minNodeMajor }) {
  const steps = [
    {
      id: "prepare-workspace",
      description: remoteDir ? `确认或创建远端工作区目录 ${remoteDir}` : "检查当前远端工作目录",
      mutating: Boolean(remoteDir)
    },
    {
      id: "probe-platform",
      description: "探测远端主机操作系统 (uname -s) 与 CPU 架构 (uname -m)",
      mutating: false
    },
    {
      id: "probe-node",
      description: `校验远端 Node.js 运行时版本 (>= v${minNodeMajor})`,
      mutating: false
    },
    {
      id: "bootstrap-equaxis-cli",
      description:
        !probeOnly && installEquaxis
          ? `探测 equaxis CLI；若缺失则幂等安装 ${equaxisPackage}`
          : "仅探测 equaxis CLI 可用性与版本",
      mutating: !probeOnly && installEquaxis
    },
    {
      id: "bootstrap-equaxis-native",
      description:
        !probeOnly && installNative
          ? "探测 equaxis-native 可执行状态；若存在 Cargo 源码且缺失则幂等编译 release 二进制"
          : "仅探测 equaxis-native 二进制可执行状态",
      mutating: !probeOnly && installNative
    }
  ];
  return { host, steps };
}

function formatCommandLine(command, args) {
  return [command, ...args].map((part) => shellQuotePosix(part)).join(" ");
}

/**
 * 远程引导并探测远端主机 Equaxis 运行态与 `equaxis-native`。
 * 支持 `dryRun` 返回待执行计划与 SSH 命令行而不实际发起连接，支持 `execImpl` 注入以便离线单测。
 */
export async function bootstrapRemoteRuntime({
  host,
  remoteDir,
  user,
  port,
  identityFile,
  connectTimeoutSec = 15,
  strictHostKeyChecking,
  controlPersistSec = 0,
  installNative = true,
  installEquaxis = true,
  probeOnly = false,
  equaxisPackage = DEFAULT_EQUAXIS_PACKAGE,
  minNodeMajor = DEFAULT_MIN_NODE_MAJOR,
  platform = process.platform,
  sshPath = "ssh",
  controlPathDir,
  timeoutMs = 30_000,
  execImpl,
  dryRun = false
} = {}) {
  const { validatedAlias, sshTarget } = validateSshConnectionOptions({
    host,
    user,
    port,
    identityFile,
    connectTimeoutSec,
    strictHostKeyChecking
  });
  const validatedDir = remoteDir !== undefined ? validateRemoteWorkspacePath(remoteDir) : null;
  const validatedPkg = validateNpmPackageSpec(equaxisPackage);

  const script = buildRemoteBootstrapScript({
    ...(validatedDir !== null ? { remoteDir: validatedDir } : {}),
    installNative,
    installEquaxis,
    probeOnly,
    equaxisPackage: validatedPkg,
    minNodeMajor
  });

  // 注意：不设置 ssh.remoteCwd，避免工作区目录尚未创建前 cd 失败；由引导脚本幂等 mkdir -p && cd
  const invocation = buildSshInvocation(
    {
      ssh: {
        ...sshTarget,
        controlPersistSec
      },
      envPolicy: { scrub: true, allowlist: [], extra: {} }
    },
    script,
    [],
    {
      platform,
      sshPath,
      controlPathDir,
      rawCommand: true
    }
  );

  const plan = buildBootstrapPlan({
    host: validatedAlias,
    remoteDir: validatedDir,
    installNative: installNative !== false,
    installEquaxis: installEquaxis !== false,
    probeOnly: Boolean(probeOnly),
    equaxisPackage: validatedPkg,
    minNodeMajor
  });
  const commandLine = formatCommandLine(invocation.command, invocation.args);

  if (dryRun) {
    return sanitizeRedacted({
      ok: true,
      ready: false,
      dryRun: true,
      executed: false,
      host: validatedAlias,
      remoteDir: validatedDir,
      command: invocation.command,
      args: invocation.args,
      commandLine,
      script,
      plan,
      probe: null
    });
  }

  try {
    const { stdout, stderr } = await runExecCommand(execImpl, invocation.command, invocation.args, {
      env: invocation.env,
      timeout: timeoutMs
    });
    const parsed = parseBootstrapProbeOutput(stdout, {
      minNodeMajor,
      equaxisPackage: validatedPkg
    });
    return sanitizeRedacted({
      ok: parsed.parsed,
      ready: parsed.ready,
      dryRun: false,
      executed: true,
      host: validatedAlias,
      remoteDir: validatedDir ?? parsed.remoteDir,
      command: invocation.command,
      args: invocation.args,
      commandLine,
      script,
      plan,
      os: parsed.os,
      rawOs: parsed.rawOs,
      arch: parsed.arch,
      rawArch: parsed.rawArch,
      remoteDirWritable: parsed.remoteDirWritable,
      node: parsed.node,
      equaxis: parsed.equaxis,
      equaxisNative: parsed.equaxisNative,
      missingRequirements: parsed.missingRequirements,
      probe: parsed,
      stdout,
      stderr,
      ...(!parsed.parsed ? { error: "Unparseable remote bootstrap probe output" } : {})
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errStderr = typeof err?.stderr === "string" ? err.stderr : "";
    return sanitizeRedacted({
      ok: false,
      ready: false,
      dryRun: false,
      executed: true,
      host: validatedAlias,
      remoteDir: validatedDir,
      command: invocation.command,
      args: invocation.args,
      commandLine,
      script,
      plan,
      os: "unknown",
      rawOs: "unknown",
      arch: "unknown",
      rawArch: "unknown",
      node: {
        available: false,
        version: null,
        major: null,
        minRequired: minNodeMajor,
        supported: false,
        binary: null
      },
      equaxis: {
        available: false,
        binary: null,
        version: null,
        action: "error",
        package: validatedPkg
      },
      equaxisNative: {
        available: false,
        executable: false,
        binary: null,
        action: "error"
      },
      missingRequirements: [`node>=${minNodeMajor}`, "equaxis", "equaxis-native"],
      probe: null,
      stdout: "",
      stderr: errStderr,
      error: message
    });
  }
}

async function checkLocalPortAvailable(localPort, { ignoreEacces = false } = {}) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    server.once("error", (err) => {
      const code = err?.code;
      if (code === "EADDRINUSE") {
        finish({ available: false, reason: `Local port 127.0.0.1:${localPort} is already in use` });
        return;
      }
      if (code === "EACCES" && ignoreEacces) {
        finish({ available: true, reason: null });
        return;
      }
      finish({ available: false, reason: err?.message || String(err) });
    });
    server.listen({ port: localPort, host: STRICT_TUNNEL_LOCAL_HOST, exclusive: true }, () => {
      server.close(() => finish({ available: true, reason: null }));
    });
  });
}

async function probeLoopbackTcpPort(localPort, timeoutMs = 1500) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: STRICT_TUNNEL_LOCAL_HOST, port: localPort });
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        latencyMs: Date.now() - startedAt,
        detail
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, "tcp_connected"));
    socket.once("timeout", () => finish(false, `tcp_timeout_${timeoutMs}ms`));
    socket.once("error", (err) => finish(false, err?.code || err?.message || "tcp_error"));
  });
}

function isTunnelChildAlive(record) {
  if (!record || record.status !== "active" || record.closing) return false;
  const child = record.child;
  if (!child) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode !== null && child.signalCode !== undefined) return false;
  if (child.killed) return false;
  return true;
}

function serializeTunnelRecord(record) {
  return sanitizeRedacted({
    id: record.id,
    channel: record.channel,
    host: record.host,
    user: record.user ?? null,
    localHost: record.localHost,
    localPort: record.localPort,
    remoteHost: record.remoteHost,
    remotePort: record.remotePort,
    forwardSpec: record.forwardSpec,
    localEndpoint: `${record.localHost}:${record.localPort}`,
    pid: record.pid ?? null,
    status: record.status,
    createdAt: record.createdAt,
    closedAt: record.closedAt ?? null,
    exitCode: record.exitCode ?? null,
    signal: record.signal ?? null,
    args: [...record.args]
  });
}

/**
 * 构造严格绑定 `127.0.0.1` 的 SSH 端口转发隧道管理器。
 * 统一服务于远端 File / Diff / PTY / Preview Bridge 通道，具备端口合法性校验、冲突检测、健康探测与进程清理能力。
 */
export function createSshTunnelManager({
  spawnImpl = spawn,
  probeImpl,
  platform = process.platform,
  sshPath = "ssh",
  defaultConnectTimeoutSec = 15
} = {}) {
  const isMockSpawn = spawnImpl !== spawn;
  const records = new Map();
  const activePorts = new Map();
  const pendingPorts = new Set();
  let seq = 0;

  function buildTunnelArgs(options) {
    const { validatedAlias, sshTarget } = validateSshConnectionOptions({
      host: options.host,
      user: options.user,
      port: options.port,
      identityFile: options.identityFile,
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

    const destination = sshTarget.user ? `${sshTarget.user}@${sshTarget.host}` : sshTarget.host;
    args.push("--", destination);

    return {
      validatedAlias,
      sshTarget,
      channel,
      localHost,
      localPort,
      remoteHost,
      remotePort,
      forwardSpec,
      args
    };
  }

  async function openTunnel(options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("Tunnel options must be an object");
    }

    const spec = buildTunnelArgs(options);
    const id =
      options.id !== undefined && options.id !== null && String(options.id).trim() !== ""
        ? validateTunnelChannel(String(options.id))
        : `${spec.channel}-${spec.localPort}-${++seq}`;

    const existingId = records.get(id);
    if (existingId && existingId.status === "active") {
      throw new Error(`Tunnel id "${id}" is already active`);
    }

    const existingPortTunnelId = activePorts.get(spec.localPort);
    if (existingPortTunnelId || pendingPorts.has(spec.localPort)) {
      throw new Error(
        `Local port 127.0.0.1:${spec.localPort} conflicts with active tunnel "${existingPortTunnelId ?? "pending"}"`
      );
    }

    // 在异步端口检测前先占坑，防止并发 openTunnel 绕过同端口冲突检查
    pendingPorts.add(spec.localPort);
    try {
      if (options.checkLocalPortConflict !== false) {
        const portStatus = await checkLocalPortAvailable(spec.localPort, {
          ignoreEacces: isMockSpawn
        });
        if (!portStatus.available) {
          throw new Error(portStatus.reason || `Local port 127.0.0.1:${spec.localPort} is unavailable`);
        }
      }

      const child = spawnImpl(sshPath, spec.args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false
      });

      const record = {
        id,
        channel: spec.channel,
        host: spec.validatedAlias,
        user: spec.sshTarget.user ?? null,
        localHost: spec.localHost,
        localPort: spec.localPort,
        remoteHost: spec.remoteHost,
        remotePort: spec.remotePort,
        forwardSpec: spec.forwardSpec,
        args: spec.args,
        child,
        pid: child?.pid ?? null,
        status: "active",
        closing: false,
        createdAt: new Date().toISOString(),
        closedAt: null,
        exitCode: null,
        signal: null,
        stderrTail: "",
        startupError: null
      };

      const markClosed = (nextStatus, code = null, signal = null) => {
        if (record.status === "closed" || record.status === "exited" || record.status === "error") {
          return;
        }
        record.status = nextStatus;
        record.closedAt = new Date().toISOString();
        record.exitCode = code;
        record.signal = signal;
        if (activePorts.get(record.localPort) === record.id) {
          activePorts.delete(record.localPort);
        }
      };

      child?.stderr?.on?.("data", (chunk) => {
        record.stderrTail = `${record.stderrTail}${String(chunk ?? "")}`.slice(-1024);
      });
      child?.once?.("error", (err) => {
        record.startupError = err instanceof Error ? err : new Error(String(err));
        markClosed("error", null, null);
      });
      child?.once?.("exit", (code, signal) => {
        const nextStatus = record.closing || code === 0 ? "closed" : "exited";
        markClosed(nextStatus, code ?? null, signal ?? null);
      });

      records.set(record.id, record);
      activePorts.set(record.localPort, record.id);

      // 让出一个微任务，捕获同步或微任务阶段立即失败（如 ExitOnForwardFailure=yes 或 ENOENT）
      await Promise.resolve();

      if (record.startupError || record.status !== "active") {
        records.delete(record.id);
        if (activePorts.get(record.localPort) === record.id) {
          activePorts.delete(record.localPort);
        }
        const detail =
          record.startupError?.message ||
          record.stderrTail.trim() ||
          `exit code ${record.exitCode ?? "unknown"}`;
        throw new Error(`SSH tunnel "${record.id}" failed to start: ${redactSecretText(detail)}`);
      }

      return serializeTunnelRecord(record);
    } finally {
      pendingPorts.delete(spec.localPort);
    }
  }

  function listTunnels({ includeClosed = false } = {}) {
    const out = [];
    for (const record of records.values()) {
      if (!includeClosed && record.status !== "active") continue;
      out.push(serializeTunnelRecord(record));
    }
    return out;
  }

  async function checkSingleTunnelHealth(record) {
    const alive = isTunnelChildAlive(record);
    const snapshot = serializeTunnelRecord(record);

    if (!alive) {
      return sanitizeRedacted({
        ok: false,
        ...snapshot,
        alive: false,
        reachable: false,
        latencyMs: null,
        detail: `tunnel status is ${record.status}`
      });
    }

    try {
      let probeRes;
      if (typeof probeImpl === "function") {
        const raw = await probeImpl({
          id: record.id,
          channel: record.channel,
          host: record.host,
          localHost: record.localHost,
          localPort: record.localPort,
          remoteHost: record.remoteHost,
          remotePort: record.remotePort,
          tunnel: snapshot
        });
        if (typeof raw === "boolean") {
          probeRes = { ok: raw, latencyMs: 0, detail: raw ? "probe_ok" : "probe_failed" };
        } else if (raw && typeof raw === "object") {
          const ok = Boolean(raw.ok ?? raw.healthy ?? raw.reachable);
          probeRes = {
            ok,
            latencyMs: typeof raw.latencyMs === "number" ? raw.latencyMs : 0,
            detail: raw.detail ?? (ok ? "probe_ok" : "probe_failed")
          };
        } else {
          probeRes = { ok: Boolean(raw), latencyMs: 0, detail: raw ? "probe_ok" : "probe_failed" };
        }
      } else {
        probeRes = await probeLoopbackTcpPort(record.localPort);
      }

      return sanitizeRedacted({
        ok: Boolean(alive && probeRes.ok),
        ...snapshot,
        alive,
        reachable: Boolean(probeRes.ok),
        latencyMs: probeRes.latencyMs ?? null,
        detail: probeRes.detail ?? null
      });
    } catch (err) {
      return sanitizeRedacted({
        ok: false,
        ...snapshot,
        alive,
        reachable: false,
        latencyMs: null,
        detail: err instanceof Error ? err.message : String(err)
      });
    }
  }

  async function checkTunnelHealth(idOrOptions) {
    if (typeof idOrOptions === "string") {
      const record = records.get(idOrOptions);
      if (!record) {
        return {
          ok: false,
          id: idOrOptions,
          alive: false,
          reachable: false,
          status: "not_found",
          latencyMs: null,
          detail: `Tunnel "${idOrOptions}" not found`
        };
      }
      return checkSingleTunnelHealth(record);
    }

    if (idOrOptions && typeof idOrOptions === "object" && typeof idOrOptions.id === "string") {
      return checkTunnelHealth(idOrOptions.id);
    }

    const active = [...records.values()].filter((r) => r.status === "active");
    const results = await Promise.all(active.map((r) => checkSingleTunnelHealth(r)));
    const healthy = results.filter((r) => r.ok).length;
    return {
      ok: results.every((r) => r.ok),
      total: results.length,
      healthy,
      unhealthy: results.length - healthy,
      tunnels: results
    };
  }

  async function closeTunnel(id, { graceMs } = {}) {
    const record = records.get(id);
    if (!record || record.status !== "active") {
      return { closed: false, alreadyClosed: true, id: String(id ?? "") };
    }

    record.closing = true;
    const child = record.child;
    const waitMs =
      Number.isFinite(Number(graceMs)) && Number(graceMs) > 0
        ? Number(graceMs)
        : isMockSpawn
          ? 20
          : 1500;

    if (child && child.exitCode === null && child.signalCode === null) {
      const waitExit = new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        timer.unref?.();
        child.once?.("exit", finish);
        child.once?.("close", finish);
      });

      try {
        child.kill?.("SIGTERM");
      } catch {
        // 忽略已退出进程 kill 异常
      }

      await waitExit;

      if (!isMockSpawn && record.status === "active" && record.pid) {
        await killProcessTree(record.pid, { platform, timeoutMs: waitMs });
      }
    }

    if (record.status === "active") {
      record.status = "closed";
      record.closedAt = new Date().toISOString();
    }
    if (activePorts.get(record.localPort) === record.id) {
      activePorts.delete(record.localPort);
    }

    return {
      closed: true,
      alreadyClosed: false,
      id: record.id,
      channel: record.channel,
      localPort: record.localPort,
      status: record.status
    };
  }

  async function stopAll(options = {}) {
    const activeIds = [...records.values()]
      .filter((record) => record.status === "active")
      .map((record) => record.id);

    if (activeIds.length === 0) {
      return { stopped: 0, results: [] };
    }

    const results = await Promise.all(activeIds.map((id) => closeTunnel(id, options)));
    return {
      stopped: results.filter((r) => r.closed).length,
      results
    };
  }

  return {
    openTunnel,
    listTunnels,
    checkTunnelHealth,
    closeTunnel,
    stopAll
  };
}

/**
 * 生成远端 File / Diff / PTY / Preview Bridge 推荐端口映射清单（严格绑定 `127.0.0.1`）。
 */
export function buildRecommendedTunnelMappings({ host, user, port, ports = {} } = {}) {
  const validatedHost = validateSshHostAlias(host);
  const split = splitUserAndHost(validatedHost);
  const effectiveUser = user !== undefined && user !== null && user !== "" ? String(user).trim() : split.user;
  const effectivePort = port !== undefined && port !== null && port !== "" ? validateTcpPort(port, "sshPort") : undefined;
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
 * 组合 `#sandbox/ssh-backend` 解析 `~/.ssh/config` 主机详情、远端运行态预检结果与推荐端口映射清单。
 * 安全约束：绝不将私钥路径、私钥内容、口令或令牌写入返回值与日志。
 */
export async function inspectRemoteWorkspaceConnection({
  host,
  remoteDir,
  sshConfigPath,
  execImpl,
  dryRun = false,
  bootstrap = false,
  ports,
  equaxisPackage = DEFAULT_EQUAXIS_PACKAGE,
  minNodeMajor = DEFAULT_MIN_NODE_MAJOR,
  platform = process.platform,
  sshPath = "ssh",
  timeoutMs = 30_000
} = {}) {
  const validatedHost = validateSshHostAlias(host);
  const validatedDir = remoteDir !== undefined ? validateRemoteWorkspacePath(remoteDir) : null;
  const split = splitUserAndHost(validatedHost);

  const hosts = listSshHosts(sshConfigPath);
  const matchedEntry =
    hosts.find((entry) => entry.alias === validatedHost) ??
    hosts.find((entry) => entry.alias === split.host) ??
    null;

  const effectiveUser = split.user ?? matchedEntry?.user ?? null;
  const effectivePort = matchedEntry?.port ?? null;

  const recommendedTunnels = buildRecommendedTunnelMappings({
    host: validatedHost,
    ...(effectiveUser ? { user: effectiveUser } : {}),
    ...(effectivePort ? { port: effectivePort } : {}),
    ports
  });

  // 不将 matchedEntry.identityFile 透传至 args 或返回结构，由 OpenSSH 按 alias 自主读取密钥，避免敏感路径与私钥信息泄漏
  const runtime = await bootstrapRemoteRuntime({
    host: validatedHost,
    ...(validatedDir !== null ? { remoteDir: validatedDir } : {}),
    ...(effectiveUser ? { user: effectiveUser } : {}),
    ...(effectivePort ? { port: effectivePort } : {}),
    installNative: Boolean(bootstrap),
    installEquaxis: Boolean(bootstrap),
    probeOnly: !bootstrap,
    equaxisPackage,
    minNodeMajor,
    platform,
    sshPath,
    timeoutMs,
    execImpl,
    dryRun
  });

  const sshConfig = {
    alias: matchedEntry?.alias ?? validatedHost,
    configured: Boolean(matchedEntry),
    configuredHostsCount: hosts.length,
    hostName: matchedEntry?.hostName ?? null,
    user: effectiveUser,
    port: effectivePort ?? 22,
    identityConfigured: Boolean(matchedEntry?.identityFile)
  };

  return sanitizeRedacted({
    ok: runtime.ok,
    ready: runtime.ready,
    host: validatedHost,
    remoteDir: runtime.remoteDir ?? validatedDir,
    sshConfig,
    runtime,
    recommendedTunnels
  });
}
