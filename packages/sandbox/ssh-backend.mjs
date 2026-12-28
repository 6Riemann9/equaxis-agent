import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseSshConfigContent,
  shellQuotePosix,
  validateSshConfigPath,
  validateSshTarget
} from "#protocol/ssh-core";
import { buildToolSubprocessEnv } from "./os-backends.mjs";

export { parseSshConfigContent, shellQuotePosix, validateSshTarget };

const MAX_SSH_CONFIG_BYTES = 1024 * 1024;

function defaultSshConfigPath() {
  return path.join(os.homedir(), ".ssh", "config");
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
    sshConfigPath,
    controlPathDir,
    baseEnv = process.env,
    rawCommand = false
  } = {}
) {
  const ssh = validateSshTarget(spec.ssh);
  const validatedConfigPath = validateSshConfigPath(sshConfigPath);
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
  if (validatedConfigPath) {
    sshArgs.push("-F", validatedConfigPath);
  }

  const persistSec = ssh.controlPersistSec ?? 300;
  // Windows OpenSSH 不支持 Unix Domain Socket ControlMaster，仅在非 Windows 启用多路复用（独占 0700 目录 + %C 防共享 /tmp 劫持）
  if (platform !== "win32" && persistSec > 0) {
    const ctlDir = controlPathDir ?? path.join(os.homedir(), ".equaxis", "ssh-ctl");
    try {
      fs.mkdirSync(ctlDir, { recursive: true, mode: 0o700 });
    } catch {
      // catch-ok: ControlMaster 控制目录被模拟或受限时交由后续 SSH 连接流程处理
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
  const cleanExtra = buildToolSubprocessEnv({}, {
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
