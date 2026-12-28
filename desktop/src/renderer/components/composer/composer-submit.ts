import {
  isExplicitTextOnlyModel,
  type InlineReviewComment,
  type MidTurnSendMode,
  type ModelDescriptor,
  type PermissionMode
} from "@shared/protocol";
import type { ComposerAttachment } from "../../lib/composer-attachments";
import { extractPromptImages, formatAttachmentPromptPrefix, toChatMessageAttachments } from "../../lib/composer-attachments";
import {
  clearComposerUiState,
  getSessionLastSendError,
  isComposerSubmitting,
  isComposerTargetAlive,
  isComposerTargetStillActive,
  NEW_COMPOSER_SESSION_KEY,
  setComposerAttachmentErrors,
  setComposerSubmitError,
  setComposerSubmitting,
  setSessionLastSendError,
  toComposerUiKey
} from "../../lib/composer-ui-state";
import { createTranslator, type Locale } from "../../lib/i18n";
import type { DesktopStoreState, SessionSlice } from "../../store/slices/types";
import { createSidebarWorkspaceFilter } from "../../lib/sidebar-projects";
import { resolveSwarmCwd } from "../../lib/swarm-sessions";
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
  activeModel?: Pick<ModelDescriptor, "provider" | "id" | "input"> | null;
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
  sideChatLoading?: boolean;
  readPermissionNotice?: () => string | null;
  onSessionResolved?: (sessionId: string) => void;
  isTargetAlive?: () => boolean;
  onSubmitted?: () => void;
  readComposerDraft?: () => string;
  readAttachments?: () => ComposerAttachment[];
}

const EMPTY_LIVE_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_LIVE_REVIEW_COMMENTS: InlineReviewComment[] = [];

/** 按精确归属会话动态读取行内代码评审批注（避免分屏或并发切换跨会话读取） */
export function readSessionReviewComments(
  state: Pick<DesktopStoreState, "activeSessionId" | "reviewComments" | "reviewCommentsBySession">,
  targetSessionId: string | null
): InlineReviewComment[] {
  if (!targetSessionId) {
    return state.activeSessionId === null ? state.reviewComments : EMPTY_LIVE_REVIEW_COMMENTS;
  }
  return state.activeSessionId === targetSessionId
    ? state.reviewComments
    : state.reviewCommentsBySession?.[targetSessionId] ?? EMPTY_LIVE_REVIEW_COMMENTS;
}

/** 按精确归属会话动态读取草稿（不因当前激活会话切换而错读他处） */
export function readSessionDraft(
  state: Pick<DesktopStoreState, "activeSessionId" | "composerDraft" | "composerDraftsBySession">,
  targetSessionId: string | null
): string {
  if (!targetSessionId) {
    return state.activeSessionId === null ? state.composerDraft : "";
  }
  return state.activeSessionId === targetSessionId
    ? state.composerDraft
    : state.composerDraftsBySession?.[targetSessionId] ?? "";
}

/** 按精确归属会话动态读取附件列表（不因当前激活会话切换而错读他处） */
export function readSessionAttachments(
  state: Pick<
    DesktopStoreState,
    "activeSessionId" | "composerAttachments" | "composerAttachmentsBySession"
  >,
  targetSessionId: string | null
): ComposerAttachment[] {
  if (!targetSessionId) {
    return state.activeSessionId === null ? state.composerAttachments : EMPTY_LIVE_ATTACHMENTS;
  }
  return state.activeSessionId === targetSessionId
    ? state.composerAttachments
    : state.composerAttachmentsBySession?.[targetSessionId] ?? EMPTY_LIVE_ATTACHMENTS;
}

/** 去重追加附件条目 */
export function mergeUniqueAttachments(
  prev: readonly ComposerAttachment[],
  added: readonly ComposerAttachment[]
): ComposerAttachment[] {
  const ids = new Set(prev.map((a) => a.id));
  return [...prev, ...added.filter((a) => !ids.has(a.id))];
}

