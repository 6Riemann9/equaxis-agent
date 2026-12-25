import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveWindowsNativePosixShell } from "./windows-shell-hints.mjs";

export const WINDOWS_BUSYBOX_RELEASE = Object.freeze({
  version: "2.56.1.windows.2",
  zipUrl:
    "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-busybox-64-bit.zip",
  zipSha256: "5384d777e7254568dc79a137e7d04e2b6070076af399d574bff06c3f3ffa53f0",
  zipEntry: "ucrt64/bin/busybox.exe",
  exeSha256: "1f1ba351c0e5e5cc1fc0316517d0474d782465b636e0e04f42f87d8449410bb3"
});

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 25_000;
const inFlightInstalls = new Map();
const backgroundAttemptedTargets = new Set();

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex").toLowerCase();
}

function pathOpsFor(rawPath) {
  return /^[a-zA-Z]:[\\/]/.test(String(rawPath ?? "")) || String(rawPath ?? "").includes("\\")
    ? path.win32
    : path;
}

/**
 * 解析当前环境下的 Windows BusyBox 落盘目标路径（严格遵循 EQUAXIS_AGENT_DIR / EQUAXIS_HOME 隔离）。
 *
 * @param {{ env?: Record<string, string | undefined>; agentDir?: string }} [options]
 * @returns {string | null}
 */
export function resolveWindowsBusyBoxTargetPath({ env = process.env, agentDir = undefined } = {}) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const explicitAgentDir =
    (typeof agentDir === "string" && agentDir.trim()) ||
    (typeof sourceEnv.EQUAXIS_AGENT_DIR === "string" && sourceEnv.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof sourceEnv.PI_CODING_AGENT_DIR === "string" && sourceEnv.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (explicitAgentDir) {
    return pathOpsFor(explicitAgentDir).join(explicitAgentDir, "bin", "busybox.exe");
  }
  const explicitEquaxisHome =
    typeof sourceEnv.EQUAXIS_HOME === "string" ? sourceEnv.EQUAXIS_HOME.trim() : "";
  if (explicitEquaxisHome) {
    const p = pathOpsFor(explicitEquaxisHome);
    const base = path.basename(explicitEquaxisHome).toLowerCase() === ".equaxis"
      ? explicitEquaxisHome
      : p.join(explicitEquaxisHome, ".equaxis");
    return p.join(base, "agent", "bin", "busybox.exe");
  }
  const home =
    (typeof sourceEnv.USERPROFILE === "string" && sourceEnv.USERPROFILE.trim()) ||
    (typeof sourceEnv.HOME === "string" && sourceEnv.HOME.trim()) ||
    "";
  if (!home) return null;
  return pathOpsFor(home).join(home, ".equaxis", "agent", "bin", "busybox.exe");
}

/**
 * 零外部依赖纯 Node ZIP 条目提取器（支持 STORE=0 与 DEFLATE=8），仅从压缩包提取单个目标二进制。
 *
 * @param {Buffer | Uint8Array} rawZip
 * @param {string} targetEntryName
 * @returns {Buffer}
 */
export function extractZipEntryBuffer(rawZip, targetEntryName) {
  const buf = Buffer.isBuffer(rawZip) ? rawZip : Buffer.from(rawZip);
  if (buf.length < 22) {
    throw new Error("Invalid ZIP archive: too small");
  }
  const minOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory");
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const wanted = String(targetEntryName ?? "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();

  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupt Central Directory entry");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const entryName = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .toLowerCase();
    cursor += 46 + nameLen + extraLen + commentLen;

    if (entryName !== wanted) continue;
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: corrupt local header for ${targetEntryName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Invalid ZIP archive: truncated payload for ${targetEntryName}`);
    }
    const payload = buf.subarray(dataStart, dataEnd);
    let output;
    if (method === 0) {
      output = Buffer.from(payload);
    } else if (method === 8) {
      output = zlib.inflateRawSync(payload);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${targetEntryName}`);
    }
    if (output.length !== uncompressedSize) {
      throw new Error(`Corrupt ZIP payload length for ${targetEntryName}: expected ${uncompressedSize}, got ${output.length}`);
    }
    return output;
  }
  throw new Error(`ZIP entry not found: ${targetEntryName}`);
}

function isAutoBootstrapDisabled(env = {}, allowInTests = false) {
  const explicit = String(env.EQUAXIS_WIN_POSIX_SHELL ?? "").trim();
  if (/^(?:0|off|false|none)$/i.test(explicit)) return true;
  if (/^(?:1|true|yes)$/i.test(String(env.PI_OFFLINE ?? "").trim())) return true;
  if (/^(?:1|true|yes)$/i.test(String(env.EQUAXIS_DISABLE_AUTO_BUSYBOX ?? "").trim())) return true;
  if (String(env.EQUAXIS_NETWORK_PROFILE ?? "").trim().toLowerCase() === "offline") return true;
  if (!allowInTests && env.NODE_TEST_CONTEXT) return true;
  return false;
}

