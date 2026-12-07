import { useSyncExternalStore } from "react";

const abortingSessions = new Set<string>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

function emitAbortStateChange(): void {
  snapshotVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

/** 标记指定会话是否正处于前端主动中止（inFlightAborts）过渡窗口内 */
export function setSessionAbortingState(sessionId: string, aborting: boolean): void {
  if (!sessionId) return;
  const changed = aborting
    ? !abortingSessions.has(sessionId) && (abortingSessions.add(sessionId), true)
    : abortingSessions.delete(sessionId);
  if (changed) {
    emitAbortStateChange();
  }
}

/** 读取指定会话当前是否处于正在中止过渡态 */
export function isSessionAborting(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && abortingSessions.has(sessionId));
}

function subscribeAbortState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React Hook：订阅指定会话是否处于「正在停止…」过渡态 */
export function useIsSessionAborting(sessionId: string | null | undefined): boolean {
  useSyncExternalStore(
    subscribeAbortState,
    () => snapshotVersion,
    () => snapshotVersion
  );
  return isSessionAborting(sessionId);
}
