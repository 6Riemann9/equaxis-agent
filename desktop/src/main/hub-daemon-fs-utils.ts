import fs from "node:fs";
import { HubDaemonClientError } from "./hub-daemon-types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_VALID_PID = 2_147_483_647;

export function normalizeHostname(raw: string): string {
  const trimmed = raw.trim();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

export function assertLoopbackHost(rawHost: string): string {
  const normalized = normalizeHostname(rawHost);
  if (normalized === "0.0.0.0" || normalized === "::") {
    return "127.0.0.1";
  }
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new HubDaemonClientError(
      `Refusing non-loopback Hub daemon host "${rawHost}"`,
      "EFORBIDDENHOST"
    );
  }
  return normalized;
}

export function formatHostForHeader(host: string): string {
  const norm = normalizeHostname(host);
  return norm === "::1" || norm.includes(":") ? `[${norm}]` : norm;
}

export function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_PID) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string })?.code === "EPERM";
  }
}

export function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readFirstExistingText(candidates: string[]): string | null {
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const value = fs.readFileSync(filePath, "utf8").trim();
      if (value) return value;
    } catch {
      // catch-ok: 忽略单个状态文件瞬态读取异常，继续尝试其余候选路径
    }
  }
  return null;
}

/**
 * 安全读取 `hub.log` 末尾最多 `maxLines` 行，为启动失败提供诊断上下文。
 */
export function readHubLogTailSafe(logPath: string, maxLines: number = 20): string {
  if (!logPath) return "";
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 20;
  const maxTailBytes = 64 * 1024;
  let fd: number | null = null;
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= 0) return "";
    const readLen = Math.min(stat.size, maxTailBytes);
    const start = Math.max(0, stat.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(logPath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
    let chunk = buf.subarray(0, bytesRead);
    if (start > 0) {
      const firstNl = chunk.indexOf(0x0a);
      if (firstNl !== -1 && firstNl + 1 < chunk.length) {
        chunk = chunk.subarray(firstNl + 1);
      }
    }
    const lines = chunk.toString("utf8").split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines.slice(-lineLimit).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // catch-ok: 清理 hub.log 只读句柄尽力而为
      }
    }
  }
}
