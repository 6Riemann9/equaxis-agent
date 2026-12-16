import type { TraceRunSummary } from "./protocol/observability.js";

/**
 * 返回单次任务运行的权威唯一标识（优先使用稳定 `runId`，兼容早期缺少 `runId` 的裸 `traceId`）。
 */
export function traceKeyOf(item: Pick<TraceRunSummary, "runId" | "traceId">): string {
  return item.runId ?? item.traceId;
}

/**
 * 按精确 `runId` 或无歧义裸 `traceId` 安全匹配单次任务运行：
 * - 含 `@` 锚点或历史 `#N` 序号的标识仅允许精确匹配，绝不再按易随日志轮转漂移的顺序号模糊命中后续轮次；
 * - 裸 `traceId` 仅在同项目候选池中唯一存在 1 轮时返回，多轮歧义返回 `null`；
 * - 传入 `preferredProjectCwd` 时严格限制在匹配项目内搜索。
 */
export function findTraceRunById(
  traces: TraceRunSummary[],
  rawQueryId: string | null | undefined,
  preferredProjectCwd?: string
): TraceRunSummary | null {
  const queryId = String(rawQueryId ?? "").trim();
  if (!queryId || traces.length === 0) return null;

  const norm = (p?: string): string => (p ? p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : "");
  const normPref = norm(preferredProjectCwd);

  const pool = normPref
    ? traces.filter((item) => !item.projectCwd || norm(item.projectCwd) === normPref)
    : traces;

  const exactPrimary = pool.filter((item) => traceKeyOf(item) === queryId);
  if (exactPrimary.length === 1) return exactPrimary[0] ?? null;
  if (exactPrimary.length > 1) return null;

  const isUnfingerprintedSpanBookmark = /@s:[^~]+$/.test(queryId);
  const exactLegacy = pool.filter((item) => {
    if (!item.legacyRunIds?.includes(queryId)) return false;
    if (isUnfingerprintedSpanBookmark && (item.hasSiblingRuns || item.runIndex !== undefined)) {
      return false;
    }
    return true;
  });
  if (exactLegacy.length === 1) return exactLegacy[0] ?? null;
  if (exactLegacy.length > 1) return null;

  const atEntryIdx = queryId.indexOf("@e:");
  if (atEntryIdx > 0) {
    const baseTraceId = queryId.slice(0, atEntryIdx);
    const entryAnchor = queryId.slice(atEntryIdx + 3);
    if (entryAnchor && !entryAnchor.includes("@") && !entryAnchor.includes("#") && !entryAnchor.includes("~")) {
      const entryMatches = pool.filter(
        (item) =>
          item.traceId === baseTraceId &&
          Array.isArray(item.entryIds) &&
          item.entryIds.includes(entryAnchor)
      );
      if (entryMatches.length === 1) return entryMatches[0] ?? null;
    }
    return null;
  }

  if (queryId.includes("@") || queryId.includes("#")) {
    return null;
  }

  const sameTraceMatches = pool.filter((item) => item.traceId === queryId);
  if (sameTraceMatches.length !== 1) return null;
  const only = sameTraceMatches[0];
  if (!only || only.hasSiblingRuns || only.runIndex !== undefined) return null;
  return only;
}
