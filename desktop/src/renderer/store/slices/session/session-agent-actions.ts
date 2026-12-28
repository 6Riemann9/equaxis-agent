import {
  type AgentStreamEvent,
  type ChatMessage,
  type InlineReviewComment,
  type PermissionMode
} from "@shared/protocol";
import { setSessionAbortingState } from "../../../lib/abort-state";
import {
  clearSessionTransientActivity,
  setSessionTransientActivity
} from "../../../lib/agent-activity";
import {
  NEW_COMPOSER_SESSION_KEY,
  setSessionLastSendError,
  toComposerUiKey
} from "../../../lib/composer-ui-state";
import { clearQueueHold, queueHoldForEvent } from "../../../lib/prompt-queue";
import { getDesktopClient } from "../../../lib/client";
import { translate } from "../../../lib/i18n";
import { resolveNextCyclePermissionMode } from "../../../lib/permission-defaults";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { playNotificationSound } from "../../../lib/sound";
import {
  addStreamingId,
  commitSessionCacheUpdate,
  pickPrunedExtraCaches,
  removeStreamingId
} from "../session-cache-helpers";
import { syncSessionReviewComments } from "./review-comments-actions";
import {
  appendDeduplicatedSystemMessage,
  fetchVisibleApprovals,
  mergeReviewComments
} from "../session-helpers";
import { makeLocalId, type DesktopSliceCreator, type SessionSlice } from "../types";
import type { SessionBackgroundSyncActions } from "./session-background-sync";
import { reduceAgentEvent } from "./session-event-reducer";
import type { SessionStreamBuffer } from "./session-stream-buffer";
import type { SessionWatchdog } from "./session-watchdog";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

type TtsModules = {
  desktopTtsPlayer: (typeof import("../../../lib/tts-player"))["desktopTtsPlayer"];
  normalizeTtsSettings: (typeof import("../../../lib/tts-text-splitter"))["normalizeTtsSettings"];
};

let cachedTtsModules: TtsModules | null = null;
let ttsModulesPromise: Promise<TtsModules> | null = null;

function loadTtsModules(): Promise<TtsModules> {
  if (cachedTtsModules) return Promise.resolve(cachedTtsModules);
  if (!ttsModulesPromise) {
    ttsModulesPromise = Promise.all([
      import("../../../lib/tts-player"),
      import("../../../lib/tts-text-splitter")
    ]).then(([playerMod, splitterMod]) => {
      cachedTtsModules = {
        desktopTtsPlayer: playerMod.desktopTtsPlayer,
        normalizeTtsSettings: splitterMod.normalizeTtsSettings
      };
      return cachedTtsModules;
    });
  }
  return ttsModulesPromise;
}

/** 按需加载 TTS 播放器与分段设置，避免静态打入桌面端首屏入口包。 */
function withLoadedTts(run: (mods: TtsModules) => void): void {
  if (cachedTtsModules) {
    run(cachedTtsModules);
    return;
  }
  void loadTtsModules()
    .then(run)
    .catch(() => {
      // catch-ok: 按需加载 TTS 播放器失败时降级跳过自动朗读
    });
}

const GIT_REFRESH_DEBOUNCE_MS = 280;

export type SessionAgentActions = Pick<
  SessionSlice,
  | "setPermissionMode"
  | "cyclePermissionMode"
  | "clearPermissionNotice"
  | "setComposerDraft"
  | "setComposerAttachments"
  | "appendToComposer"
  | "sendPrompt"
  | "abortAgent"
  | "compactSession"
  | "setModel"
  | "setThinkingLevel"
  | "handleAgentEvent"
>;

/**
 * 构造权限模式切换、Composer 输入、Prompt 发送、Agent 控制与流式事件分发 Actions。
 */