/** 构造绑定初始目标会话的异步提交回调，确保切换、卸载或删除会话后不会污染新会话 */
export function createBoundComposerSubmitCallbacks(params: {
  initialSessionId: string | null;
  getLiveState: () => DesktopStoreState;
  getCurrentPropSessionId: () => string | undefined;
  isMounted?: () => boolean;
  closeMenus: () => void;
  onSubmitted?: () => void;
}) {
  let originId: string | null = params.initialSessionId;
  const isAlive = () => isComposerTargetAlive(params.getLiveState(), originId);
  const isStillActive = () =>
    isComposerTargetStillActive(
      params.getLiveState(),
      originId,
      params.getCurrentPropSessionId(),
      params.isMounted ? params.isMounted() : true
    );
  return {
    isTargetAlive: isAlive,
    onSessionResolved: (resolvedId: string) => {
      if (!resolvedId) return;
      if (originId === null && resolvedId !== originId) {
        const prevError = getSessionLastSendError(NEW_COMPOSER_SESSION_KEY);
        const wasSubmitting = isComposerSubmitting(NEW_COMPOSER_SESSION_KEY);
        clearComposerUiState(NEW_COMPOSER_SESSION_KEY);
        if (prevError) setSessionLastSendError(resolvedId, prevError);
        if (wasSubmitting) setComposerSubmitting(resolvedId, true);
      }
      originId = resolvedId;
    },
    clearSubmitState: () => {
      setComposerSubmitting(params.initialSessionId, false);
      if (originId !== params.initialSessionId) {
        setComposerSubmitting(originId, false);
      }
    },
    readComposerDraft: () => readSessionDraft(params.getLiveState(), originId),
    readAttachments: () => readSessionAttachments(params.getLiveState(), originId),
    setComposerDraft: (val: string) => {
      const st = params.getLiveState();
      if (!isComposerTargetAlive(st, originId)) return;
      st.setComposerDraft(val, originId ?? undefined);
    },
    setAttachments: (
      upd: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[])
    ) => {
      const st = params.getLiveState();
      if (!isComposerTargetAlive(st, originId)) return;
      st.setComposerAttachments(upd, originId ?? undefined);
    },
    setAttachmentErrors: (errors: string[]) => {
      if (!isAlive()) return;
      setComposerAttachmentErrors(originId, errors);
    },
    setSubmitError: (error: string | null) => {
      if (!isAlive()) return;
      setComposerSubmitError(originId, error);
    },
    closeMenus: () => {
      if (isStillActive()) params.closeMenus();
    },
    onSubmitted: () => {
      if (isStillActive()) params.onSubmitted?.();
    },
    setPermissionMode: (mode: PermissionMode) => params.getLiveState().setPermissionMode(mode),
    readPermissionNotice: () => {
      const st = params.getLiveState();
      return (
        getSessionLastSendError(originId) ??
        (st.activeSessionId === originId ? st.permissionNotice : null)
      );
    },
    isStillActive
  };
}

/** 将异步读取或选择的附件结果安全写回原所属会话，禁止跨会话写入或抢焦点 */
export function applyComposerAttachmentResult(params: {
  res: { added: ComposerAttachment[]; errors: string[] };
  originId: string | null;
  getLiveState: () => DesktopStoreState;
  getCurrentPropSessionId: () => string | undefined;
  isMounted?: () => boolean;
  focusTextarea: () => void;
}) {
  const st = params.getLiveState();
  if (!isComposerTargetAlive(st, params.originId)) return;
  if (params.res.added.length > 0) {
    st.setComposerAttachments(
      (prev) => mergeUniqueAttachments(prev, params.res.added),
      params.originId ?? undefined
    );
  }
  setComposerAttachmentErrors(params.originId, params.res.errors.length > 0 ? params.res.errors : []);
  const checkStillActive = () =>
    isComposerTargetStillActive(
      params.getLiveState(),
      params.originId,
      params.getCurrentPropSessionId(),
      params.isMounted ? params.isMounted() : true
    );
  if (checkStillActive()) {
    const schedule =
      typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame.bind(window)
        : (cb: () => void) => setTimeout(cb, 0);
    schedule(() => {
      if (checkStillActive()) {
        params.focusTextarea();
      }
    });
  }
}

