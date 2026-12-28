/**
 * 会话历史分支与消息回滚（Fork / Rewind）Actions 与非阻断降级日志辅助模块。
 * 单向向 `session-crud-actions.ts` 暴露 `createSessionHistoryActions` 与 `warnSessionFallback`。
 */

import type {
  ChatMessage,
  SessionDetailPayload,
  SessionMetaOverride,
  TopNavMode
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { getSessionLastSendError } from "../../../lib/composer-ui-state";
import { createTranslator } from "../../../lib/i18n";
import { resolveSessionMode } from "../../../lib/session-order";
import { parseCompositeSlashCommands } from "../../../lib/slash-commands";
import { resolveSwarmCwd } from "../../../lib/swarm-sessions";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { commitSessionCacheUpdate, pickPrunedExtraCaches } from "../session-cache-helpers";
import {
  buildRewindEffectivePrefix,
  extractReplayPayloadFromMessage,
  findPrevPersistedMessage,
  hasNonCommandMessageExtras,
  resolvePersistedMessageIndex,
  restoreDraftAfterFailedRewind
} from "../session-helpers";
import type { DesktopSliceCreator, DesktopStoreState, SessionSlice } from "../types";
import type { SessionStreamBuffer } from "./session-stream-buffer";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

/** 对会话读写非阻断降级路径输出统一脱敏告警，不影响既有乐观缓存 */
export function warnSessionFallback(op: string, err: unknown): void {
  const summary = sanitizeUserFacingError(err, "Unknown error").slice(0, 200);
  console.warn(`[Equaxis Session] ${op} fallback: ${summary}`);
}

export type SessionHistoryActions = Pick<
  SessionSlice,
  "forkSessionAtMessage" | "rewindAndResendMessage"
>;

/** 构造会话 Fork 与 Rewind Actions */
export function createSessionHistoryActions(deps: {
  set: SliceSet;
  get: SliceGet;
  streamBuffer: SessionStreamBuffer;
  applyCreatedSessionState: (
    detail: SessionDetailPayload,
    extra?: (state: DesktopStoreState) => Partial<DesktopStoreState>,
    sessionMode?: TopNavMode
  ) => void;
  patchSessionMetaOptimistic: (
    sessionId: string,
    optimisticPatch: Partial<SessionMetaOverride>,
    persistPatch: SessionMetaOverride,
    extraState?: (state: DesktopStoreState) => Partial<DesktopStoreState>
  ) => Promise<void>;
}): SessionHistoryActions {
  const { set, get, streamBuffer, applyCreatedSessionState, patchSessionMetaOptimistic } = deps;
  const inFlightRewinds = new Set<string>();
  const inFlightForks = new Set<string>();

  return {
    forkSessionAtMessage: async (sessionId, targetMessageId) => {
      const forkKey = `${sessionId}\0${targetMessageId}`;
      if (inFlightForks.has(forkKey)) return null;
      inFlightForks.add(forkKey);
      try {
        streamBuffer.flushPendingDeltas();
        const api = getDesktopClient();
        const state = get();
        const sourceMode = resolveSessionMode(sessionId, state.sessionMeta);
        const session = state.sessions.find((s) => s.id === sessionId);
        const sessionMessages = state.messagesBySession[sessionId] ?? [];
        const localIdx = sessionMessages.findIndex(
          (m) => m.id === targetMessageId || m.entryId === targetMessageId
        );
        let localTarget = localIdx >= 0 ? sessionMessages[localIdx] : undefined;

        let resolvedEntryId = localTarget?.entryId;
        if (!resolvedEntryId && session?.path && typeof api.sessionsRead === "function") {
          try {
            const refreshed = await api.sessionsRead({
              sessionPath: session.path,
              permissionMode: session.permissionMode
            });
            const hasMoreAfter = Boolean(get().messageWindowBySession?.[sessionId]?.hasMoreAfter);
            const matchedIdx = resolvePersistedMessageIndex(
              refreshed.messages,
              sessionMessages,
              localIdx,
              targetMessageId,
              hasMoreAfter
            );
            const matched = matchedIdx >= 0 ? refreshed.messages[matchedIdx] : undefined;
            if (matched) {
              resolvedEntryId = matched.entryId;
              localTarget = matched;
            }
          } catch (err) {
            // 分叉前刷新 entryId 失败时继续使用已知 ID 或时间戳，并输出脱敏诊断告警
            warnSessionFallback("forkSessionAtMessage.sessionsRead", err);
          }
        }

        const forkRes = await api.sessionFork({
          sessionId,
          ...(session?.path ? { sessionPath: session.path } : {}),
          ...(session?.cwd ? { cwd: session.cwd } : {}),
          ...(resolvedEntryId
            ? { upToMessageId: resolvedEntryId }
            : localTarget?.timestamp
              ? { upToTimestampMs: localTarget.timestamp }
              : { upToMessageId: targetMessageId })
        });
        if (!forkRes?.detail) return null;
        applyCreatedSessionState(forkRes.detail, undefined, sourceMode);
        void patchSessionMetaOptimistic(
          forkRes.detail.session.id,
          { mode: sourceMode },
          { mode: sourceMode }
        );
        void get().refreshProjects();
        return forkRes.session;
      } finally {
        inFlightForks.delete(forkKey);
      }
    },

    rewindAndResendMessage: async (sessionId, messageId, nextText) => {
      if (inFlightRewinds.has(sessionId)) return false;
      inFlightRewinds.add(sessionId);
      try {
        const trimmedNext = nextText.trim();
        streamBuffer.flushPendingDeltas();
        const api = getDesktopClient();
        const initialState = get();
        const parsed = parseCompositeSlashCommands(trimmedNext, initialState.locale);
        const session = initialState.sessions.find((s) => s.id === sessionId);
        let msgs: ChatMessage[] = initialState.messagesBySession[sessionId] ?? [];
        const localIdx = msgs.findIndex((m) => m.id === messageId || m.entryId === messageId);
        const localTarget = localIdx >= 0 ? msgs[localIdx] : undefined;
        const hasLocalAttachments = hasNonCommandMessageExtras(localTarget);
        if (!trimmedNext && localTarget && !hasLocalAttachments) return false;
        if (!trimmedNext && !localTarget && (!session?.path || typeof api.sessionsRead !== "function")) {
          return false;
        }
        let hasUnloadedBefore = Boolean(initialState.messageWindowBySession?.[sessionId]?.hasMoreBefore);
        const localPrevPersisted =
          localIdx >= 0 ? findPrevPersistedMessage(msgs, localIdx) : undefined;
        const notifyEmptyCompact = () => {
          if (get().activeSessionId === sessionId) {
            set({ permissionNotice: createTranslator(get().locale)("ccs.composer.compactEmptySession") });
          }
        };
        if (localTarget && parsed.isCompactOnly && !hasLocalAttachments && !hasUnloadedBefore && !localPrevPersisted) {
          notifyEmptyCompact();
          return false;
        }

        // 若目标会话当前仍在运行或流式输出，先干净中止再执行 JSONL 回滚，避免残留流式事件污染重放
        const isBusy = Boolean(
          initialState.sessions.find((s) => s.id === sessionId)?.isRunning ||
            initialState.streamingSessionIds.includes(sessionId)
        );
        if (isBusy && typeof get().abortAgent === "function") {
          await get().abortAgent(sessionId);
        }

        let targetIdx = localIdx;
        // 当前回合刚发送完或窗口未全量加载的消息先重读会话并用位置/倒序规则对齐真实节点 ID
        const needFullRead =
          !localTarget ||
          !localTarget.entryId ||
          (parsed.isCompactOnly && !hasLocalAttachments && hasUnloadedBefore && !localPrevPersisted);
        if (needFullRead && session?.path && typeof api.sessionsRead === "function") {
          try {
            const refreshed = await api.sessionsRead({
              sessionPath: session.path,
              permissionMode: session.permissionMode
            });
            if (refreshed.messages.length > 0) {
              const hasMoreAfter = Boolean(get().messageWindowBySession?.[sessionId]?.hasMoreAfter);
              targetIdx = resolvePersistedMessageIndex(refreshed.messages, msgs, localIdx, messageId, hasMoreAfter);
              msgs = refreshed.messages;
              hasUnloadedBefore = false;
            }
          } catch (err) {
            // 回滚重读失败时退回内存列表按时间戳定位，并输出脱敏诊断告警
            warnSessionFallback("rewindAndResendMessage.sessionsRead", err);
          }
        }

        const targetMsg = targetIdx >= 0 ? msgs[targetIdx] : localTarget;
        if (!targetMsg) return false;
        const replayPayload = extractReplayPayloadFromMessage(targetMsg, localTarget);
        const hasReplayExtras = hasNonCommandMessageExtras(replayPayload);
        if (!trimmedNext && !hasReplayExtras) return false;
        const prevPersisted = findPrevPersistedMessage(msgs, Math.max(0, targetIdx));
        if (parsed.isCompactOnly && !hasReplayExtras && !prevPersisted && !hasUnloadedBefore) {
          notifyEmptyCompact();
          return false;
        }

        let rewound = false;
        const restoreFailedRewind = () => {
          if (rewound) {
            restoreDraftAfterFailedRewind(get, sessionId, messageId, trimmedNext, replayPayload, set);
          }
        };
        try {
          const rewindRes = await api.sessionRewind({
            sessionId,
            ...(session?.path ? { sessionPath: session.path } : {}),
            ...(session?.cwd ? { cwd: session.cwd } : {}),
            ...(prevPersisted?.entryId
              ? { targetMessageId: prevPersisted.entryId }
              : { beforeTimestampMs: Math.max(0, targetMsg.timestamp - 1) })
          });
          if (rewindRes?.detail) {
            rewound = true;
            set((s) => {
              const nextSessions = s.sessions.map((item) =>
                item.id === sessionId
                  ? { ...item, messageCount: rewindRes.detail.session.messageCount, updatedAt: rewindRes.detail.session.updatedAt }
                  : item
              );
              const cache = commitSessionCacheUpdate({
                state: s, sessionId, messages: rewindRes.detail.messages,
                preserveNonEmptyMemory: false, windowMode: "replace", touch: true, prune: true, sessions: nextSessions
              });
              return {
                sessions: nextSessions,
                messagesBySession: cache.messagesBySession,
                sessionAccessOrder: cache.sessionAccessOrder,
                messageWindowBySession: cache.messageWindowBySession,
                ...pickPrunedExtraCaches(cache)
              };
            });
          }

          if (parsed.isCompactOnly && !hasReplayExtras) {
            const keptCount = rewindRes?.detail?.messages?.length ?? msgs.slice(0, Math.max(0, targetIdx)).length;
            if (keptCount === 0) {
              notifyEmptyCompact();
              restoreFailedRewind();
              return false;
            }
            const compactOk = (await get().compactSession(sessionId)) !== false;
            if (!compactOk) restoreFailedRewind();
            return compactOk;
          }
          if (parsed.switchToPlan) {
            await get().setPermissionMode("plan");
            const planNotice = getSessionLastSendError(sessionId) ?? (get().activeSessionId === sessionId ? get().permissionNotice : null);
            if (planNotice) {
              restoreFailedRewind();
              return false;
            }
            if (parsed.switchPlanOnly && !hasReplayExtras) return true;
          }
          if (parsed.openSwarm) {
            get().setTopMode("code");
            get().openPane("swarm");
            void get().loadSwarmsList?.(resolveSwarmCwd(get()));
            if (parsed.openSwarmOnly && !hasReplayExtras) return true;
          }

          const effectivePromptPrefix = buildRewindEffectivePrefix(parsed.promptPrefix, replayPayload.promptPrefix);
          const finalText = parsed.displayText || trimmedNext;
          let sendDisposition: string | undefined;
          const sentOk = (await get().sendPrompt(finalText, replayPayload.reviewComments ?? [], {
            targetSessionId: sessionId,
            ...(replayPayload.images ? { images: replayPayload.images } : {}),
            ...(replayPayload.attachments ? { displayAttachments: replayPayload.attachments } : {}),
            ...(effectivePromptPrefix ? { promptPrefix: effectivePromptPrefix } : {}),
            onDisposition: (disposition) => {
              sendDisposition = disposition;
            }
          })) !== false;
          if (!sentOk && sendDisposition !== "aborted_started") restoreFailedRewind();
          return sentOk;
        } catch (err) {
          if (get().activeSessionId === sessionId) set({ permissionNotice: sanitizeUserFacingError(err) });
          restoreFailedRewind();
          return false;
        }
      } finally {
        inFlightRewinds.delete(sessionId);
      }
    }
  };
}
