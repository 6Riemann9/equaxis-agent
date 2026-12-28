import { useSyncExternalStore } from "react";

export const NEW_COMPOSER_SESSION_KEY = "__new__";

export function toComposerUiKey(sessionId: string | null | undefined): string {
  return sessionId || NEW_COMPOSER_SESSION_KEY;
}

export interface ComposerUiEntry {
  readonly submitError: string | null;
  readonly attachmentErrors: readonly string[];
  readonly submitting: boolean;
  readonly lastSendError: string | null;
}

const EMPTY_ERRORS: readonly string[] = Object.freeze([]);
const DEFAULT_ENTRY: ComposerUiEntry = Object.freeze({
  submitError: null,
  attachmentErrors: EMPTY_ERRORS,
  submitting: false,
  lastSendError: null
});

const entries = new Map<string, ComposerUiEntry>();
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function updateEntry(
  sessionId: string | null | undefined,
  updater: (prev: ComposerUiEntry) => Partial<ComposerUiEntry>
): void {
  const key = toComposerUiKey(sessionId);
  const prev = entries.get(key) ?? DEFAULT_ENTRY;
  const patch = updater(prev);
  const nextSubmitError = patch.submitError !== undefined ? patch.submitError : prev.submitError;
  const nextAttachmentErrors =
    patch.attachmentErrors !== undefined ? patch.attachmentErrors : prev.attachmentErrors;
  const nextSubmitting = patch.submitting !== undefined ? patch.submitting : prev.submitting;
  const nextLastSendError =
    patch.lastSendError !== undefined ? patch.lastSendError : prev.lastSendError;

  if (
    nextSubmitError === prev.submitError &&
    sameStringArray(nextAttachmentErrors, prev.attachmentErrors) &&
    nextSubmitting === prev.submitting &&
    nextLastSendError === prev.lastSendError
  ) {
    return;
  }

  if (
    !nextSubmitError &&
    nextAttachmentErrors.length === 0 &&
    !nextSubmitting &&
    !nextLastSendError
  ) {
    entries.delete(key);
  } else {
    entries.set(
      key,
      Object.freeze({
        submitError: nextSubmitError,
        attachmentErrors:
          nextAttachmentErrors.length === 0 ? EMPTY_ERRORS : Object.freeze([...nextAttachmentErrors]),
        submitting: nextSubmitting,
        lastSendError: nextLastSendError
      })
    );
  }
  emitChange();
}

export function getComposerUiEntry(sessionId: string | null | undefined): ComposerUiEntry {
  return entries.get(toComposerUiKey(sessionId)) ?? DEFAULT_ENTRY;
}

export function setComposerSubmitError(
  sessionId: string | null | undefined,
  submitError: string | null
): void {
  updateEntry(sessionId, () => ({ submitError }));
}

export function setComposerAttachmentErrors(
  sessionId: string | null | undefined,
  errors: readonly string[]
): void {
  updateEntry(sessionId, () => ({ attachmentErrors: errors }));
}

export function setComposerSubmitting(
  sessionId: string | null | undefined,
  submitting: boolean
): void {
  updateEntry(sessionId, () => ({ submitting }));
}

export function isComposerSubmitting(sessionId: string | null | undefined): boolean {
  return getComposerUiEntry(sessionId).submitting;
}

export function setSessionLastSendError(
  sessionId: string | null | undefined,
  lastSendError: string | null
): void {
  updateEntry(sessionId, () => ({ lastSendError }));
}

export function getSessionLastSendError(sessionId: string | null | undefined): string | null {
  return getComposerUiEntry(sessionId).lastSendError;
}

export function clearComposerUiState(sessionId: string | null | undefined): void {
  const key = toComposerUiKey(sessionId);
  if (entries.delete(key)) {
    emitChange();
  }
}

export function resetAllComposerUiState(): void {
  if (entries.size > 0) {
    entries.clear();
    emitChange();
  }
}

function subscribeComposerUiState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React Hook：按会话隔离订阅提交态、发送报错与附件读取报错 */
export function useComposerUiState(sessionId: string | null | undefined): ComposerUiEntry {
  const key = toComposerUiKey(sessionId);
  return useSyncExternalStore(
    subscribeComposerUiState,
    () => entries.get(key) ?? DEFAULT_ENTRY,
    () => entries.get(key) ?? DEFAULT_ENTRY
  );
}

/** 判定异步操作的目标会话是否仍存活（防止已删除会话或欢迎页切换后写入无关会话） */
export function isComposerTargetAlive(
  state: { activeSessionId: string | null; sessions: readonly { id: string }[] },
  targetSessionId: string | null
): boolean {
  if (targetSessionId === null) {
    return state.activeSessionId === null;
  }
  return (
    state.activeSessionId === targetSessionId ||
    state.sessions.some((s) => s.id === targetSessionId)
  );
}

/** 判定异步操作完成后原目标会话是否仍处于当前已挂载组件/主窗格焦点上下文 */
export function isComposerTargetStillActive(
  state: { activeSessionId: string | null },
  targetSessionId: string | null,
  currentPropSessionId?: string,
  isMounted = true
): boolean {
  if (!isMounted) {
    return false;
  }
  if (currentPropSessionId !== undefined) {
    return currentPropSessionId === targetSessionId;
  }
  return state.activeSessionId === targetSessionId;
}