/** 从 ComposerBox 触发的完整提交入口：先锁定原会话与实时草稿再运行异步提交 */
export async function submitComposerFromBox(params: {
  mode: "code" | "chat";
  locale: Locale;
  sessionIdProp?: string;
  fallbackSessionId: string | null;
  fallbackMidTurnSendMode: MidTurnSendMode;
  fallbackMessagesCount: number;
  forceSteer: boolean;
  getLiveState: () => DesktopStoreState;
  getCurrentPropSessionId: () => string | undefined;
  isMounted?: () => boolean;
  closeMenus: () => void;
  onSubmitted?: () => void;
}): Promise<void> {
  const snap = resolveComposerLiveSubmit(params.getLiveState, {
    sessionIdProp: params.sessionIdProp,
    fallbackSessionId: params.fallbackSessionId,
    fallbackMidTurnSendMode: params.fallbackMidTurnSendMode,
    fallbackMessagesCount: params.fallbackMessagesCount,
    forceSteer: params.forceSteer
  });
  const submitUiKey = toComposerUiKey(snap.liveSessionId);
  if (isComposerSubmitting(submitUiKey) && !snap.isQueueEligible) return;
  if (params.mode === "code" && !snap.liveSessionId) {
    const state = params.getLiveState();
    if (!createSidebarWorkspaceFilter(state.registeredProjects, state.worktrees)(state.cwd)) {
      state.setProjectModalOpen(true);
      return;
    }
  }
  const bound = createBoundComposerSubmitCallbacks({
    initialSessionId: snap.liveSessionId,
    getLiveState: params.getLiveState,
    getCurrentPropSessionId: params.getCurrentPropSessionId,
    isMounted: params.isMounted,
    closeMenus: params.closeMenus,
    onSubmitted: params.onSubmitted
  });
  const liveComments = readSessionReviewComments(snap.liveState, snap.liveSessionId);
  const liveState = params.getLiveState();
  if (!snap.isQueueEligible) setComposerSubmitting(submitUiKey, true);
  try {
    await executeComposerSubmit({
      mode: params.mode,
      locale: params.locale,
      isRunning: snap.liveIsRunning,
      midTurnSendMode: snap.liveMidTurnMode,
      forceSteer: params.forceSteer,
      activeSessionId: snap.liveSessionId,
      targetSessionId: snap.liveTargetArg,
      activeMessagesCount: snap.liveMessagesCount,
      composerDraft: snap.readLiveDraft(),
      attachments: snap.readLiveAtts(),
      activeModel: snap.liveActiveModelDescriptor,
      reviewCommentsCount: liveComments.length,
      reviewComments: liveComments,
      ...bound,
      sendPrompt: liveState.sendPrompt,
      enqueuePrompt: liveState.enqueuePrompt,
      compactSession: liveState.compactSession,
      openSideChatWithQuote: liveState.openSideChatWithQuote,
      askSideChat: liveState.askSideChat,
      sideChatLoading: liveState.sideChatLoading,
      openSwarmPane: () => {
        if (!bound.isStillActive()) return;
        const st = params.getLiveState();
        st.setTopMode("code");
        st.openPane("swarm");
        void st.loadSwarmsList(resolveSwarmCwd(st));
      }
    });
  } finally {
    if (!snap.isQueueEligible) bound.clearSubmitState();
  }
}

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
    | "reviewCommentsBySession"
    | "models"
    | "activeModel"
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
  const liveTargetArg = liveSessionId ?? undefined;
  const readLiveDraft = () => readSessionDraft(getLiveState(), liveSessionId);
  const readLiveAtts = () => readSessionAttachments(getLiveState(), liveSessionId);
  const liveMessagesCount =
    (liveSessionId ? liveState.messagesBySession[liveSessionId]?.length : undefined) ??
    opts.fallbackMessagesCount;
  const liveActiveModelDescriptor = liveState.activeModel
    ? liveState.models.find(
        (m) => m.provider === liveState.activeModel!.provider && m.id === liveState.activeModel!.id
      ) ?? liveState.activeModel
    : null;
  return {
    liveState,
    liveSessionId,
    liveIsRunning,
    liveMidTurnMode,
    isQueueEligible,
    liveTargetArg,
    liveMessagesCount,
    liveActiveModelDescriptor,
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
    setSessionLastSendError(deps.targetSessionId ?? deps.activeSessionId, null);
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
      if (parsed.btwQuestion && deps.sideChatLoading) {
        deps.openSideChatWithQuote?.(null);
        return failAndRestore(t("ccs.composer.btwBusy"), hasInlineTokens);
      }
      clearOptimistically(hasInlineTokens);
      deps.openSideChatWithQuote?.(null);
      if (parsed.btwQuestion && deps.askSideChat) {
        try {
          const accepted = await deps.askSideChat(parsed.btwQuestion);
          if (accepted === false) {
            return failAndRestore(t("ccs.composer.btwBusy"), hasInlineTokens);
          }
        } catch (err) {
          return failAndRestore(toErrorMessage(err, t("ccs.composer.sendFailed")), hasInlineTokens);
        }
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
      if (deps.isTargetAlive && !deps.isTargetAlive()) {
        return false;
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

    // 显式纯文本模型在入队或乐观清空前直接阻断图片发送，保留草稿与图片附件并给出明确告警
    if (promptImages.length > 0 && isExplicitTextOnlyModel(deps.activeModel?.input)) {
      const modelLabel =
        deps.activeModel?.provider && deps.activeModel?.id
          ? `${deps.activeModel.provider}/${deps.activeModel.id}`
          : deps.activeModel?.id || deps.activeModel?.provider || t("ccs.composer.defaultModel");
      deps.setSubmitError(t("ccs.composer.imageUnsupportedModel", { model: modelLabel }));
      return false;
    }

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
    let sendDisposition: string | undefined;
    try {
      const result = await deps.sendPrompt(finalText, deps.mode === "chat" ? [] : undefined, {
        images: promptImages.length > 0 ? promptImages : undefined,
        displayAttachments: displayAttachments.length > 0 ? displayAttachments : undefined,
        promptPrefix: promptPrefix || undefined,
        streamingBehavior: deps.isRunning ? "steer" : undefined,
        ...(deps.targetSessionId ? { targetSessionId: deps.targetSessionId } : {}),
        ...(deps.onSessionResolved ? { onSessionResolved: deps.onSessionResolved } : {}),
        onDisposition: (disposition) => {
          sendDisposition = disposition;
        }
      });
      if (result === false) {
        if (sendDisposition === "aborted" || sendDisposition === "aborted_started") {
          // 主动中止：不弹 sendFailed 错误横幅；若用户已输入新草稿或添加附件则绝不覆盖
          if (sendDisposition === "aborted") {
            const currentDraft = deps.readComposerDraft?.() ?? "";
            const currentAttachments = deps.readAttachments?.() ?? [];
            if (!currentDraft.trim() && currentAttachments.length === 0) {
              deps.setComposerDraft(prevDraft);
              deps.setAttachments(prevAttachments);
            }
          }
          return false;
        }
        return failAndRestore(deps.readPermissionNotice?.() || sendFallback, true);
      }
      return finishSuccess(true, true);
    } catch (err) {
      return failAndRestore(toErrorMessage(err, sendFallback), true);
    }
  } finally {
    if (acquiredSubmitLock) {
      inFlightComposerSubmitLocks.delete(lockKey);
    }
  }
}