export function createSessionAgentActions(deps: {
  set: SliceSet;
  get: SliceGet;
  streamBuffer: SessionStreamBuffer;
  watchdog: SessionWatchdog;
  backgroundSync: SessionBackgroundSyncActions;
  lastEventAtBySession: Map<string, number>;
  approvalSessionById: Map<string, string>;
  explicitSessionPermissionModes: Map<string, PermissionMode>;
  manuallyAbortedSessions: Set<string>;
  abortingSessions?: Map<string, Promise<void>>;
}): SessionAgentActions & { cleanupDeletedSession: (sessionId: string) => void } {
  const {
    set,
    get,
    streamBuffer,
    watchdog,
    backgroundSync,
    lastEventAtBySession,
    approvalSessionById,
    explicitSessionPermissionModes,
    manuallyAbortedSessions,
    abortingSessions
  } = deps;

  let refreshGitDebounce: ReturnType<typeof setTimeout> | null = null;
  let pendingAgentEndRefresh = false;
  const inFlightAborts = abortingSessions ?? new Map<string, Promise<void>>();
  // 等待主进程校验轮次时只暂停发送，继续接收流事件，避免丢失新一轮消息。
  const pendingGuardedAborts = new Map<string, Promise<void>>();
  const abortEpochBySession = new Map<string, number>();
  const inFlightSends = new Set<string>();
  const awaitingBackendStartForSend = new Map<string, number>();
  const modelSeqBySession = new Map<string, number>();
  const thinkingLevelSeqBySession = new Map<string, number>();
  let nextSendAttemptSeq = 0;
  let approvalFetchSeq = 0;

  interface TurnNotifyState {
    hadFatalError: boolean;
    hadAborted: boolean;
    inAutoRetry: boolean;
    retryAttemptErrored: boolean;
    pendingError: { message: string; timer: ReturnType<typeof setTimeout> | null } | null;
  }
  const RENDERER_ERROR_NOTIFY_DEFER_MS = 60;
  const turnNotificationBySession = new Map<string, TurnNotifyState>();

  const getOrCreateTurnNotifyState = (sessionId: string): TurnNotifyState => {
    let st = turnNotificationBySession.get(sessionId);
    if (!st) {
      st = {
        hadFatalError: false,
        hadAborted: false,
        inAutoRetry: false,
        retryAttemptErrored: false,
        pendingError: null
      };
      turnNotificationBySession.set(sessionId, st);
    }
    return st;
  };

  const clearPendingErrorNotify = (st: TurnNotifyState): void => {
    if (st.pendingError?.timer !== null && st.pendingError?.timer !== undefined) {
      clearTimeout(st.pendingError.timer);
    }
    st.pendingError = null;
  };

  const resetTurnNotifyState = (sessionId: string): void => {
    const st = turnNotificationBySession.get(sessionId);
    if (st) {
      clearPendingErrorNotify(st);
      turnNotificationBySession.delete(sessionId);
    }
  };

  const markTurnNotifyAborted = (sessionId: string): void => {
    const st = getOrCreateTurnNotifyState(sessionId);
    clearPendingErrorNotify(st);
    st.hadAborted = true;
    st.inAutoRetry = false;
    st.retryAttemptErrored = false;
  };

  const deliverBrowserNotification = (
    eventKey: "agentCompleted" | "approvalRequested" | "agentError",
    payload: { summary?: string; message?: string }
  ): void => {
    const currentSettings = get().settings;
    const isUnfocused =
      typeof document !== "undefined" &&
      (!document.hasFocus() || document.visibilityState === "hidden");

    if (currentSettings.notifications.enabled) {
      const eventEnabled = currentSettings.notifications.events[eventKey];
      if (eventEnabled && (!currentSettings.notifications.onlyWhenUnfocused || isUnfocused)) {
        if (
          currentSettings.notifications.soundEnabled &&
          currentSettings.notifications.soundPreset !== "none"
        ) {
          playNotificationSound(currentSettings.notifications.soundPreset);
        }
        const hasElectronBridge = typeof window !== "undefined" && Boolean(window.equaxis);
        if (
          !hasElectronBridge &&
          currentSettings.notifications.nativeBanner &&
          typeof window !== "undefined" &&
          typeof window.Notification === "function" &&
          window.Notification.permission === "granted"
        ) {
          const title =
            eventKey === "agentCompleted"
              ? "Equaxis · 任务已完成"
              : eventKey === "approvalRequested"
                ? "Equaxis · 等待审批"
                : "Equaxis · 执行失败";
          const body =
            eventKey === "approvalRequested"
              ? payload.summary || "请确认工具审批请求"
              : eventKey === "agentError"
                ? payload.message || "执行出现异常"
                : "当前会话已完成回复";
          try {
            new window.Notification(title, { body });
          } catch {
            // catch-ok: 浏览器原生通知构造在非安全上下文或权限被撤回时可能抛错，静默降级
          }
        }
      }
    }

    if (
      (eventKey === "agentCompleted" || eventKey === "approvalRequested") &&
      (currentSettings.notifications.flashTaskbar || currentSettings.code.notifyAttention) &&
      typeof document !== "undefined" &&
      !document.hasFocus()
    ) {
      void getDesktopClient().systemFlashAttention?.().catch(() => undefined);
    }
  };

  const flushPendingErrorNotify = (st: TurnNotifyState): boolean => {
    if (!st.pendingError) return false;
    const message = st.pendingError.message;
    clearPendingErrorNotify(st);
    st.hadFatalError = true;
    deliverBrowserNotification("agentError", { message });
    return true;
  };

  const settleMessagesOnAbort = (messages: readonly ChatMessage[]): ChatMessage[] => {
    let changed = false;
    const next = messages.map((m) => {
      const hasRunningTool = Boolean(m.tools?.some((t) => t.status === "running"));
      if (!m.streaming && !hasRunningTool) return m;
      changed = true;
      return {
        ...m,
        streaming: false,
        ...(m.role === "assistant" ? { aborted: true } : {}),
        ...(hasRunningTool
          ? {
              tools: m.tools!.map((t) =>
                t.status === "running" ? { ...t, status: "aborted" as const } : t
              )
            }
          : {})
      };
    });
    return changed ? next : (messages as ChatMessage[]);
  };

  const notifyEventIfNeeded = (event: AgentStreamEvent) => {
    const sid = event.sessionId;
    if (!sid) return;
    if (event.type === "approval_requested") {
      deliverBrowserNotification("approvalRequested", { summary: event.approval?.summary });
      return;
    }

    const st = getOrCreateTurnNotifyState(sid);
    switch (event.type) {
      case "status": {
        if (event.isRunning) {
          if (!st.inAutoRetry) {
            clearPendingErrorNotify(st);
            st.hadFatalError = false;
            st.hadAborted = false;
            st.retryAttemptErrored = false;
          }
        } else if (st.pendingError && !st.inAutoRetry) {
          flushPendingErrorNotify(st);
        }
        return;
      }
      case "message_start": {
        clearPendingErrorNotify(st);
        if (!st.inAutoRetry) {
          st.hadFatalError = false;
          st.hadAborted = false;
        }
        st.retryAttemptErrored = false;
        return;
      }
      case "message_end": {
        if (event.aborted) {
          clearPendingErrorNotify(st);
          st.hadAborted = true;
        }
        return;
      }
      case "auto_retry_start": {
        clearPendingErrorNotify(st);
        st.inAutoRetry = true;
        st.hadFatalError = false;
        st.retryAttemptErrored = false;
        return;
      }
      case "auto_retry_end": {
        st.inAutoRetry = false;
        if (event.success) {
          clearPendingErrorNotify(st);
          st.hadFatalError = false;
          st.retryAttemptErrored = false;
          return;
        }
        if (st.hadAborted || /^retry cancelled$/i.test(String(event.errorMessage ?? "").trim())) {
          clearPendingErrorNotify(st);
          st.hadAborted = true;
          return;
        }
        if (!st.hadFatalError) {
          if (!flushPendingErrorNotify(st)) {
            st.hadFatalError = true;
            deliverBrowserNotification("agentError", {
              message: event.errorMessage || "执行出现异常"
            });
          }
        }
        return;
      }
      case "error": {
        if (st.hadAborted) return;
        if (st.inAutoRetry) {
          st.retryAttemptErrored = true;
        }
        clearPendingErrorNotify(st);
        const message = event.message || "执行出现异常";
        const timer = setTimeout(() => {
          const latest = turnNotificationBySession.get(sid);
          if (!latest || !latest.pendingError || latest.pendingError.timer !== timer) return;
          if (latest.hadAborted || latest.inAutoRetry) {
            latest.pendingError = null;
            return;
          }
          latest.pendingError = null;
          latest.hadFatalError = true;
          deliverBrowserNotification("agentError", { message });
        }, RENDERER_ERROR_NOTIFY_DEFER_MS);
        (timer as { unref?: () => void }).unref?.();
        st.pendingError = { message, timer };
        return;
      }
      case "agent_end": {
        if (event.willRetry) {
          clearPendingErrorNotify(st);
          st.inAutoRetry = true;
          st.hadFatalError = false;
          st.retryAttemptErrored = false;
          return;
        }
        if (st.hadAborted) {
          clearPendingErrorNotify(st);
          return;
        }
        if (st.pendingError) {
          // 本轮发生致命错误：立刻下发单次执行失败通知并屏蔽“已完成”通知
          flushPendingErrorNotify(st);
          return;
        }
        if (st.hadFatalError) {
          return;
        }
        if (st.inAutoRetry && st.retryAttemptErrored) {
          st.hadFatalError = true;
          deliverBrowserNotification("agentError", { message: "执行出现异常" });
          return;
        }
        deliverBrowserNotification("agentCompleted", {});
        return;
      }
    }
  };

  const cleanupDeletedSession = (sessionId: string): void => {
    resetTurnNotifyState(sessionId);
    abortEpochBySession.delete(sessionId);
    awaitingBackendStartForSend.delete(sessionId);
    manuallyAbortedSessions.delete(sessionId);
    inFlightAborts.delete(sessionId);
    pendingGuardedAborts.delete(sessionId);
    modelSeqBySession.delete(sessionId);
    thinkingLevelSeqBySession.delete(sessionId);
  };

  return {
    cleanupDeletedSession,
    setPermissionMode: async (mode, opts) => {
      const { bootstrap, cwd, activeSessionId, locale, sessions } = get();
      const targetSessionId = opts?.sessionId ?? activeSessionId;
      const targetSessionRecord = targetSessionId
        ? sessions.find((s) => s.id === targetSessionId)
        : undefined;
      const targetCwd =
        opts?.sessionId && opts.sessionId !== activeSessionId
          ? targetSessionRecord?.cwd || cwd
          : cwd;
      const targetKey = toComposerUiKey(targetSessionId);
      setSessionLastSendError(targetKey, null);
      const sandboxed = Boolean(bootstrap?.sandboxed);
      if (mode === "bypass" && !sandboxed) {
        const reason = translate(locale, "sandboxOnlyBypass");
        setSessionLastSendError(targetKey, reason);
        if (targetSessionId === activeSessionId) {
          set({ permissionNotice: reason });
        }
        return;
      }

      const api = getDesktopClient();
      try {
        const check = await api.setPermissionMode({
          sessionId: targetSessionId ?? "preview",
          cwd: targetCwd,
          mode
        });
        const stillSameTarget =
          get().activeSessionId === targetSessionId && get().cwd === targetCwd;
        if (!check.ok) {
          const reason = check.reason
            ? sanitizeUserFacingError(check.reason)
            : translate(locale, "sandboxOnlyBypass");
          setSessionLastSendError(targetKey, reason);
          if (stillSameTarget) {
            set({
              permissionNotice: reason
            });
          }
          return;
        }
        if (targetSessionId) {
          if (opts?.markExplicit !== false) explicitSessionPermissionModes.set(targetSessionId, check.mode);
          else explicitSessionPermissionModes.delete(targetSessionId);
        }
        setSessionLastSendError(targetKey, null);
        set((state) => ({
          ...(stillSameTarget ? { permissionMode: check.mode, permissionNotice: null } : {}),
          sessions: state.sessions.map((s) =>
            targetSessionId && s.id === targetSessionId ? { ...s, permissionMode: check.mode } : s
          )
        }));
      } catch (err) {
        const reason = sanitizeUserFacingError(err);
        setSessionLastSendError(targetKey, reason);
        if (get().activeSessionId === targetSessionId && get().cwd === targetCwd) {
          set({ permissionNotice: reason });
        }
      }
    },

    cyclePermissionMode: async () => {
      const next = resolveNextCyclePermissionMode(get().permissionMode);
      await get().setPermissionMode(next);
    },

    clearPermissionNotice: () => set({ permissionNotice: null }),

    setComposerDraft: (composerDraft, sessionId) =>
      set((state) => {
        const targetId = sessionId ?? state.activeSessionId;
        const isPrimary = !sessionId || sessionId === state.activeSessionId;
        const nextBySession =
          targetId !== null && targetId !== undefined
            ? { ...state.composerDraftsBySession, [targetId]: composerDraft }
            : state.composerDraftsBySession;
        return isPrimary
          ? { composerDraft, composerDraftsBySession: nextBySession }
          : { composerDraftsBySession: nextBySession };
      }),

    setComposerAttachments: (updater, sessionId) => {
      set((state) => {
        const targetId = sessionId ?? state.activeSessionId;
        const isPrimary = !sessionId || sessionId === state.activeSessionId;
        const prevList = isPrimary
          ? state.composerAttachments
          : state.composerAttachmentsBySession?.[sessionId!] ?? [];
        const nextList = typeof updater === "function" ? updater(prevList) : updater;
        const nextBySession =
          targetId !== null && targetId !== undefined
            ? { ...state.composerAttachmentsBySession, [targetId]: nextList }
            : state.composerAttachmentsBySession;
        return isPrimary
          ? { composerAttachments: nextList, composerAttachmentsBySession: nextBySession }
          : { composerAttachmentsBySession: nextBySession };
      });
    },

    appendToComposer: (snippet, sessionId) => {
      set((state) => {
        const targetId = sessionId ?? state.activeSessionId;
        const isPrimary = !sessionId || sessionId === state.activeSessionId;
        const cur = isPrimary
          ? state.composerDraft
          : state.composerDraftsBySession?.[sessionId!] ?? "";
        const sep = cur && !cur.endsWith("\n") && !cur.endsWith(" ") ? "\n" : "";
        const nextDraft = `${cur}${sep}${snippet}`;
        const nextBySession =
          targetId !== null && targetId !== undefined
            ? { ...state.composerDraftsBySession, [targetId]: nextDraft }
            : state.composerDraftsBySession;
        return isPrimary
          ? { composerDraft: nextDraft, composerDraftsBySession: nextBySession }
          : { composerDraftsBySession: nextBySession };
      });
    },

    sendPrompt: (async (
      text: string,
      overrideComments?: InlineReviewComment[],
      opts?: {
        images?: Parameters<SessionSlice["sendPrompt"]>[2] extends infer O
          ? O extends { images?: infer I }
            ? I
            : never
          : never;
        displayAttachments?: Parameters<SessionSlice["sendPrompt"]>[2] extends infer O
          ? O extends { displayAttachments?: infer D }
            ? D
            : never
          : never;
        promptPrefix?: string;
        streamingBehavior?: "steer" | "followUp";
        targetSessionId?: string;
        expectedCwd?: string;
        onSessionResolved?: (sessionId: string) => void;
        onDisposition?: (disposition: string) => void;
      }
    ): Promise<boolean> => {
      streamBuffer.flushPendingDeltas();
      const trimmed = text.trim();
      const explicitSessionId = opts?.targetSessionId;
      const initialTargetId = explicitSessionId ?? get().activeSessionId;
      const isInitialTargetActive =
        !explicitSessionId || explicitSessionId === get().activeSessionId;
      const initialPendingComments =
        get().topMode === "chat" && !explicitSessionId
          ? []
          : isInitialTargetActive
            ? get().reviewComments
            : get().reviewCommentsBySession?.[initialTargetId!] ?? [];
      const commentsToSend = overrideComments ?? initialPendingComments;
      const promptImages = opts?.images?.length ? opts.images : undefined;
      const displayAttachments = opts?.displayAttachments?.length
        ? opts.displayAttachments
        : undefined;
      const hasAttachments = Boolean(
        promptImages?.length || displayAttachments?.length || opts?.promptPrefix
      );
      if (!trimmed && commentsToSend.length === 0 && !hasAttachments) return false;

      const sendLockKey = `${opts?.targetSessionId ?? get().activeSessionId ?? "__new__"}\0${trimmed}\0${opts?.streamingBehavior ?? ""}\0${commentsToSend.length}\0${promptImages?.length ?? 0}\0${displayAttachments?.length ?? 0}`;
      if (inFlightSends.has(sendLockKey)) return false;
      inFlightSends.add(sendLockKey);
      try {
        const api = getDesktopClient();
        const isTargetActive =
          !opts?.targetSessionId || opts.targetSessionId === get().activeSessionId;
        let sessionId = opts?.targetSessionId ?? get().activeSessionId;
        let sessionPath = isTargetActive
          ? get().activeSessionPath
          : (get().sessions.find((s) => s.id === opts?.targetSessionId)?.path ?? null);

        setSessionLastSendError(toComposerUiKey(sessionId), null);

        if (!sessionId) {
          const startedOnEmpty = get().activeSessionId === null;
          try {
            const created = await get().createSession({ fromComposer: true });
            if (!created) return false;
            sessionId = created.id;
            sessionPath = created.path;
            opts?.onSessionResolved?.(created.id);
            setSessionLastSendError(toComposerUiKey(sessionId), null);
          } catch (err) {
            const reason = sanitizeUserFacingError(err);
            setSessionLastSendError(NEW_COMPOSER_SESSION_KEY, reason);
            if (startedOnEmpty && get().activeSessionId === null) {
              set({ permissionNotice: reason });
            }
            return false;
          }
        }
        const pendingAbort = inFlightAborts.get(sessionId) ?? pendingGuardedAborts.get(sessionId);
        if (pendingAbort) {
          await pendingAbort.catch(() => {
            // catch-ok: 等待在途手动停止结束后再发送后续消息
          });
        }
        const abortEpochBeforeWindow = abortEpochBySession.get(sessionId) ?? 0;
        if (get().messageWindowBySession?.[sessionId]?.hasMoreAfter) {
          await get().loadLatestMessagesWindow(sessionId);
          // loadLatestMessagesWindow 异步期间若用户点击中止，立刻撤回发送且不得抹除 manuallyAbortedSessions 守卫
          if (
            (abortEpochBySession.get(sessionId) ?? 0) !== abortEpochBeforeWindow ||
            inFlightAborts.has(sessionId) || pendingGuardedAborts.has(sessionId)
          ) {
            opts?.onDisposition?.("aborted");
            return false;
          }
        }
        if ((abortEpochBySession.get(sessionId) ?? 0) !== abortEpochBeforeWindow) {
          opts?.onDisposition?.("aborted");
          return false;
        }
        manuallyAbortedSessions.delete(sessionId);
        inFlightAborts.delete(sessionId);
        setSessionAbortingState(sessionId, false);
        resetTurnNotifyState(sessionId);

        const activeSessionRecord = get().sessions.find((s) => s.id === sessionId);
        const wasRunning = Boolean(
          activeSessionRecord?.isRunning || get().streamingSessionIds.includes(sessionId!)
        );
        const streamingBehavior = pendingAbort
          ? opts?.streamingBehavior === "followUp"
            ? "followUp"
            : undefined
          : opts?.streamingBehavior ?? (wasRunning ? "steer" : undefined);
        // A background queue may outlive its project tab. Never borrow a
        // different session's working directory or permission mode.
        const isStillActiveBeforeSend =
          !opts?.targetSessionId || opts.targetSessionId === get().activeSessionId;
        if (opts?.targetSessionId && !isStillActiveBeforeSend && !activeSessionRecord?.cwd) {
          return false;
        }
        if (opts?.expectedCwd && opts.expectedCwd !== activeSessionRecord?.cwd) return false;
        const cwd =
          activeSessionRecord?.cwd ||
          (isStillActiveBeforeSend ? get().activeSessionCwd : "") ||
          get().cwd;
        const permissionMode = isStillActiveBeforeSend
          ? get().permissionMode
          : activeSessionRecord?.permissionMode ?? "default";
        const displayText =
          trimmed ||
          (hasAttachments
            ? get().locale === "zh"
              ? "请查看附加内容。"
              : "Please review the attached items."
            : get().locale === "zh"
              ? "请处理以下行内代码评审意见："
              : "Please address the following inline review comments:");
        const userMessage: ChatMessage = {
          id: makeLocalId("user"),
          role: "user",
          text: displayText,
          reviewComments: commentsToSend.length > 0 ? commentsToSend : undefined,
          attachments: displayAttachments,
          ...(promptImages && promptImages.length > 0 ? { images: promptImages } : {}),
          ...(opts?.promptPrefix ? { promptPrefix: opts.promptPrefix } : {}),
          timestamp: Date.now()
        };

        if (sessionId === get().activeSessionId) {
          withLoadedTts(({ desktopTtsPlayer }) => desktopTtsPlayer.stop(true));
        }
        lastEventAtBySession.set(sessionId, Date.now());
        set((state) => {
          const nextSessions = state.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  isRunning: true,
                  messageCount: s.messageCount + 1,
                  firstMessage: s.firstMessage || userMessage.text,
                  updatedAt: new Date().toISOString()
                }
              : s
          );
          const nextStreamingIds = addStreamingId(state.streamingSessionIds, sessionId!);
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: sessionId!,
            messages: [...(state.messagesBySession[sessionId!] ?? []), userMessage],
            windowMode: "append",
            touch: true,
            prune: true,
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions
          });
          const nextReviewCommentsBySession = !overrideComments
            ? syncSessionReviewComments(
                cache.reviewCommentsBySession ?? state.reviewCommentsBySession,
                sessionId,
                []
              )
            : cache.reviewCommentsBySession;
          return {
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            ...pickPrunedExtraCaches(cache),
            ...(nextReviewCommentsBySession
              ? { reviewCommentsBySession: nextReviewCommentsBySession }
              : {}),
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions,
            ...(!overrideComments && state.activeSessionId === sessionId
              ? { reviewComments: [] }
              : {})
          };
        });
        watchdog.syncStreamingWatchdog();

        const buildRollbackReviewCommentsPatch = (
          state: SessionSlice,
          cacheReviewCommentsBySession: Record<string, InlineReviewComment[]> | undefined
        ): Partial<Pick<SessionSlice, "reviewComments" | "reviewCommentsBySession">> => {
          if (overrideComments || commentsToSend.length === 0) return {};
          const baseBySession = cacheReviewCommentsBySession ?? state.reviewCommentsBySession;
          const isStillActive = state.activeSessionId === sessionId;
          const existingForTarget = isStillActive
            ? state.reviewComments
            : baseBySession?.[sessionId!] ?? [];
          const merged = mergeReviewComments(commentsToSend, existingForTarget);
          return {
            ...(isStillActive ? { reviewComments: merged } : {}),
            reviewCommentsBySession: syncSessionReviewComments(baseBySession, sessionId, merged)
          };
        };

        const rollbackWithNotice = (reasonText: string, prefix: "sys" | "err") => {
          const nextHold = /workspace_unavailable|Workspace directory does not exist/i.test(reasonText)
            ? "unavailable"
            : "failed";
          get().setQueueHold(sessionId!, nextHold);
          const safeReason = sanitizeUserFacingError(reasonText);
          setSessionLastSendError(toComposerUiKey(sessionId), safeReason);
          const noticeMsg: ChatMessage = {
            id: makeLocalId(prefix),
            role: "system",
            text: safeReason,
            timestamp: Date.now()
          };
          if (!wasRunning) lastEventAtBySession.delete(sessionId!);
          set((state) => {
            const nextSessions = state.sessions.map((s) =>
              s.id === sessionId
                ? {
                    ...s,
                    ...(wasRunning ? {} : { isRunning: false }),
                    messageCount: Math.max(0, s.messageCount - 1)
                  }
                : s
            );
            const nextStreamingIds = wasRunning
              ? state.streamingSessionIds
              : removeStreamingId(state.streamingSessionIds, sessionId!);
            const withoutOptimistic = (state.messagesBySession[sessionId!] ?? []).filter(
              (m) => m.id !== userMessage.id
            );
            const nextMsgs = appendDeduplicatedSystemMessage(withoutOptimistic, noticeMsg);
            const cache = commitSessionCacheUpdate({
              state,
              sessionId: sessionId!,
              messages: nextMsgs,
              windowMode: "append",
              touch: true,
              prune: true,
              streamingSessionIds: nextStreamingIds,
              sessions: nextSessions
            });
            return {
              messagesBySession: cache.messagesBySession,
              sessionAccessOrder: cache.sessionAccessOrder,
              messageWindowBySession: cache.messageWindowBySession,
              ...pickPrunedExtraCaches(cache),
              streamingSessionIds: nextStreamingIds,
              sessions: nextSessions,
              ...(state.activeSessionId === sessionId ? { permissionNotice: safeReason } : {}),
              ...buildRollbackReviewCommentsPatch(state, cache.reviewCommentsBySession)
            };
          });
          watchdog.syncStreamingWatchdog();
        };

        const sendAttemptToken = ++nextSendAttemptSeq;
        try {
          const { activeModel, thinkingLevel, executionEnv, selectedSshHost, sessionMeta } = get();
          // 后台队列出队发往非当前激活会话时，严禁将前台 activeModel / thinkingLevel 串用到后台会话
          const isForegroundSession = !sessionId || sessionId === get().activeSessionId;
          const meta = sessionId ? sessionMeta[sessionId] : undefined;
          const effectiveEnv = meta?.env ?? (isForegroundSession ? executionEnv : undefined);
          const effectiveSshHost =
            effectiveEnv === "ssh" ? meta?.sshHost || (isForegroundSession ? selectedSshHost : undefined) || undefined : undefined;
          const outgoingMessage = opts?.promptPrefix
            ? `${opts.promptPrefix}\n\n${displayText}`
            : displayText;
          awaitingBackendStartForSend.set(sessionId!, sendAttemptToken);
          const result = await api.agentSend({
            sessionId,
            cwd,
            sessionFile: sessionPath ?? undefined,
            message: outgoingMessage,
            permissionMode,
            reviewComments: commentsToSend.length > 0 ? commentsToSend : undefined,
            ...(promptImages ? { images: promptImages } : {}),
            ...(streamingBehavior ? { streamingBehavior } : {}),
            ...(isForegroundSession && activeModel
              ? { model: { provider: activeModel.provider, modelId: activeModel.id } }
              : {}),
            ...(isForegroundSession && thinkingLevel ? { thinkingLevel } : {}),
            ...(effectiveEnv ? { executionEnv: effectiveEnv } : {}),
            ...(effectiveSshHost ? { sshHost: effectiveSshHost } : {})
          });

          if (!result.accepted) {
            rollbackWithNotice(result.error || result.disposition || "Request was rejected by policy.", "sys");
            return false;
          }
          if (result.disposition === "deduplicated") {
            get().setQueueHold(sessionId!, "failed");
            // 后端短窗防连击去重未触发真实回合：静默撤回乐观气泡并复位本次未运行会话的 UI 态
            if (!wasRunning) lastEventAtBySession.delete(sessionId!);
            set((state) => {
              const nextSessions = state.sessions.map((s) =>
                s.id === sessionId
                  ? {
                      ...s,
                      ...(wasRunning ? {} : { isRunning: false }),
                      messageCount: Math.max(0, s.messageCount - 1)
                    }
                  : s
              );
              const nextStreamingIds = wasRunning
                ? state.streamingSessionIds
                : removeStreamingId(state.streamingSessionIds, sessionId!);
              const withoutOptimistic = (state.messagesBySession[sessionId!] ?? []).filter(
                (m) => m.id !== userMessage.id
              );
              const cache = commitSessionCacheUpdate({
                state,
                sessionId: sessionId!,
                messages: withoutOptimistic,
                windowMode: "append",
                touch: true,
                prune: true,
                streamingSessionIds: nextStreamingIds,
                sessions: nextSessions
              });
              return {
                messagesBySession: cache.messagesBySession,
                sessionAccessOrder: cache.sessionAccessOrder,
                messageWindowBySession: cache.messageWindowBySession,
                ...pickPrunedExtraCaches(cache),
                streamingSessionIds: nextStreamingIds,
                sessions: nextSessions,
                ...buildRollbackReviewCommentsPatch(state, cache.reviewCommentsBySession)
              };
            });
            watchdog.syncStreamingWatchdog();
            return false;
          }
          if (
            result.disposition === "aborted" ||
            (abortEpochBySession.get(sessionId!) ?? 0) !== abortEpochBeforeWindow
          ) {
            opts?.onDisposition?.(result.disposition === "aborted" ? "aborted" : "aborted_started");
            lastEventAtBySession.delete(sessionId!);
            withLoadedTts(({ desktopTtsPlayer }) =>
              desktopTtsPlayer.clearStreamBuffers(sessionId!)
            );
            get().setQueueHold(sessionId!, "stopped");
            const dropOptimisticUserMsg = result.disposition === "aborted";
            set((state) => {
              const nextSessions = state.sessions.map((s) =>
                s.id === sessionId
                  ? {
                      ...s,
                      isRunning: false,
                      ...(dropOptimisticUserMsg
                        ? { messageCount: Math.max(0, s.messageCount - 1) }
                        : {})
                    }
                  : s
              );
              const nextStreamingIds = removeStreamingId(state.streamingSessionIds, sessionId!);
              const baseMessages = dropOptimisticUserMsg
                ? (state.messagesBySession[sessionId!] ?? []).filter((m) => m.id !== userMessage.id)
                : state.messagesBySession[sessionId!] ?? [];
              const settledMessages = settleMessagesOnAbort(baseMessages);
              const cache = commitSessionCacheUpdate({
                state,
                sessionId: sessionId!,
                messages: settledMessages,
                windowMode: "append",
                touch: true,
                prune: true,
                streamingSessionIds: nextStreamingIds,
                sessions: nextSessions
              });
              return {
                sessions: nextSessions,
                streamingSessionIds: nextStreamingIds,
                messagesBySession: cache.messagesBySession,
                sessionAccessOrder: cache.sessionAccessOrder,
                messageWindowBySession: cache.messageWindowBySession,
                ...pickPrunedExtraCaches(cache)
              };
            });
            watchdog.syncStreamingWatchdog();
            return false;
          }
          if (result.disposition === "handled" && !wasRunning) {
            // 同步命令已在返回前结束且 status(false) 可能被在途守卫拦截时，立即复位运行态避免 UI 挂死
            if (awaitingBackendStartForSend.get(sessionId!) === sendAttemptToken) {
              awaitingBackendStartForSend.delete(sessionId!);
            }
            lastEventAtBySession.delete(sessionId!);
            set((state) => ({
              sessions: state.sessions.map((s) =>
                s.id === sessionId ? { ...s, isRunning: false } : s
              ),
              streamingSessionIds: removeStreamingId(state.streamingSessionIds, sessionId!)
            }));
            watchdog.syncStreamingWatchdog();
          }
          return true;
        } catch (err) {
          rollbackWithNotice(err instanceof Error ? err.message : String(err), "err");
          return false;
        } finally {
          if (awaitingBackendStartForSend.get(sessionId!) === sendAttemptToken) {
            awaitingBackendStartForSend.delete(sessionId!);
          }
        }
      } finally {
        inFlightSends.delete(sendLockKey);
      }
    }) as unknown as SessionSlice["sendPrompt"],

    abortAgent: async (targetSessionId, expectedRunStartedAtMs) => {
      streamBuffer.flushPendingDeltas();
      const guarded = expectedRunStartedAtMs !== undefined;
      if (guarded && !targetSessionId) throw new Error("BACKGROUND_RUN_CHANGED");
      const sessionId = targetSessionId ?? get().activeSessionId;
      if (!sessionId) return;
      const existingAbort = inFlightAborts.get(sessionId) ?? pendingGuardedAborts.get(sessionId);
      if (existingAbort) {
        if (guarded) await existingAbort;
        else await existingAbort.catch(() => undefined);
        return;
      }

      const settleUiStopped = () => {
        streamBuffer.clearSessionPendingDeltas(sessionId);
        lastEventAtBySession.delete(sessionId);
        set((state) => {
          const nextSessions = state.sessions.map((s) =>
            s.id === sessionId ? { ...s, isRunning: false } : s
          );
          const nextStreamingIds = removeStreamingId(state.streamingSessionIds, sessionId);
          const nextApprovals = state.approvals.filter((item) => {
            const owner = item.sessionId ?? approvalSessionById.get(item.id);
            if (owner === sessionId) {
              approvalSessionById.delete(item.id);
              return false;
            }
            return true;
          });
          for (const [aid, sid] of approvalSessionById.entries()) {
            if (sid === sessionId) approvalSessionById.delete(aid);
          }
          const settledMessages = settleMessagesOnAbort(state.messagesBySession[sessionId] ?? []);
          const cache = commitSessionCacheUpdate({
            state,
            sessionId,
            messages: settledMessages,
            windowMode: "append",
            touch: true,
            prune: true,
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions
          });
          return {
            sessions: nextSessions,
            streamingSessionIds: nextStreamingIds,
            approvals: nextApprovals,
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            ...pickPrunedExtraCaches(cache)
          };
        });
        watchdog.syncStreamingWatchdog();
      };

      const markStopped = () => {
        abortEpochBySession.set(sessionId, (abortEpochBySession.get(sessionId) ?? 0) + 1);
        approvalFetchSeq += 1;
        awaitingBackendStartForSend.delete(sessionId);
        manuallyAbortedSessions.add(sessionId);
        markTurnNotifyAborted(sessionId);
        clearSessionTransientActivity(sessionId);
        get().setQueueHold(sessionId, "stopped");
        settleUiStopped();
        withLoadedTts(({ desktopTtsPlayer }) => {
          desktopTtsPlayer.clearStreamBuffers(sessionId);
          if (sessionId === get().activeSessionId) {
            desktopTtsPlayer.stop(true);
          }
        });
      };

      const aborts = guarded ? pendingGuardedAborts : inFlightAborts;
      setSessionAbortingState(sessionId, true);
      if (!guarded) markStopped();
      const task = (async () => {
        try {
          await getDesktopClient().agentAbort(
            guarded ? { sessionId, expectedRunStartedAtMs } : { sessionId }
          );
          if (guarded) markStopped();
        } catch (err) {
          if (guarded) throw err;
          set({ permissionNotice: sanitizeUserFacingError(err) });
        }
      })();
      aborts.set(sessionId, task);
      try {
        await task;
      } finally {
        if (aborts.get(sessionId) === task) aborts.delete(sessionId);
        setSessionAbortingState(sessionId, false);
        if (!guarded) settleUiStopped();
        backgroundSync.scheduleBackgroundRefresh(0);
      }
    },

    compactSession: (async (targetSessionId?: string): Promise<boolean> => {
      const { activeSessionId, locale } = get();
      const sessionId = targetSessionId ?? activeSessionId;
      if (!sessionId) {
        set({
          permissionNotice:
            locale === "zh"
              ? "当前没有活跃会话，无法执行上下文压缩（/compact）。"
              : "No active session to compact."
        });
        return false;
      }
      setSessionLastSendError(toComposerUiKey(sessionId), null);
      try {
        await getDesktopClient().agentCompact({ sessionId });
        return true;
      } catch (err) {
        const reason = sanitizeUserFacingError(err);
        setSessionLastSendError(toComposerUiKey(sessionId), reason);
        if (get().activeSessionId === sessionId) {
          set({ permissionNotice: reason });
        }
        return false;
      }
    }) as unknown as SessionSlice["compactSession"],

    setModel: async (provider, modelId, opts) => {
      const activeSid = get().activeSessionId;
      const targetSessionId = opts?.sessionId ?? activeSid;
      const isPrimaryTarget = !opts?.sessionId || opts.sessionId === activeSid;
      const prevModel = isPrimaryTarget
        ? get().activeModel
        : (targetSessionId ? get().modelBySession?.[targetSessionId] : undefined) ?? get().activeModel;
      const requested = { provider, id: modelId };
      set((state) => ({
        ...(isPrimaryTarget ? { activeModel: requested } : {}),
        ...(targetSessionId
          ? { modelBySession: { ...(state.modelBySession ?? {}), [targetSessionId]: requested } }
          : {})
      }));
      if (targetSessionId) {
        const reqSeq = (modelSeqBySession.get(targetSessionId) ?? 0) + 1;
        modelSeqBySession.set(targetSessionId, reqSeq);
        try {
          await getDesktopClient().agentSetModel({ sessionId: targetSessionId, provider, modelId });
        } catch (err) {
          const curLiveModel = isPrimaryTarget
            ? get().activeModel
            : get().modelBySession?.[targetSessionId];
          if (
            modelSeqBySession.get(targetSessionId) !== reqSeq ||
            (isPrimaryTarget && get().activeSessionId !== targetSessionId) ||
            curLiveModel !== requested
          ) return;
          const reason = sanitizeUserFacingError(err);
          const fallbackLabel = prevModel ? `${prevModel.provider}/${prevModel.id}` : "previous model";
          const notice = `Failed to switch model to ${provider}/${modelId}: ${reason} (reverted to ${fallbackLabel})`;
          if (!isPrimaryTarget) {
            setSessionLastSendError(toComposerUiKey(targetSessionId), notice);
          }
          set((state) => {
            const nextMap = { ...(state.modelBySession ?? {}) };
            if (prevModel) nextMap[targetSessionId] = prevModel;
            else delete nextMap[targetSessionId];
            return {
              modelBySession: nextMap,
              ...(isPrimaryTarget ? { activeModel: prevModel, permissionNotice: notice } : {})
            };
          });
        }
      }
    },

    setThinkingLevel: async (level, opts) => {
      const activeSid = get().activeSessionId;
      const targetSessionId = opts?.sessionId ?? activeSid;
      const isPrimaryTarget = !opts?.sessionId || opts.sessionId === activeSid;
      const prevThinkingLevel = isPrimaryTarget
        ? get().thinkingLevel
        : (targetSessionId ? get().thinkingLevelBySession?.[targetSessionId] : undefined) ?? get().thinkingLevel;
      set((state) => ({
        ...(isPrimaryTarget ? { thinkingLevel: level } : {}),
        ...(targetSessionId
          ? { thinkingLevelBySession: { ...(state.thinkingLevelBySession ?? {}), [targetSessionId]: level } }
          : {})
      }));
      if (targetSessionId) {
        const reqSeq = (thinkingLevelSeqBySession.get(targetSessionId) ?? 0) + 1;
        thinkingLevelSeqBySession.set(targetSessionId, reqSeq);
        try {
          await getDesktopClient().agentSetThinkingLevel({ sessionId: targetSessionId, level });
        } catch (err) {
          if (thinkingLevelSeqBySession.get(targetSessionId) !== reqSeq || (isPrimaryTarget && get().activeSessionId !== targetSessionId)) return;
          const reason = sanitizeUserFacingError(err);
          const notice = `Failed to set thinking level to ${level}: ${reason} (reverted to ${prevThinkingLevel})`;
          if (!isPrimaryTarget) {
            setSessionLastSendError(toComposerUiKey(targetSessionId), notice);
          }
          set((state) => ({
            thinkingLevelBySession: {
              ...(state.thinkingLevelBySession ?? {}),
              [targetSessionId]: prevThinkingLevel
            },
            ...(isPrimaryTarget ? { thinkingLevel: prevThinkingLevel, permissionNotice: notice } : {})
          }));
        }
      }
    },

    handleAgentEvent: (event) => {
      const isAbortedWindow =
        inFlightAborts.has(event.sessionId) || manuallyAbortedSessions.has(event.sessionId);

      // 高频文本/思考/工具增量走节流批处理；主动中止窗口内直接屏蔽，防止 UI 复活
      if (
        event.type === "text_delta" ||
        event.type === "thinking_delta" ||
        event.type === "tool_update"
      ) {
        if (isAbortedWindow) {
          withLoadedTts(({ desktopTtsPlayer }) =>
            desktopTtsPlayer.clearStreamBuffers(event.sessionId)
          );
          return;
        }
        if (event.type === "text_delta" || event.type === "thinking_delta") {
          clearSessionTransientActivity(event.sessionId, "retrying");
        }
        streamBuffer.enqueueDeltaEvent(event);
        if (event.type === "text_delta" && event.sessionId === get().activeSessionId) {
          const ttsSetting = get().settings.tts;
          withLoadedTts(({ desktopTtsPlayer, normalizeTtsSettings }) => {
            const tts = normalizeTtsSettings(ttsSetting);
            if (tts.enabled && tts.autoRead) {
              desktopTtsPlayer.handleStreamDelta(
                event.sessionId,
                event.messageId,
                event.delta,
                tts
              );
            }
          });
        }
        return;
      }

      const isTerminalAgentEnd = event.type === "agent_end" && !event.willRetry;

      // 遇新回合运行信号、错误或结束事件时清除等待首帧起跑标记；仍在途等待新一轮 agentSend 时屏蔽上一轮延迟抵达的 status(false)
      if (
        (event.type === "status" && event.isRunning) ||
        event.type === "message_start" ||
        event.type === "tool_start" ||
        event.type === "compaction_start" ||
        event.type === "auto_retry_start" ||
        event.type === "agent_end" ||
        event.type === "error"
      ) {
        awaitingBackendStartForSend.delete(event.sessionId);
      } else if (
        !isAbortedWindow &&
        event.type === "status" &&
        !event.isRunning &&
        awaitingBackendStartForSend.has(event.sessionId)
      ) {
        return;
      }

      // 主动中止窗口内彻底屏蔽晚到的运行态/启动/审批事件，防止子任务或流式消息复活
      if (
        isAbortedWindow &&
        (event.type === "message_start" ||
          event.type === "tool_start" ||
          event.type === "compaction_start" ||
          event.type === "auto_retry_start" ||
          (event.type === "agent_end" && Boolean(event.willRetry)) ||
          (event.type === "status" && event.isRunning) ||
          event.type === "approval_requested")
      ) {
        return;
      }

      // 遇到结构化事件或状态收尾前先同步冲刷缓冲增量，严格保证事件时序
      streamBuffer.flushPendingDeltas();
      const { sessionId } = event;
      if (
        isAbortedWindow ||
        (event.type === "status" && !event.isRunning) ||
        event.type === "error" ||
        isTerminalAgentEnd
      ) {
        lastEventAtBySession.delete(sessionId);
      } else {
        lastEventAtBySession.set(sessionId, Date.now());
      }

      // 同步活动状态条的后台压缩 / 自动重试瞬态状态
      if (event.type === "compaction_start") {
        setSessionTransientActivity(sessionId, {
          kind: "compacting",
          reason: event.reason,
          startedAt: Date.now()
        });
      } else if (event.type === "compaction_end") {
        clearSessionTransientActivity(sessionId, "compacting");
      } else if (event.type === "auto_retry_start") {
        setSessionTransientActivity(sessionId, {
          kind: "retrying",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          errorMessage: event.errorMessage,
          startedAt: Date.now()
        });
        if (get().queueHolds[sessionId] === "failed") {
          set((state) => ({ queueHolds: clearQueueHold(state.queueHolds, sessionId) }));
        }
      } else if (event.type === "auto_retry_end") {
        clearSessionTransientActivity(sessionId, "retrying");
        if (event.success && get().queueHolds[sessionId] === "failed") {
          set((state) => ({ queueHolds: clearQueueHold(state.queueHolds, sessionId) }));
        }
      } else if (event.type === "agent_end" && event.willRetry) {
        if (get().queueHolds[sessionId] === "failed") {
          set((state) => ({ queueHolds: clearQueueHold(state.queueHolds, sessionId) }));
        }
      } else if (event.type === "message_start" || event.type === "tool_start") {
        clearSessionTransientActivity(sessionId, "retrying");
      } else if ((event.type === "status" && !event.isRunning) || isTerminalAgentEnd) {
        clearSessionTransientActivity(sessionId);
      }

      if (event.type === "approval_requested") {
        approvalSessionById.set(event.approval.id, sessionId);
      } else if (event.type === "approval_resolved") {
        approvalSessionById.delete(event.id);
        approvalFetchSeq += 1;
      } else if (event.type === "todo_updated") {
        if (typeof get().applyTodoGraph === "function") {
          get().applyTodoGraph(sessionId, event.graph);
        } else {
          set((state) =>
            reduceAgentEvent(state, event, { inFlightAborts, manuallyAbortedSessions })
          );
        }
        watchdog.syncStreamingWatchdog();
        return;
      } else if (event.type === "swarm_updated") {
        if (typeof get().applySwarmUpdate === "function") {
          get().applySwarmUpdate(event.overview);
        } else {
          set((state) =>
            reduceAgentEvent(state, event, { inFlightAborts, manuallyAbortedSessions })
          );
        }
        watchdog.syncStreamingWatchdog();
        return;
      } else if (event.type === "swarm_board_message") {
        if (typeof get().appendSwarmBoardMessage === "function") {
          get().appendSwarmBoardMessage(event.swarmId, event.message, {
            autoSelect: sessionId === get().activeSessionId
          });
        } else {
          set((state) =>
            reduceAgentEvent(state, event, { inFlightAborts, manuallyAbortedSessions })
          );
        }
        watchdog.syncStreamingWatchdog();
        return;
      }

      const stateBefore = get();
      const hold = queueHoldForEvent(event);
      if (hold && stateBefore.queuedPromptsBySession[sessionId]?.length) {
        stateBefore.setQueueHold(sessionId, hold);
      }
      const wasRunningBefore = Boolean(
        stateBefore.sessions.find((s) => s.id === sessionId)?.isRunning ||
          stateBefore.streamingSessionIds.includes(sessionId)
      );
      set((state) =>
        reduceAgentEvent(state, event, { inFlightAborts, manuallyAbortedSessions })
      );
      watchdog.syncStreamingWatchdog();

      if (
        !isAbortedWindow &&
        (isTerminalAgentEnd || (event.type === "status" && !event.isRunning))
      ) {
        if (sessionId === get().activeSessionId) {
          const ttsSetting = get().settings.tts;
          withLoadedTts(({ desktopTtsPlayer, normalizeTtsSettings }) =>
            desktopTtsPlayer.flushStream(sessionId, normalizeTtsSettings(ttsSetting))
          );
        }
      } else if (event.type === "error" || isAbortedWindow) {
        withLoadedTts(({ desktopTtsPlayer }) => desktopTtsPlayer.clearStreamBuffers(sessionId));
      }

      if (
        ((event.type === "status" && !event.isRunning && wasRunningBefore) ||
          isTerminalAgentEnd) &&
        !manuallyAbortedSessions.has(sessionId) &&
        (get().queuedPromptsBySession[sessionId]?.length ?? 0) > 0
      ) {
        queueMicrotask(() => {
          void get().flushNextQueuedPrompt(sessionId);
        });
      }

      if (!isAbortedWindow) {
        notifyEventIfNeeded(event);
      }

      if (event.type === "approval_requested" || event.type === "approval_resolved") {
        backgroundSync.scheduleBackgroundRefresh(0);
      } else if (
        event.type === "status" ||
        isTerminalAgentEnd ||
        event.type === "error"
      ) {
        backgroundSync.scheduleBackgroundRefresh(120);
      }

      if (
        !inFlightAborts.has(sessionId) &&
        !(isAbortedWindow && event.type !== "approval_resolved") &&
        (event.type === "approval_requested" ||
          event.type === "approval_resolved" ||
          (event.type === "system_notice" && /approval|审批/i.test(event.message)))
      ) {
        const currentCwd = get().cwd;
        if (currentCwd) {
          const fetchSeq = ++approvalFetchSeq;
          const expectedActiveSessionId = get().activeSessionId;
          const expectedSplitSessionId = get().splitSessionId;
          const client = getDesktopClient();
          void fetchVisibleApprovals(client, get(), {
            primaryCwd: currentCwd,
            approvalSessionMap: approvalSessionById
          })
            .then((approvals) => {
              const latest = get();
              if (
                approvalFetchSeq !== fetchSeq ||
                latest.cwd !== currentCwd ||
                latest.activeSessionId !== expectedActiveSessionId ||
                latest.splitSessionId !== expectedSplitSessionId ||
                inFlightAborts.has(sessionId)
              ) {
                return;
              }
              for (const item of approvals) {
                if (item.sessionId) approvalSessionById.set(item.id, item.sessionId);
              }
              set({ approvals });
            })
            .catch(() => undefined);
          if (
            event.type === "approval_resolved" &&
            typeof client.sessionApprovalRulesList === "function"
          ) {
            void client
              .sessionApprovalRulesList({ cwd: currentCwd, sessionId })
              .then((sessionApprovalRules) => {
                if (get().cwd === currentCwd && get().activeSessionId === sessionId) {
                  set({ sessionApprovalRules });
                }
              })
              .catch(() => undefined);
          }
        }
      }

      if (event.type === "tool_end" || isTerminalAgentEnd) {
        if (event.type === "tool_end" && event.status === "done") {
          const stateAfter = get();
          const sessionMsgs = stateAfter.messagesBySession[sessionId] ?? [];
          const ownerMsg = sessionMsgs.find((m) => m.id === event.messageId);
          const finishedTool = ownerMsg?.tools?.find((t) => t.id === event.toolId);
          if (finishedTool) {
            if (
              /^(?:write|write_file|create_file|edit)$/i.test(finishedTool.name) &&
              stateAfter.cwd
            ) {
              void get().refreshFileTree(stateAfter.cwd);
            }
            if (
              /^(?:write|write_file|create_file|edit)$/i.test(finishedTool.name.trim()) &&
              sessionId === stateAfter.activeSessionId &&
              stateAfter.topMode === "code" &&
              stateAfter.sidebarView === "sessions"
            ) {
              const autoPreviewParams = {
                toolName: finishedTool.name,
                argsSummary: finishedTool.argsSummary,
                status: event.status,
                cwd: stateAfter.cwd,
                isActiveSession: true,
                topMode: stateAfter.topMode,
                sidebarView: stateAfter.sidebarView,
                previewState: stateAfter.previewState
              };
              void import("../../../lib/chat-file-links")
                .then(({ shouldAutoPreviewWrittenHtml }) => {
                  const autoPreviewRelPath = shouldAutoPreviewWrittenHtml(autoPreviewParams);
                  if (autoPreviewRelPath) {
                    void get().openPreviewTarget(autoPreviewRelPath).catch(() => undefined);
                  }
                })
                .catch(() => {
                  // catch-ok: 按需加载自动预览路径判定失败时跳过自动打开预览
                });
            }
          }
        }

        if (isTerminalAgentEnd) {
          pendingAgentEndRefresh = true;
        }
        if (refreshGitDebounce !== null) {
          clearTimeout(refreshGitDebounce);
        }
        const scheduledCwd = get().cwd;
        refreshGitDebounce = setTimeout(() => {
          const shouldRefreshAll = pendingAgentEndRefresh;
          pendingAgentEndRefresh = false;
          refreshGitDebounce = null;
          // 若防抖等待期间工作区已切换，放弃执行旧工作区的 Git/文件/治理刷新
          if (get().cwd !== scheduledCwd) return;
          void get().refreshGit();
          if (shouldRefreshAll) {
            void get().refreshFileTree();
            void get().refreshGovernance();
          }
        }, GIT_REFRESH_DEBOUNCE_MS);
      }
    }
  };
}
