import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSanitizedEnv } from "./os-backends.mjs";

const MAX_SSH_CONFIG_BYTES = 1024 * 1024;

function defaultSshConfigPath() {
  return path.join(os.homedir(), ".ssh", "config");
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
 * 只读解析 `~/.ssh/config`，过滤通配符 `*`/`?` 与 `!`，提取 Host alias、HostName、User、Port、IdentityFile。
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
 * 列出 `~/.ssh/config` 中配置的具体 SSH 主机别名列表。
 */
export function listSshHosts(configPath = defaultSshConfigPath()) {
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_SSH_CONFIG_BYTES) return [];
    const content = fs.readFileSync(configPath, "utf8");
    return parseSshConfigContent(content);
  } catch {
    return [];
  }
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
 * 探测本机 OpenSSH 客户端可用性与 `~/.ssh/config` 主机数。
 */
export function probeSshBackend({
  platform = process.platform,
  execFileImpl = execFile,
  sshConfigPath = defaultSshConfigPath()
} = {}) {
  const probeCmd = platform === "win32" ? "where" : "which";
  return new Promise((resolve) => {
    try {
      execFileImpl(probeCmd, ["ssh"], { timeout: 3000, windowsHide: true }, (whichErr, whichOut) => {
        const binary = !whichErr && whichOut ? String(whichOut).split(/\r?\n/)[0].trim() : null;
        if (!binary) {
          resolve({
            tier: "ssh",
            label: "SSH Remote",
            engine: null,
            binary: null,
            available: false,
            kernelIsolated: false,
            configuredHosts: 0,
            detail: "ssh client not found on PATH"
          });
          return;
        }
        execFileImpl(binary, ["-V"], { timeout: 3000, windowsHide: true }, (verErr, stdout, stderr) => {
          const verText = String(stderr || stdout || "").split(/\r?\n/)[0].trim();
          const hosts = listSshHosts(sshConfigPath);
          const ok = !verErr || verText.toLowerCase().includes("openssh");
          resolve({
            tier: "ssh",
            label: "SSH Remote",
            engine: ok ? "openssh" : null,
            binary,
            available: ok,
            // SSH 仅切换远程执行宿主，不对远端进程施加本机内核沙箱隔离
            kernelIsolated: false,
            configuredHosts: hosts.length,
            detail: ok
              ? `${verText || "openssh"} (${hosts.length} configured host${hosts.length === 1 ? "" : "s"})`
              : "ssh -V failed"
          });
        });
      });
    } catch (err) {
      resolve({
        tier: "ssh",
        label: "SSH Remote",
        engine: null,
        binary: null,
        available: false,
        kernelIsolated: false,
        configuredHosts: 0,
        detail: err instanceof Error ? err.message : String(err)
      });
    }
  });
}

/**
 * 构建 SSH 远端命令执行参数：强制 BatchMode、禁用伪终端污染、Windows 自动禁用 Unix ControlMaster。
 */
export function buildSshInvocation(
  spec,
  command,
  args = [],
  {
    platform = process.platform,
    sshPath = "ssh",
    controlPathDir,
    baseEnv = process.env,
    rawCommand = false
  } = {}
) {
  const ssh = validateSshTarget(spec.ssh);
  const sshArgs = [
    "-T",
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${ssh.connectTimeoutSec ?? 15}`,
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3"
  ];

  if (ssh.strictHostKeyChecking) {
    sshArgs.push("-o", `StrictHostKeyChecking=${ssh.strictHostKeyChecking}`);
  }
  if (ssh.port) {
    sshArgs.push("-p", String(ssh.port));
  }
  if (ssh.identityFile) {
    sshArgs.push("-i", ssh.identityFile);
  }

  const persistSec = ssh.controlPersistSec ?? 300;
  // Windows OpenSSH 不支持 Unix Domain Socket ControlMaster，仅在非 Windows 启用多路复用（独占 0700 目录 + %C 防共享 /tmp 劫持）
  if (platform !== "win32" && persistSec > 0) {
    const ctlDir = controlPathDir ?? path.join(os.homedir(), ".equaxis", "ssh-ctl");
    try {
      fs.mkdirSync(ctlDir, { recursive: true, mode: 0o700 });
    } catch {
      // ignore if directory creation mocked/restricted
    }
    const controlPath = path.posix.join(String(ctlDir).replaceAll("\\", "/"), "eqx-%C");
    sshArgs.push(
      "-o", "ControlMaster=auto",
      "-o", `ControlPersist=${persistSec}s`,
      "-o", `ControlPath=${controlPath}`
    );
  }

  const destination = ssh.user ? `${ssh.user}@${ssh.host}` : ssh.host;
  const remoteCwd = ssh.remoteCwd || "";

  // 只向远端安全导出允许的环境变量，不把宿主机 API key 带到远端
  const cleanExtra = buildSanitizedEnv({}, {
    scrub: true,
    allowlist: spec.envPolicy?.allowlist ?? [],
    extra: spec.envPolicy?.extra ?? {},
    allowSecretExtra: spec.envPolicy?.allowSecretExtra === true
  });
  const envExports = Object.entries(cleanExtra)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `export ${k}=${shellQuotePosix(v)}`);

  const cmdSegment = rawCommand
    ? String(command)
    : [command, ...args].map((part) => shellQuotePosix(part)).join(" ");
  const wrappedCmd = rawCommand ? `( ${cmdSegment}\n)` : cmdSegment;

  const scriptParts = [];
  if (remoteCwd) {
    scriptParts.push(`cd ${shellQuotePosix(remoteCwd)}`);
  }
  for (const exp of envExports) {
    scriptParts.push(exp);
  }
  scriptParts.push(wrappedCmd);
  const remoteScript = `sh -lc ${shellQuotePosix(scriptParts.join(" && "))}`;

  sshArgs.push("--", destination, remoteScript);

  // 本地 ssh 客户端需要保留 HOME / SSH_AUTH_SOCK 等代理/密钥环境以建立认证
  const localEnv = { ...baseEnv };
  return {
    command: sshPath,
    args: sshArgs,
    env: localEnv
  };
}