/**
 * 确保 Windows 原生 POSIX Shell（busybox-w32）可用：
 * - 已存在于本机/打包目录/PATH/Scoop 时零网络直接返回；
 * - 缺失时按固定官方 Git for Windows UCRT 发布包拉取，并对 ZIP 与提取后的 busybox.exe 执行双重 SHA-256 强校验与原子落盘；
 * - 离线/禁用/下载或校验失败时安全返回降级状态，绝不阻断主流程。
 *
 * @param {{
 *   platform?: string;
 *   arch?: string;
 *   env?: Record<string, string | undefined>;
 *   agentDir?: string;
 *   repoRoot?: string;
 *   resourcesPath?: string;
 *   fetchImpl?: typeof fetch;
 *   timeoutMs?: number;
 *   allowInTests?: boolean;
 *   release?: typeof WINDOWS_BUSYBOX_RELEASE;
 * }} [options]
 */
export async function ensureWindowsNativePosixShell(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  if (platform !== "win32") {
    return { ok: false, status: "unsupported-platform" };
  }
  const existing = resolveWindowsNativePosixShell({
    platform,
    env,
    agentDir: options.agentDir,
    repoRoot: options.repoRoot,
    resourcesPath: options.resourcesPath
  });
  if (existing) {
    return { ok: true, status: "existing", shell: existing.shell };
  }
  if (arch !== "x64") {
    return { ok: false, status: "unsupported-arch" };
  }
  if (isAutoBootstrapDisabled(env, Boolean(options.allowInTests))) {
    return { ok: false, status: "skipped-disabled" };
  }
  const targetPath = resolveWindowsBusyBoxTargetPath({ env, agentDir: options.agentDir });
  if (!targetPath) {
    return { ok: false, status: "no-target-dir" };
  }
  if (inFlightInstalls.has(targetPath)) {
    return await inFlightInstalls.get(targetPath);
  }

  const release = options.release ?? WINDOWS_BUSYBOX_RELEASE;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { ok: false, status: "no-fetch" };
  }
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_DOWNLOAD_TIMEOUT_MS;

  const task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("busybox download timeout")), timeoutMs);
    timer.unref?.();
    let tmpPath = null;
    try {
      const response = await fetchFn(release.zipUrl, {
        redirect: "follow",
        signal: controller.signal
      });
      if (!response || !response.ok) {
        return {
          ok: false,
          status: "download-failed",
          error: `HTTP ${response?.status ?? "unknown"}`
        };
      }
      const zipBuffer = Buffer.from(await response.arrayBuffer());
      if (release.zipSha256) {
        const actualZipSha = sha256Hex(zipBuffer);
        if (actualZipSha !== release.zipSha256.toLowerCase()) {
          return {
            ok: false,
            status: "checksum-mismatch",
            error: `ZIP SHA-256 mismatch (expected ${release.zipSha256}, got ${actualZipSha})`
          };
        }
      }
      const exeBuffer = extractZipEntryBuffer(zipBuffer, release.zipEntry);
      if (release.exeSha256) {
        const actualExeSha = sha256Hex(exeBuffer);
        if (actualExeSha !== release.exeSha256.toLowerCase()) {
          return {
            ok: false,
            status: "checksum-mismatch",
            error: `busybox.exe SHA-256 mismatch (expected ${release.exeSha256}, got ${actualExeSha})`
          };
        }
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmpPath, exeBuffer);
      try {
        fs.renameSync(tmpPath, targetPath);
      } catch (renameErr) {
        if (fs.existsSync(targetPath)) {
          return { ok: true, status: "existing", shell: targetPath };
        }
        throw renameErr;
      }
      tmpPath = null;
      return { ok: true, status: "downloaded", shell: targetPath };
    } catch (error) {
      return {
        ok: false,
        status: "download-failed",
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      clearTimeout(timer);
      if (tmpPath) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // catch-ok: 清理临时下载文件失败时忽略，避免掩盖主错误
        }
      }
    }
  })();

  inFlightInstalls.set(targetPath, task);
  try {
    return await task;
  } finally {
    inFlightInstalls.delete(targetPath);
  }
}

/**
 * 后台非阻塞触发一次 Windows BusyBox 自举预热（同一目标路径每进程仅尝试一次，绝不阻塞当前命令）。
 *
 * @param {Parameters<typeof ensureWindowsNativePosixShell>[0]} [options]
 */
export function scheduleWindowsBusyBoxBootstrap(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "win32" || isAutoBootstrapDisabled(env, Boolean(options.allowInTests))) {
    return false;
  }
  const targetPath = resolveWindowsBusyBoxTargetPath({ env, agentDir: options.agentDir });
  if (!targetPath || backgroundAttemptedTargets.has(targetPath)) {
    return false;
  }
  backgroundAttemptedTargets.add(targetPath);
  void ensureWindowsNativePosixShell(options).catch(() => {
    // catch-ok: 后台自举失败时静默保持 PowerShell 兜底，不影响主流程
  });
  return true;
}
