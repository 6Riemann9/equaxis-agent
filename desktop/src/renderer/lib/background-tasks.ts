import type { BackgroundApprovalItem, BackgroundSessionTaskItem } from "@shared/protocol";

/** startedAt 是进程的启动时间，同一个进程可服务多轮。 */
export function backgroundElapsedMs(
  session: BackgroundSessionTaskItem,
  updatedAt: string,
  nowMs: number
): number {
  const elapsed = Number.isFinite(session.elapsedMs) ? Math.max(0, session.elapsedMs) : 0;
  const observed = Date.parse(updatedAt);
  if (!session.isRunning || !Number.isFinite(observed)) return elapsed;
  return elapsed + Math.max(0, nowMs - observed);
}

export function approvalRemainingSeconds(
  item: BackgroundApprovalItem,
  nowMs: number
): number | null {
  const timeout = item.timeoutMs;
  const created = Date.parse(item.createdAt);
  if (!timeout || !Number.isFinite(timeout) || timeout < 0 || !Number.isFinite(created)) return null;
  const remaining = timeout - Math.max(0, nowMs - created);
  return Math.max(0, Math.ceil(remaining / 1000));
}

export function backgroundRetryDelayMs(consecutiveFailures: number): number | null {
  return [1000, 3000, 9000][consecutiveFailures - 1] ?? null;
}

export function canStopBackgroundRun(
  session: BackgroundSessionTaskItem
): session is BackgroundSessionTaskItem & { runStartedAtMs: number } {
  return Boolean(
    session.isRunning && !session.managedByHub && session.sessionId.trim() &&
    Number.isSafeInteger(session.runStartedAtMs) && (session.runStartedAtMs ?? 0) > 0
  );
}
