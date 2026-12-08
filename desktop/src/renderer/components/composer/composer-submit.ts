import type { InlineReviewComment, MidTurnSendMode } from "@shared/protocol";
import type { ComposerAttachment } from "../../lib/composer-attachments";
import { extractPromptImages, formatAttachmentPromptPrefix, toChatMessageAttachments } from "../../lib/composer-attachments";
import { createTranslator, type Locale } from "../../lib/i18n";
import type { DesktopStoreState, SessionSlice } from "../../store/slices/types";
import { parseCompositeSlashCommands } from "./ComposerSlashMenu";

export interface ComposerSubmitDeps extends Partial<{ isZh: boolean }> {
  mode: "code" | "chat";
  locale?: Locale;
  isRunning?: boolean;
  midTurnSendMode?: MidTurnSendMode;
  forceSteer?: boolean;
  activeSessionId: string | null;
  targetSessionId?: string | null;
  activeMessagesCount: number;
  composerDraft: string;
  attachments: ComposerAttachment[];
  reviewCommentsCount: number;
  reviewComments?: InlineReviewComment[];
  setComposerDraft: (value: string) => void;
  setAttachments: SessionSlice["setComposerAttachments"];
  setAttachmentErrors: (errors: string[]) => void;
  setSubmitError: (error: string | null) => void;
  closeMenus: () => void;
  sendPrompt: SessionSlice["sendPrompt"];
  enqueuePrompt?: SessionSlice["enqueuePrompt"];
  compactSession: SessionSlice["compactSession"];
  setPermissionMode: SessionSlice["setPermissionMode"];
  openSwarmPane?: () => void;
  openSideChatWithQuote?: SessionSlice["openSideChatWithQuote"];
  askSideChat?: SessionSlice["askSideChat"];
  readPermissionNotice?: () => string | null;
  onSubmitted?: () => void;
  readComposerDraft?: () => string;
  readAttachments?: () => ComposerAttachment[];
}

const EMPTY_LIVE_ATTACHMENTS: ComposerAttachment[] = [];

/** 实时读取 Store 最新会话运行态与草稿/附件快照，避免冷启动异步阻塞并发排队 */
export function resolveComposerLiveSubmit(
  getLiveState: () => Pick<
    DesktopStoreState,
    | "activeSessionId"
    | "sessions"
    | "streamingSessionIds"
    | "settings"
    | "composerDraft"
    | "composerDraftsBySession"
    | "composerAttachments"
    | "composerAttachmentsBySession"
    | "messagesBySession"
    | "reviewComments"
  >,
  opts: {
    sessionIdProp?: string;
    fallbackSessionId: string | null;
    fallbackMidTurnSendMode: MidTurnSendMode;
    fallbackMessagesCount: number;
    forceSteer: boolean;
  }
) {
  const liveState = getLiveState();
  const liveSessionId = opts.sessionIdProp ?? liveState.activeSessionId ?? opts.fallbackSessionId;
  const liveSession = liveSessionId
    ? liveState.sessions.find((s) => s.id === liveSessionId) ?? null
    : null;
  const liveIsRunning = Boolean(
    liveSession?.isRunning ||
      (liveSessionId ? liveState.streamingSessionIds.includes(liveSessionId) : false)
  );
  const liveMidTurnMode = liveState.settings.code.midTurnSendMode ?? opts.fallbackMidTurnSendMode;
  const isQueueEligible = Boolean(
    liveIsRunning && liveMidTurnMode === "queue" && !opts.forceSteer && liveSessionId
  );
  const liveIsExternal = Boolean(opts.sessionIdProp && opts.sessionIdProp !== liveState.activeSessionId);
  const liveTargetArg = liveIsExternal ? liveSessionId ?? undefined : undefined;
  const readLiveDraft = () => {
    const st = getLiveState();
    return liveIsExternal && liveSessionId
      ? st.composerDraftsBySession?.[liveSessionId] ?? ""
      : st.composerDraft;
  };
  const readLiveAtts = () => {
    const st = getLiveState();
    return liveIsExternal && liveSessionId
      ? st.composerAttachmentsBySession?.[liveSessionId] ?? EMPTY_LIVE_ATTACHMENTS
      : st.composerAttachments;
  };
  const liveMessagesCount =
    (liveSessionId ? liveState.messagesBySession[liveSessionId]?.length : undefined) ??
    opts.fallbackMessagesCount;
  return {
    liveState,
    liveSessionId,
    liveIsRunning,
    liveMidTurnMode,
    isQueueEligible,
    liveTargetArg,
    liveMessagesCount,
    readLiveDraft,
    readLiveAtts
  };
}

