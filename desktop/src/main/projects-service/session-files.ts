import fs from "node:fs";
import path from "node:path";
import type { SessionDetailPayload, SessionExportResult } from "../../shared/protocol.js";
import { isInsideAuthorizedSessionsRoot } from "../agent-bridge/session-helpers.js";
import { formatSessionExportDocument } from "../session-export-html.js";
import type { SessionIndexStore } from "../session-index.js";
import {
  getPiEncodedSessionDir,
  isExistingDirectory,
  isRootFilesystemPath,
  normalizePathForCompare
} from "./paths-and-env.js";

const TRANSIENT_WIN_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_WIN_LOCK_RETRY_DELAYS_MS = [15, 30, 60, 120, 200] as const;

function sleepSyncBestEffort(delayMs: number): void {
  if (!(delayMs > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(delayMs));
  } catch {
    const until = Date.now() + delayMs;
    while (Date.now() < until) {
      // fallback busy wait when SharedArrayBuffer is unavailable
    }
  }
}

function runSyncWithWinLockRetry<T>(
  op: () => T,
  delaysMs: readonly number[] = DEFAULT_WIN_LOCK_RETRY_DELAYS_MS
): T {
  let attempt = 0;
  while (true) {
    try {
      return op();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (!TRANSIENT_WIN_LOCK_CODES.has(code) || attempt >= delaysMs.length) {
        throw err;
      }
      sleepSyncBestEffort(delaysMs[attempt]);
      attempt += 1;
    }
  }
}

/**
 * 校验目标路径是否真实位于 Pi 会话目录之内、未越界符号链接，且首行为有效 Pi session header。
 */
export function assertValidSessionFilePath(
  sessionPath: string,
  piAgentHomeDir?: string
): { realPath: string; header: Record<string, any>; restText: string } {
  const trimmed = sessionPath?.trim();
  if (!trimmed) {
    throw new Error("Session file path is required");
  }
  if (!fs.existsSync(trimmed)) {
    throw new Error(`Session file does not exist: ${trimmed}`);
  }
  const stat = fs.lstatSync(trimmed);
  if (stat.isSymbolicLink()) {
    throw new Error("Refusing to operate on symbolic link session file");
  }
  const realPath = fs.realpathSync.native(trimmed);
  if (!isInsideAuthorizedSessionsRoot(realPath, piAgentHomeDir)) {
    throw new Error("Session file lies outside Equaxis sessions directory");
  }
  if (path.extname(realPath).toLowerCase() !== ".jsonl") {
    throw new Error("Refusing non-.jsonl session file operation");
  }
  const fileStat = fs.statSync(realPath);
  if (!fileStat.isFile()) {
    throw new Error("Target session path is not a regular file");
  }

  const content = fs.readFileSync(realPath, "utf8");
  const nlIdx = content.indexOf("\n");
  const firstLine = (nlIdx === -1 ? content : content.slice(0, nlIdx)).replace(/\r$/, "");
  const restText = nlIdx === -1 ? "" : content.slice(nlIdx + 1);
  let header: Record<string, any>;
  try {
    header = JSON.parse(firstLine) as Record<string, any>;
  } catch {
    throw new Error("Session file header is not valid JSON");
  }
  if (!header || typeof header !== "object" || header.type !== "session") {
    throw new Error("Target file is not a valid Equaxis session JSONL file");
  }

  return { realPath, header, restText };
}

/**
 * 安全删除指定会话 JSONL 文件并同步移除会话索引记录。
 */
export function deleteSessionFileSafe(
  sessionPath: string,
  piAgentHomeDir?: string,
  sessionIndex?: SessionIndexStore
): void {
  const { realPath } = assertValidSessionFilePath(sessionPath, piAgentHomeDir);
  // Windows 下刚停止运行中的 Agent 子进程可能短暂占用文件句柄，使用有界重试避免删失败
  fs.rmSync(realPath, { force: false, maxRetries: 5, retryDelay: 60 });
  if (sessionIndex && !sessionIndex.isClosed()) {
    sessionIndex.removePath(realPath);
  }
}

