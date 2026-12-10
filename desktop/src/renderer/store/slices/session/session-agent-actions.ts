import {
  PERMISSION_MODES,
  type AgentStreamEvent,
  type ChatMessage,
  type InlineReviewComment,
  type PermissionMode
} from "@shared/protocol";
import { setSessionAbortingState } from "../../../lib/abort-state";
import { shouldAutoPreviewWrittenHtml } from "../../../lib/chat-file-links";
import { getDesktopClient } from "../../../lib/client";
import { translate } from "../../../lib/i18n";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { playNotificationSound } from "../../../lib/sound";
import { desktopTtsPlayer } from "../../../lib/tts-player";
import { normalizeTtsSettings } from "../../../lib/tts-text-splitter";
import {
  addStreamingId,
  commitSessionCacheUpdate,
  removeStreamingId
} from "../session-cache-helpers";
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
}): SessionAgentActions {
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
  const abortEpochBySession = new Map<string, number>();
  const inFlightSends = new Set<string>();
  const awaitingBackendStartForSend = new Map<string, number>();
  let nextSendAttemptSeq = 0;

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
    const currentSettings = get().settings;
    const isUnfocused =
      typeof document !== "undefined" &&
      (!document.hasFocus() || document.visibilityState === "hidden");

    if (
      currentSettings.notifications.enabled &&
      (event.type === "agent_end" ||
        event.type === "approval_requested" ||
        event.type === "error")
    ) {
      const eventKey =
        event.type === "agent_end"
          ? "agentCompleted"
          : event.type === "approval_requested"
            ? "approvalRequested"
            : "agentError";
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
            event.type === "agent_end"
              ? "Equaxis · 任务已完成"
              : event.type === "approval_requested"
                ? "Equaxis · 等待审批"
                : "Equaxis · 执行失败";
          const body =
            event.type === "approval_requested"
              ? event.approval?.summary || "请确认工具审批请求"
              : event.type === "error"
                ? event.message || "执行出现异常"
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
      (event.type === "agent_end" || event.type === "approval_requested") &&
      (currentSettings.notifications.flashTaskbar || currentSettings.code.notifyAttention) &&
      typeof document !== "undefined" &&
      !document.hasFocus()
    ) {
      void getDesktopClient().systemFlashAttention?.().catch(() => undefined);
    }
  };

  return {
    setPermissionMode: async (mode, opts) => {
      const { bootstrap, cwd, activeSessionId, locale } = get();
      const targetSessionId = activeSessionId;
      const targetCwd = cwd;
      const sandboxed = Boolean(bootstrap?.sandboxed);
      if (mode === "bypass" && !sandboxed) {
        set({ permissionNotice: translate(locale, "sandboxOnlyBypass") });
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
          if (stillSameTarget) {
            set({
              permissionNotice: check.reason
                ? sanitizeUserFacingError(check.reason)
                : translate(locale, "sandboxOnlyBypass")
            });
          }
          return;
        }
        if (targetSessionId) {
          if (opts?.markExplicit !== false) explicitSessionPermissionModes.set(targetSessionId, check.mode);
          else explicitSessionPermissionModes.delete(targetSessionId);
        }
        set((state) => ({
          ...(stillSameTarget ? { permissionMode: check.mode, permissionNotice: null } : {}),
          sessions: state.sessions.map((s) =>
            targetSessionId && s.id === targetSessionId ? { ...s, permissionMode: check.mode } : s
          )
        }));
      } catch (err) {
        if (get().activeSessionId === targetSessionId && get().cwd === targetCwd) {
          set({ permissionNotice: sanitizeUserFacingError(err) });
        }
      }
    },

    cyclePermissionMode: async () => {
      const { permissionMode, bootstrap } = get();
      if (permissionMode === "zen") {
        await get().setPermissionMode("default");
        return;
      }
      const sandboxed = Boolean(bootstrap?.sandboxed);
      const available = PERMISSION_MODES.filter(
        (m) => (!m.requiresSandbox || sandboxed) && !m.unrestricted
      ).map((m) => m.id);
      const idx = available.indexOf(permissionMode);
      const next = available[(idx + 1) % available.length] ?? "default";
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
      }
    ): Promise<boolean> => {
      streamBuffer.flushPendingDeltas();
      const trimmed = text.trim();
      const commentsToSend = overrideComments ?? get().reviewComments;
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
        let sessionId = opts?.targetSessionId ?? get().activeSessionId;
        let sessionPath = opts?.targetSessionId
          ? (get().sessions.find((s) => s.id === opts.targetSessionId)?.path ?? null)
          : get().activeSessionPath;

        if (!sessionId) {
          try {
            const created = await get().createSession();
            if (!created) return false;
            sessionId = created.id;
            sessionPath = created.path;
          } catch (err) {
            set({ permissionNotice: sanitizeUserFacingError(err) });
            return false;
          }
        }
        const pendingAbort = inFlightAborts.get(sessionId);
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
            inFlightAborts.has(sessionId)
          ) {
            return false;
          }
        }
        if ((abortEpochBySession.get(sessionId) ?? 0) !== abortEpochBeforeWindow) {
          return false;
        }
        manuallyAbortedSessions.delete(sessionId);
        inFlightAborts.delete(sessionId);
        setSessionAbortingState(sessionId, false);

        const activeSessionRecord = get().sessions.find((s) => s.id === sessionId);
        const wasRunning = Boolean(
          activeSessionRecord?.isRunning || get().streamingSessionIds.includes(sessionId!)
        );
        const streamingBehavior = pendingAbort
          ? opts?.streamingBehavior === "followUp"
            ? "followUp"
            : undefined
          : opts?.streamingBehavior ?? (wasRunning ? "steer" : undefined);
        const cwd =
          activeSessionRecord?.cwd ||
          (opts?.targetSessionId && opts.targetSessionId !== get().activeSessionId
            ? get().cwd
            : get().activeSessionCwd || get().cwd);
        const permissionMode = opts?.targetSessionId
          ? activeSessionRecord?.permissionMode ?? get().permissionMode
          : get().permissionMode;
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
          desktopTtsPlayer.stop(true);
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
          return {
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions,
            reviewComments: overrideComments ? state.reviewComments : []
          };
        });
        watchdog.syncStreamingWatchdog();

        const rollbackWithNotice = (reasonText: string, prefix: "sys" | "err") => {
          const safeReason = sanitizeUserFacingError(reasonText);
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
              ...(cache.composerDraftsBySession
                ? { composerDraftsBySession: cache.composerDraftsBySession }
                : {}),
              ...(cache.composerAttachmentsBySession
                ? { composerAttachmentsBySession: cache.composerAttachmentsBySession }
                : {}),
              ...(cache.taskGraphsBySession ? { taskGraphsBySession: cache.taskGraphsBySession } : {}),
              streamingSessionIds: nextStreamingIds,
              sessions: nextSessions,
              permissionNotice: safeReason,
              ...(!overrideComments && commentsToSend.length > 0
                ? { reviewComments: mergeReviewComments(commentsToSend, state.reviewComments) }
                : {})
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
          const effectiveEnv = meta?.env ?? executionEnv;
          const effectiveSshHost =
            effectiveEnv === "ssh" ? meta?.sshHost || selectedSshHost || undefined : undefined;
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
            executionEnv: effectiveEnv,
            ...(effectiveSshHost ? { sshHost: effectiveSshHost } : {})
          });

          if (!result.accepted) {
            rollbackWithNotice(result.disposition || "Request was rejected by policy.", "sys");
            return false;
          }
          if (result.disposition === "deduplicated") {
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
                ...(cache.composerDraftsBySession
                  ? { composerDraftsBySession: cache.composerDraftsBySession }
                  : {}),
                ...(cache.composerAttachmentsBySession
                  ? { composerAttachmentsBySession: cache.composerAttachmentsBySession }
                  : {}),
                ...(cache.taskGraphsBySession
                  ? { taskGraphsBySession: cache.taskGraphsBySession }
                  : {}),
                streamingSessionIds: nextStreamingIds,
                sessions: nextSessions,
                ...(!overrideComments && commentsToSend.length > 0
                  ? { reviewComments: mergeReviewComments(commentsToSend, state.reviewComments) }
                  : {})
              };
            });
            watchdog.syncStreamingWatchdog();
            return false;
          }
          if (
            result.disposition === "aborted" ||
            (abortEpochBySession.get(sessionId!) ?? 0) !== abortEpochBeforeWindow
          ) {
            lastEventAtBySession.delete(sessionId!);
            desktopTtsPlayer.clearStreamBuffers(sessionId!);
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
                messageWindowBySession: cache.messageWindowBySession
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

    abortAgent: async (targetSessionId) => {
      streamBuffer.flushPendingDeltas();
      const sessionId = targetSessionId ?? get().activeSessionId;
      if (!sessionId) return;
      const existingAbort = inFlightAborts.get(sessionId);
      if (existingAbort) {
        await existingAbort;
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
            messageWindowBySession: cache.messageWindowBySession
          };
        });
        watchdog.syncStreamingWatchdog();
      };

      abortEpochBySession.set(sessionId, (abortEpochBySession.get(sessionId) ?? 0) + 1);
      awaitingBackendStartForSend.delete(sessionId);
      manuallyAbortedSessions.add(sessionId);
      setSessionAbortingState(sessionId, true);
      settleUiStopped();
      desktopTtsPlayer.clearStreamBuffers(sessionId);
      if (sessionId === get().activeSessionId) {
        desktopTtsPlayer.stop(true);
      }

      let task: Promise<void> | null = null;
      task = (async () => {
        try {
          await getDesktopClient().agentAbort({ sessionId });
        } catch (err) {
          set({ permissionNotice: sanitizeUserFacingError(err) });
        } finally {
          if (task && inFlightAborts.get(sessionId) === task) {
            inFlightAborts.delete(sessionId);
          }
          setSessionAbortingState(sessionId, false);
          settleUiStopped();
          backgroundSync.scheduleBackgroundRefresh(0);
        }
      })();
      inFlightAborts.set(sessionId, task);
      await task;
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
      try {
        await getDesktopClient().agentCompact({ sessionId });
        return true;
      } catch (err) {
        set({ permissionNotice: sanitizeUserFacingError(err) });
        return false;
      }
    }) as unknown as SessionSlice["compactSession"],

    setModel: async (provider, modelId) => {
      const targetSessionId = get().activeSessionId;
      const prevModel = get().activeModel;
      set({ activeModel: { provider, id: modelId } });
      if (targetSessionId) {
        try {
          await getDesktopClient().agentSetModel({ sessionId: targetSessionId, provider, modelId });
        } catch (err) {
          if (get().activeSessionId !== targetSessionId) return;
          const reason = sanitizeUserFacingError(err);
          const fallbackLabel = prevModel ? `${prevModel.provider}/${prevModel.id}` : "previous model";
          set({
            activeModel: prevModel,
            permissionNotice: `Failed to switch model to ${provider}/${modelId}: ${reason} (reverted to ${fallbackLabel})`
          });
        }
      }
    },

    setThinkingLevel: async (level) => {
      const targetSessionId = get().activeSessionId;
      const prevThinkingLevel = get().thinkingLevel;
      set({ thinkingLevel: level });
      if (targetSessionId) {
        try {
          await getDesktopClient().agentSetThinkingLevel({ sessionId: targetSessionId, level });
        } catch (err) {
          if (get().activeSessionId !== targetSessionId) return;
          const reason = sanitizeUserFacingError(err);
          set({
            thinkingLevel: prevThinkingLevel,
            permissionNotice: `Failed to set thinking level to ${level}: ${reason} (reverted to ${prevThinkingLevel})`
          });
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
          desktopTtsPlayer.clearStreamBuffers(event.sessionId);
          return;
        }
        streamBuffer.enqueueDeltaEvent(event);
        if (event.type === "text_delta" && event.sessionId === get().activeSessionId) {
          const tts = normalizeTtsSettings(get().settings.tts);
          if (tts.enabled && tts.autoRead) {
            desktopTtsPlayer.handleStreamDelta(event.sessionId, event.messageId, event.delta, tts);
          }
        }
        return;
      }

      // 遇新回合运行信号、错误或结束事件时清除等待首帧起跑标记；仍在途等待新一轮 agentSend 时屏蔽上一轮延迟抵达的 status(false)
      if (
        (event.type === "status" && event.isRunning) ||
        event.type === "message_start" ||
        event.type === "tool_start" ||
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
        event.type === "agent_end"
      ) {
        lastEventAtBySession.delete(sessionId);
      } else {
        lastEventAtBySession.set(sessionId, Date.now());
      }
      if (event.type === "approval_requested") {
        approvalSessionById.set(event.approval.id, sessionId);
      } else if (event.type === "approval_resolved") {
        approvalSessionById.delete(event.id);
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
          get().appendSwarmBoardMessage(event.swarmId, event.message);
        } else {
          set((state) =>
            reduceAgentEvent(state, event, { inFlightAborts, manuallyAbortedSessions })
          );
        }
        watchdog.syncStreamingWatchdog();
        return;
      }

      const stateBefore = get();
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
        (event.type === "agent_end" || (event.type === "status" && !event.isRunning))
      ) {
        if (sessionId === get().activeSessionId) {
          desktopTtsPlayer.flushStream(sessionId, normalizeTtsSettings(get().settings.tts));
        }
      } else if (event.type === "error" || isAbortedWindow) {
        desktopTtsPlayer.clearStreamBuffers(sessionId);
      }

      if (
        ((event.type === "status" && !event.isRunning && wasRunningBefore) || event.type === "agent_end") &&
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
      } else if (event.type === "status" || event.type === "agent_end" || event.type === "error") {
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
          const client = getDesktopClient();
          void fetchVisibleApprovals(client, get(), {
            primaryCwd: currentCwd,
            approvalSessionMap: approvalSessionById
          })
            .then((approvals) => {
              if (get().cwd === currentCwd && !inFlightAborts.has(sessionId)) {
                for (const item of approvals) {
                  if (item.sessionId) approvalSessionById.set(item.id, item.sessionId);
                }
                set({ approvals });
              }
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

      if (event.type === "tool_end" || event.type === "agent_end") {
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
            const autoPreviewRelPath = shouldAutoPreviewWrittenHtml({
              toolName: finishedTool.name,
              argsSummary: finishedTool.argsSummary,
              status: event.status,
              cwd: stateAfter.cwd,
              isActiveSession: sessionId === stateAfter.activeSessionId,
              topMode: stateAfter.topMode,
              sidebarView: stateAfter.sidebarView,
              previewState: stateAfter.previewState
            });
            if (autoPreviewRelPath) {
              void get().openPreviewTarget(autoPreviewRelPath).catch(() => undefined);
            }
          }
        }

        if (event.type === "agent_end") {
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
