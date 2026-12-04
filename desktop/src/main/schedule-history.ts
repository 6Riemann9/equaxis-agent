import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ScheduledRunHistoryResult,
  ScheduledTaskRunRecord,
  ScheduledTaskRunStatus
} from "../shared/protocol.js";
import { atomicWriteJsonFile } from "./desktop-extras.js";

export const DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES = 200;
export const DEFAULT_SCHEDULE_PATCH_MAX_BYTES = 16 * 1024;
export const DEFAULT_SCHEDULE_DIFF_STAT_MAX_BYTES = 4 * 1024;
export const DEFAULT_SCHEDULE_ERROR_MAX_BYTES = 2 * 1024;

const VALID_RUN_STATUSES = new Set<ScheduledTaskRunStatus>([
  "ok",
  "error",
  "budget_exceeded"
]);
const historyWriteLocks = new Map<string, Promise<unknown>>();

function withHistoryWriteLock<T>(historyFile: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(historyFile);
  const prev = historyWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  historyWriteLocks.set(key, next);
  const cleanup = () => {
    if (historyWriteLocks.get(key) === next) {
      historyWriteLocks.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

function sameResolvedPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function defaultScheduleRunsPath(): string {
  return path.join(os.homedir(), ".equaxis", "desktop-schedule-runs.json");
}

/**
 * 按 UTF-8 字节上限安全截断文本，保证不劈裂多字节字符且结果总字节数严格不超过 `maxBytes`。
 */
export function truncateUtf8ByBytes(
  input: string,
  maxBytes: number,
  suffix: string = "\n... [patch truncated]"
): string {
  const text = String(input ?? "");
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (limit === 0) return "";

  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return text;

  const suffixBuf = Buffer.from(suffix, "utf8");
  const effectiveSuffix = suffixBuf.length < limit ? suffix : "";
  let end = effectiveSuffix ? limit - suffixBuf.length : limit;

  // 若截断点处于多字节 UTF-8 续字节（10xxxxxx）上，回退至当前字符起始字节之前
  if (end < buf.length && (buf[end] & 0xc0) === 0x80) {
    while (end > 0 && (buf[end] & 0xc0) === 0x80) {
      end -= 1;
    }
  }

  return buf.subarray(0, end).toString("utf8") + effectiveSuffix;
}

function parseOptionalNonNegNumber(raw: unknown, decimals = 6): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Number(raw.toFixed(decimals));
}

function parseOptionalNonNegInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

/**
 * 清洗并规范化单条定时任务执行历史记录；不合法记录返回 null，保证账本读入鲁棒性。
 */
export function sanitizeScheduledRunRecord(
  raw: unknown,
  options: { maxPatchBytes?: number } = {}
): ScheduledTaskRunRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  const runId = typeof rec.runId === "string" ? rec.runId.trim() : "";
  const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
  const taskName = typeof rec.taskName === "string" ? rec.taskName.trim() : "";
  const cwdRaw = typeof rec.cwd === "string" ? rec.cwd.trim() : "";
  const startedAt = typeof rec.startedAt === "string" ? rec.startedAt.trim() : "";
  const finishedAt = typeof rec.finishedAt === "string" ? rec.finishedAt.trim() : "";
  if (!runId || !taskId || !taskName || !cwdRaw || !startedAt || !finishedAt) {
    return null;
  }

  const status =
    typeof rec.status === "string" && VALID_RUN_STATUSES.has(rec.status as ScheduledTaskRunStatus)
      ? (rec.status as ScheduledTaskRunStatus)
      : "error";

  const durationMs = parseOptionalNonNegInt(rec.durationMs) ?? 0;
  const costUsd = parseOptionalNonNegNumber(rec.costUsd) ?? 0;
  const maxPatchBytes =
    typeof options.maxPatchBytes === "number" && Number.isFinite(options.maxPatchBytes)
      ? Math.max(0, Math.floor(options.maxPatchBytes))
      : DEFAULT_SCHEDULE_PATCH_MAX_BYTES;

  const inputTokens = parseOptionalNonNegInt(rec.inputTokens);
  const outputTokens = parseOptionalNonNegInt(rec.outputTokens);
  const budgetUsdLimit = parseOptionalNonNegNumber(rec.budgetUsdLimit);
  const changedFilesCount = parseOptionalNonNegInt(rec.changedFilesCount);

  const worktreePath =
    typeof rec.worktreePath === "string" && rec.worktreePath.trim()
      ? path.resolve(rec.worktreePath.trim())
      : undefined;
  const worktreeBranch =
    typeof rec.worktreeBranch === "string" && rec.worktreeBranch.trim()
      ? rec.worktreeBranch.trim()
      : undefined;

  const diffStatRaw =
    typeof rec.diffStat === "string" && rec.diffStat.trim() ? rec.diffStat.trimEnd() : undefined;
  const diffStat = diffStatRaw
    ? truncateUtf8ByBytes(diffStatRaw, DEFAULT_SCHEDULE_DIFF_STAT_MAX_BYTES, "\n... [stat truncated]")
    : undefined;

  const patchRaw =
    typeof rec.patchPreview === "string" && rec.patchPreview.length > 0
      ? rec.patchPreview
      : undefined;
  const patchPreview = patchRaw ? truncateUtf8ByBytes(patchRaw, maxPatchBytes) : undefined;

  const errorRaw =
    typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : undefined;
  const error = errorRaw
    ? truncateUtf8ByBytes(errorRaw, DEFAULT_SCHEDULE_ERROR_MAX_BYTES, "... [truncated]")
    : undefined;

  return {
    runId,
    taskId,
    taskName,
    cwd: path.resolve(cwdRaw),
    startedAt,
    finishedAt,
    durationMs,
    status,
    isolatedWorktree: Boolean(rec.isolatedWorktree),
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    costUsd,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(budgetUsdLimit !== undefined ? { budgetUsdLimit } : {}),
    ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
    ...(diffStat ? { diffStat } : {}),
    ...(patchPreview ? { patchPreview } : {}),
    ...(error ? { error } : {})
  };
}

/**
 * 读取历史账本中的全部有效执行记录（按新到旧排列）；文件缺失或损坏时安全回退空数组。
 */
export function readScheduledRunRecords(
  historyFile: string = defaultScheduleRunsPath(),
  options: { maxEntries?: number; maxPatchBytes?: number } = {}
): ScheduledTaskRunRecord[] {
  const maxEntries =
    typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries)
      ? Math.max(1, Math.floor(options.maxEntries))
      : DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES;

  try {
    const raw = fs.readFileSync(historyFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const rawRuns = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { runs?: unknown }).runs)
        ? (parsed as { runs: unknown[] }).runs
        : [];

    const out: ScheduledTaskRunRecord[] = [];
    for (const item of rawRuns) {
      const clean = sanitizeScheduledRunRecord(item, { maxPatchBytes: options.maxPatchBytes });
      if (clean) {
        out.push(clean);
        if (out.length >= maxEntries) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export type AppendScheduledRunInput = Omit<ScheduledTaskRunRecord, "runId"> & {
  runId?: string;
};

/**
 * 原子追加一条定时任务执行记录至持久化账本，自动截断超长 patch 并按上限裁剪历史条目。
 */
export async function appendScheduledRunRecord(
  input: AppendScheduledRunInput,
  options: {
    historyFile?: string;
    maxEntries?: number;
    maxPatchBytes?: number;
  } = {}
): Promise<ScheduledTaskRunRecord> {
  const historyFile = options.historyFile ?? defaultScheduleRunsPath();
  const maxEntries =
    typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries)
      ? Math.max(1, Math.floor(options.maxEntries))
      : DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES;
  const maxPatchBytes =
    typeof options.maxPatchBytes === "number" && Number.isFinite(options.maxPatchBytes)
      ? Math.max(0, Math.floor(options.maxPatchBytes))
      : DEFAULT_SCHEDULE_PATCH_MAX_BYTES;

  const candidate: ScheduledTaskRunRecord = {
    ...input,
    runId:
      typeof input.runId === "string" && input.runId.trim()
        ? input.runId.trim()
        : `run-${randomUUID()}`
  };
  const clean = sanitizeScheduledRunRecord(candidate, { maxPatchBytes });
  if (!clean) {
    throw new Error("Invalid scheduled task run record payload");
  }

  return await withHistoryWriteLock(historyFile, async () => {
    const existing = readScheduledRunRecords(historyFile, { maxEntries, maxPatchBytes });
    const nextRuns = [clean, ...existing.filter((r) => r.runId !== clean.runId)].slice(
      0,
      maxEntries
    );
    atomicWriteJsonFile(historyFile, {
      version: 1,
      runs: nextRuns
    });
    return clean;
  });
}

/**
 * 按工作区 `cwd` 与可选 `taskId` 筛选并聚合执行历史账本，返回分页切片与全量汇总指标。
 */
export function queryScheduledRunHistory(
  params: {
    cwd: string;
    taskId?: string;
    limit?: number;
  },
  options: {
    historyFile?: string;
    maxEntries?: number;
    maxPatchBytes?: number;
  } = {}
): ScheduledRunHistoryResult {
  const historyFile = options.historyFile ?? defaultScheduleRunsPath();
  const maxEntries =
    typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries)
      ? Math.max(1, Math.floor(options.maxEntries))
      : DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES;
  const resolvedCwd = path.resolve(params.cwd);
  const taskIdFilter = typeof params.taskId === "string" ? params.taskId.trim() : "";

  const allRuns = readScheduledRunRecords(historyFile, {
    maxEntries,
    maxPatchBytes: options.maxPatchBytes
  });

  const matched = allRuns.filter((run) => {
    if (!sameResolvedPath(run.cwd, resolvedCwd)) return false;
    if (taskIdFilter && run.taskId !== taskIdFilter) return false;
    return true;
  });

  let totalCost = 0;
  for (const run of matched) {
    totalCost += Number.isFinite(run.costUsd) ? run.costUsd : 0;
  }

  const effectiveLimit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.min(maxEntries, Math.max(0, Math.floor(params.limit)))
      : maxEntries;

  return {
    runs: matched.slice(0, effectiveLimit),
    totalCostUsd: Number(totalCost.toFixed(6)),
    totalRuns: matched.length
  };
}
