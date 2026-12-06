import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSshConfigContent as parseSshConfigCore } from "#protocol/ssh-core";
import type { SshHostEntry } from "../../shared/protocol.js";

const MAX_SSH_CONFIG_BYTES = 1024 * 1024;

export function defaultSshConfigPath(): string {
  return path.join(os.homedir(), ".ssh", "config");
}

/**
 * 只读解析 `~/.ssh/config` 文本，复用 `#protocol/ssh-core` 统一解析内核并投影为 `SshHostEntry[]`。
 */
export function parseSshConfigContent(content: string): SshHostEntry[] {
  return parseSshConfigCore(content).map((entry) => {
    const out: SshHostEntry = { alias: entry.alias };
    if (entry.hostName !== undefined) out.hostName = entry.hostName;
    if (entry.user !== undefined) out.user = entry.user;
    if (entry.port !== undefined) out.port = entry.port;
    return out;
  });
}

export function listSshHosts(configPath: string = defaultSshConfigPath()): SshHostEntry[] {
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_SSH_CONFIG_BYTES) {
      return [];
    }
    const content = fs.readFileSync(configPath, "utf8");
    return parseSshConfigContent(content);
  } catch {
    // catch-ok: ~/.ssh/config 不存在或无权限读取时安全降级为空主机列表
    return [];
  }
}