const inFlightComposerSubmitLocks = new Set<string>();

/** 执行 Composer 提交：组合前导命令胶囊与正文，参数校验后立即乐观清空并在失败/拒绝时精确回滚 */
export async function executeComposerSubmit(deps: ComposerSubmitDeps): Promise<boolean> {
  const prevDraft = deps.composerDraft;
  const prevAttachments = [...deps.attachments];
  const text = prevDraft.trim();
  const activeCommentsCount = deps.mode === "chat" ? 0 : deps.reviewCommentsCount;
  if (!text && activeCommentsCount === 0 && prevAttachments.length === 0) return false;

  const resolvedLocale: Locale = deps.locale ?? (deps.isZh === false ? "en" : "zh");
  const t = createTranslator(resolvedLocale);
  const commandAttachments = prevAttachments.filter((a) => a.kind === "command");
  const mentionAttachments = prevAttachments.filter((a) => a.kind === "mention");
  const nonInlineAttachments = prevAttachments.filter(
    (a) => a.kind !== "command" && a.kind !== "mention"
  );
  const hasInlineTokens = commandAttachments.length > 0 || mentionAttachments.length > 0;
  const commandPrefixTokens = commandAttachments.map((c) => `/${c.name}`);
  const mentionPrefixTokens = mentionAttachments.map((m) => `@${m.path}`);
  const combinedText = [...commandPrefixTokens, ...mentionPrefixTokens, text]
    .filter(Boolean)
    .join(" ")
    .trim();
  const parsed = parseCompositeSlashCommands(combinedText, resolvedLocale);

  const isPureQueueSubmit = Boolean(
    deps.isRunning &&
      deps.midTurnSendMode === "queue" &&
      !deps.forceSteer &&
      deps.enqueuePrompt &&
      deps.activeSessionId &&
      !(parsed.isCompactOnly && nonInlineAttachments.length === 0 && activeCommentsCount === 0) &&
      !(parsed.isBtw && nonInlineAttachments.length === 0 && activeCommentsCount === 0) &&
      !parsed.switchToPlan &&
      !(parsed.openSwarm && parsed.openSwarmOnly && nonInlineAttachments.length === 0 && activeCommentsCount === 0)
  );

  const lockKey = deps.activeSessionId || "__new_session__";
  // 仅异步发送与控制命令需要互斥锁；运行态 queue 模式同步入队不得被冷启动 sendPrompt 阻塞
  let acquiredSubmitLock = false;
  if (!isPureQueueSubmit) {
    if (inFlightComposerSubmitLocks.has(lockKey)) return false;
    inFlightComposerSubmitLocks.add(lockKey);
    acquiredSubmitLock = true;
  }

  try {
    deps.setSubmitError(null);
    const clearOptimistically = (clearAttachments = false): void => {
      deps.setComposerDraft("");
      if (clearAttachments) {
        deps.setAttachments([]);
        deps.setAttachmentErrors([]);
      }
      deps.closeMenus();
    };
    const failAndRestore = (msg: string, restoreAttachments = false): false => {
      const currentDraft = deps.readComposerDraft?.();
      const restoredDraft =
        currentDraft && currentDraft.trim().length > 0 && currentDraft !== prevDraft
          ? `${prevDraft}\n${currentDraft}`
          : prevDraft;
      deps.setComposerDraft(restoredDraft);
      if (restoreAttachments) {
        const currentAttachments = deps.readAttachments?.();
        if (currentAttachments && currentAttachments.length > 0) {
          const existingIds = new Set(prevAttachments.map((a) => a.id));
          deps.setAttachments([
            ...prevAttachments,
            ...currentAttachments.filter((a) => !existingIds.has(a.id))
          ]);
        } else {
          deps.setAttachments(prevAttachments);
        }
      }
      deps.setSubmitError(msg);
      return false;
    };
    const finishSuccess = (clearAttachments = false, alreadyCleared = false): true => {
      if (!alreadyCleared) clearOptimistically(clearAttachments);
      deps.onSubmitted?.();
      return true;
    };
    const toErrorMessage = (err: unknown, fallback: string): string =>
      err instanceof Error && err.message ? err.message : fallback;

    if (parsed.isCompactOnly && nonInlineAttachments.length === 0 && activeCommentsCount === 0) {
      if (!deps.activeSessionId) return failAndRestore(t("ccs.composer.compactNoSession"), hasInlineTokens);
      if (deps.activeMessagesCount === 0) return failAndRestore(t("ccs.composer.compactEmptySession"), hasInlineTokens);
      const fallbackMsg = t("ccs.composer.compactFailed");
      clearOptimistically(hasInlineTokens);
      try {
        const result = await deps.compactSession(deps.targetSessionId ?? undefined);
        return result === false
          ? failAndRestore(deps.readPermissionNotice?.() || fallbackMsg, hasInlineTokens)
          : finishSuccess(hasInlineTokens, true);
      } catch (err) {
        return failAndRestore(toErrorMessage(err, fallbackMsg), hasInlineTokens);
      }
    }

    if (parsed.isBtw && nonInlineAttachments.length === 0 && activeCommentsCount === 0) {
      clearOptimistically(hasInlineTokens);
      deps.openSideChatWithQuote?.(null);
      if (parsed.btwQuestion && deps.askSideChat) {
        await deps.askSideChat(parsed.btwQuestion);
      }
      return finishSuccess(hasInlineTokens, true);
    }

    if (parsed.switchToPlan) {
      const onlyPlanSwitch =
        parsed.switchPlanOnly && nonInlineAttachments.length === 0 && activeCommentsCount === 0;
      if (onlyPlanSwitch) {
        clearOptimistically(hasInlineTokens);
      }
      try {
        await deps.setPermissionMode("plan");
        const notice = deps.readPermissionNotice?.();
        if (notice) return failAndRestore(notice, hasInlineTokens);
        if (onlyPlanSwitch) {
          return finishSuccess(hasInlineTokens, true);
        }
      } catch (err) {
        return failAndRestore(toErrorMessage(err, String(err)), hasInlineTokens);
      }
    }

    if (parsed.openSwarm) {
      deps.openSwarmPane?.();
      if (parsed.openSwarmOnly && nonInlineAttachments.length === 0 && activeCommentsCount === 0) {
        return finishSuccess(hasInlineTokens);
      }
    }

    const finalText = parsed.displayText || text;
    const commandPromptPrefix = parsed.promptPrefix;
    const promptImages = extractPromptImages(nonInlineAttachments);
    const displayAttachments = toChatMessageAttachments(nonInlineAttachments);
    const basePromptPrefix = formatAttachmentPromptPrefix(nonInlineAttachments);
    const promptPrefix = [commandPromptPrefix, basePromptPrefix].filter(Boolean).join("\n\n");
    const sendFallback = t("ccs.composer.sendFailed");

    if (
      deps.isRunning &&
      deps.midTurnSendMode === "queue" &&
      !deps.forceSteer &&
      deps.enqueuePrompt &&
      deps.activeSessionId
    ) {
      const queued = deps.enqueuePrompt({
        sessionId: deps.activeSessionId,
        text: finalText,
        reviewComments: deps.mode === "chat" || !deps.reviewComments?.length ? undefined : deps.reviewComments,
        images: promptImages.length > 0 ? promptImages : undefined,
        displayAttachments: displayAttachments.length > 0 ? displayAttachments : undefined,
        promptPrefix: promptPrefix || undefined
      });
      return queued ? finishSuccess(true) : failAndRestore(sendFallback, true);
    }

    // 乐观立即清空输入框与附件后再发起异步 RPC，避免冷启动卡顿期文本滞留诱发重复发送
    clearOptimistically(true);
    try {
      const result = await deps.sendPrompt(finalText, deps.mode === "chat" ? [] : undefined, {
        images: promptImages.length > 0 ? promptImages : undefined,
        displayAttachments: displayAttachments.length > 0 ? displayAttachments : undefined,
        promptPrefix: promptPrefix || undefined,
        streamingBehavior: deps.isRunning ? "steer" : undefined,
        ...(deps.targetSessionId ? { targetSessionId: deps.targetSessionId } : {})
      });
      return result === false
        ? failAndRestore(deps.readPermissionNotice?.() || sendFallback, true)
        : finishSuccess(true, true);
    } catch (err) {
      return failAndRestore(toErrorMessage(err, sendFallback), true);
    }
  } finally {
    if (acquiredSubmitLock) {
      inFlightComposerSubmitLocks.delete(lockKey);
    }
  }
}