/**
 * 将会话文件归属到指定项目目录：重写第 1 行 header.cwd 并原子迁移到对应编码目录。
 */
export function reassignSessionFileSafe(params: {
  sessionPath: string;
  targetCwd: string;
  piAgentHomeDir?: string;
  sessionIndex?: SessionIndexStore;
  retryDelaysMs?: readonly number[];
  fsOps?: Pick<typeof fs, "writeFileSync" | "renameSync" | "unlinkSync" | "existsSync">;
}): { newPath: string; newCwd: string } {
  const fsApi = params.fsOps ?? fs;
  const retryDelays = params.retryDelaysMs ?? DEFAULT_WIN_LOCK_RETRY_DELAYS_MS;
  const targetResolved = path.resolve(params.targetCwd);
  if (isRootFilesystemPath(targetResolved) || !isExistingDirectory(targetResolved)) {
    throw new Error(`Invalid target project directory: ${targetResolved}`);
  }

  const { realPath, header, restText } = assertValidSessionFilePath(
    params.sessionPath,
    params.piAgentHomeDir
  );

  const nextHeader = { ...header, cwd: targetResolved };
  const nextContent =
    restText.length > 0
      ? `${JSON.stringify(nextHeader)}\n${restText}`
      : `${JSON.stringify(nextHeader)}\n`;

  const destDir = getPiEncodedSessionDir(targetResolved, params.piAgentHomeDir);
  fs.mkdirSync(destDir, { recursive: true });
  const baseName = path.basename(realPath);
  let destPath = path.join(destDir, baseName);

  const sameDestination =
    normalizePathForCompare(realPath) === normalizePathForCompare(destPath);
  if (!sameDestination && fsApi.existsSync(destPath)) {
    const stem = path.basename(baseName, ".jsonl");
    destPath = path.join(destDir, `${stem}-${Date.now()}.jsonl`);
  }

  const tmpPath = path.join(
    destDir,
    `.${baseName}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fsApi.writeFileSync(tmpPath, nextContent, "utf8");
    try {
      runSyncWithWinLockRetry(() => fsApi.renameSync(tmpPath, destPath), retryDelays);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (sameDestination && process.platform === "win32" && TRANSIENT_WIN_LOCK_CODES.has(code)) {
        // 同路径迁移遇到 Windows 文件锁占用时，回退重试直接覆写目标文件
        runSyncWithWinLockRetry(
          () => fsApi.writeFileSync(destPath, nextContent, "utf8"),
          retryDelays
        );
      } else {
        throw renameErr;
      }
    }
    if (!sameDestination && fsApi.existsSync(realPath)) {
      try {
        runSyncWithWinLockRetry(() => fsApi.unlinkSync(realPath), retryDelays);
      } catch (unlinkErr) {
        if (fsApi.existsSync(destPath)) {
          try {
            fsApi.unlinkSync(destPath);
          } catch {
            // catch-ok: 回滚删除目标文件仅尽力而为，保留并抛出原始 unlinkErr 避免掩盖主错误
          }
        }
        throw unlinkErr;
      }
    }
  } finally {
    if (fsApi.existsSync(tmpPath)) {
      try {
        fsApi.unlinkSync(tmpPath);
      } catch {
        // catch-ok: 清理临时迁移文件失败仅作收尾忽略，避免覆盖主流程结果或抛出次要异常
      }
    }
  }

  if (params.sessionIndex && !params.sessionIndex.isClosed()) {
    if (!sameDestination) {
      params.sessionIndex.removePath(realPath);
    }
    params.sessionIndex.syncSessionFile(destPath);
  }

  return { newPath: destPath, newCwd: targetResolved };
}

/**
 * 格式化并导出会话详情文档。
 */
export function formatSessionExport(
  detail: SessionDetailPayload,
  format: "json" | "markdown" | "html"
): SessionExportResult {
  return formatSessionExportDocument(detail, format);
}
