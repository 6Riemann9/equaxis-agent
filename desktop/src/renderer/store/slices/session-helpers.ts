import type {
  ApprovalItem,
  ChatMessage,
  ChatMessageAttachment,
  DesktopSessionInfo,
  EquaxisDesktopApi,
  InlineReviewComment,
  PromptImageAttachment
} from "@shared/protocol";
import type { DesktopStoreState } from "./types";
import { serializeQuotePromptBlock, stripCommandInstructionBlocks } from "@shared/prompt-instruction";
import { isPlaceholderSessionName } from "@shared/session-naming";
import {
  mergeRestoredComposerAttachments,
  restoreComposerAttachmentsFromReplayPayload,
  type RewindReplayPayload
} from "../../lib/composer-attachments";
import { collectOpenSessionIds, type SplitLayoutNode } from "../../lib/split-layout";
import { syncSessionReviewComments } from "./session/review-comments-actions";

export { stripCommandInstructionBlocks };

/**
 * 切换不同项目工作区时立即清理的旧工作区瞬态缓存，防止上一个项目的编辑草稿、Git 差异、文件树与审批残留到新项目。
 */
export function emptyWorkspaceScopedCaches(): Partial<DesktopStoreState> {
  return {
    previewFile: null,
    activeEditorPath: null,
    activeEditorAbsPath: null,
    activeEditorTargetLine: null,
    activeEditorJumpEpoch: 0,
    editorDrafts: {},
    editorDirty: {},
    editorBaseHashes: {},
    editorConflicts: {},
    editorLoadError: null,
    editorLoadErrorKind: null,
    previewState: null,
    activePreviewMcpApp: null,
    gitDiff: null,
    gitStatus: null,
    worktrees: [],
    fileTree: [],
    approvals: [],
    sessionApprovalRules: [],
    reviewComments: [],
    swarmsById: {},
    activeSwarmId: null,
    selectedWorkerDiff: null,
    swarmError: null,
    harnessSnapshot: null,
    memoryStats: null,
    memoryResults: [],
    memoryGraph: null,
    companionOverview: null,
    scheduledTasks: []
  };
}

/**
 * 向消息列表追加去重的系统错误/提示条目：若 4 秒内已存在完全相同的系统文案则不重复堆叠。
 */
export function appendDeduplicatedSystemMessage(
  prevMessages: readonly ChatMessage[],
  message: ChatMessage,
  windowMs = 4_000
): ChatMessage[] {
  const trimmed = message.text.trim();
  if (trimmed) {
    for (let i = prevMessages.length - 1; i >= 0; i -= 1) {
      const candidate = prevMessages[i];
      if (message.timestamp - candidate.timestamp > windowMs) break;
      if (candidate.role === "system" && candidate.text.trim() === trimmed) {
        return [...prevMessages];
      }
    }
  }
  return [...prevMessages, message];
}

/**
 * 收集当前主窗格与分屏/多窗格布局中所有可见的会话 ID（含活跃会话、splitSessionId、paneLayout 与 chatPaneLayout）。
 */
export function collectOpenVisibleSessionIds(state: {
  activeSessionId?: string | null;
  splitSessionId?: string | null;
  paneLayout?: SplitLayoutNode | null;
  chatPaneLayout?: SplitLayoutNode | null;
}): string[] {
  const ids = new Set<string>();
  if (state.activeSessionId) ids.add(state.activeSessionId);
  if (state.splitSessionId) ids.add(state.splitSessionId);
  for (const id of collectOpenSessionIds(state.paneLayout)) ids.add(id);
  for (const id of collectOpenSessionIds(state.chatPaneLayout)) ids.add(id);
  return [...ids];
}

/**
 * 收集当前工作区及所有可见分屏会话对应的去重工作目录列表。
 */
export function collectOpenVisibleCwds(
  state: Pick<
    DesktopStoreState,
    "cwd" | "activeSessionId" | "splitSessionId" | "paneLayout" | "chatPaneLayout" | "sessions"
  >,
  primaryCwd?: string | null
): string[] {
  const cwds = new Set<string>();
  const base = primaryCwd ?? state.cwd;
  if (base) cwds.add(base);
  const openIds = collectOpenVisibleSessionIds(state);
  for (const id of openIds) {
    const matched = state.sessions?.find((s) => s.id === id);
    if (matched?.cwd) cwds.add(matched.cwd);
  }
  return [...cwds];
}

/**
 * 根据审批条目所属 sessionId 过滤仅属于目标会话/可见分屏会话的审批条目；
 * 无归属（sessionId 为空）审批不得在同项目多会话间串扰。
 */
export function filterApprovalsForSession(
  approvals: readonly ApprovalItem[],
  targetSessionOrIds: string | readonly string[] | null | undefined,
  approvalSessionMap?: ReadonlyMap<string, string>,
  _fallbackActiveSessionId?: string | null
): ApprovalItem[] {
  const list =
    typeof targetSessionOrIds === "string"
      ? targetSessionOrIds
        ? [targetSessionOrIds]
        : []
      : (targetSessionOrIds ?? []);
  const allowed = new Set(list.filter(Boolean));
  if (allowed.size === 0) return [];
  return approvals.filter((item) => {
    const rawOwner = (item as { sessionId?: string }).sessionId;
    const owner =
      (typeof rawOwner === "string" && rawOwner.trim()) ||
      approvalSessionMap?.get(item.id)?.trim() ||
      "";
    return Boolean(owner && allowed.has(owner));
  });
}

/**
 * 拉取当前可见会话所属工作区的待审批列表并按可见会话去重过滤，防止后台会话审批串扰主面板。
 */
export async function fetchVisibleApprovals(
  api: Pick<EquaxisDesktopApi, "approvalsList">,
  state: Pick<
    DesktopStoreState,
    "cwd" | "activeSessionId" | "splitSessionId" | "paneLayout" | "chatPaneLayout" | "sessions"
  >,
  options?: {
    primaryCwd?: string | null;
    approvalSessionMap?: ReadonlyMap<string, string>;
  }
): Promise<ApprovalItem[]> {
  const cwds = collectOpenVisibleCwds(state, options?.primaryCwd);
  if (cwds.length === 0 || typeof api.approvalsList !== "function") return [];
  const lists = await Promise.all(
    cwds.map((target) => api.approvalsList({ cwd: target }).catch(() => [] as ApprovalItem[]))
  );
  const seen = new Set<string>();
  const merged: ApprovalItem[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return filterApprovalsForSession(
    merged,
    collectOpenVisibleSessionIds(state),
    options?.approvalSessionMap,
    state.activeSessionId
  );
}

/**
 * 在刷新的持久化消息列表中精确解析本地消息的对应索引：
 * 优先按 `entryId` 与 `messageId` 精确匹配；遇连续相同文本（如多次发送 `"继续"`）时，
 * 通过倒序/后置同文案出现次数或位置对齐定位，避免 forward `find` 误中首条吞掉中间对话。
 */
export function resolvePersistedMessageIndex(
  refreshedMessages: readonly ChatMessage[],
  localMessages: readonly ChatMessage[],
  localIdx: number,
  messageId: string,
  hasMoreAfter = false
): number {
  const localTarget = localIdx >= 0 ? localMessages[localIdx] : undefined;
  if (localTarget?.entryId) {
    const byEntryId = refreshedMessages.findIndex((m) => m.entryId === localTarget.entryId);
    if (byEntryId >= 0) return byEntryId;
  }
  const directIdx = refreshedMessages.findIndex(
    (m) => m.id === messageId || m.entryId === messageId
  );
  if (directIdx >= 0) return directIdx;
  if (!localTarget) return -1;

  const trimmedTarget = localTarget.text.trim();
  const matchingIndices: number[] = [];
  for (let i = 0; i < refreshedMessages.length; i += 1) {
    const cand = refreshedMessages[i];
    if (cand.role === localTarget.role && cand.text.trim() === trimmedTarget) {
      matchingIndices.push(i);
    }
  }
  if (matchingIndices.length === 0) return -1;
  if (matchingIndices.length === 1) return matchingIndices[0];

  if (!hasMoreAfter && localIdx >= 0) {
    let laterSameCount = 0;
    for (let i = localIdx + 1; i < localMessages.length; i += 1) {
      const m = localMessages[i];
      if (m.role === localTarget.role && m.text.trim() === trimmedTarget) {
        laterSameCount += 1;
      }
    }
    const targetCandidatePos = Math.max(0, matchingIndices.length - 1 - laterSameCount);
    return matchingIndices[targetCandidatePos];
  }

  if (localIdx >= 0) {
    let earlierSameCount = 0;
    for (let i = 0; i < localIdx; i += 1) {
      const m = localMessages[i];
      if (m.role === localTarget.role && m.text.trim() === trimmedTarget) {
        earlierSameCount += 1;
      }
    }
    return matchingIndices[Math.min(earlierSameCount, matchingIndices.length - 1)];
  }

  let bestIdx = matchingIndices[matchingIndices.length - 1];
  let bestDelta = Math.abs((refreshedMessages[bestIdx]?.timestamp ?? 0) - localTarget.timestamp);
  for (let k = matchingIndices.length - 2; k >= 0; k -= 1) {
    const idx = matchingIndices[k];
    const delta = Math.abs((refreshedMessages[idx]?.timestamp ?? 0) - localTarget.timestamp);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestIdx = idx;
    }
  }
  return bestIdx;
}

function escapeXmlAttrInline(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function extractPromptImagesFromChatAttachments(
  attachments?: readonly ChatMessageAttachment[]
): PromptImageAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  const images: PromptImageAttachment[] = [];
  for (const att of attachments) {
    if (att.kind !== "image" || !att.previewUrl) continue;
    const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(att.previewUrl.trim());
    if (!match) continue;
    images.push({
      type: "image",
      mimeType: match[1].trim(),
      data: match[2].trim(),
      ...(att.name ? { name: att.name } : {})
    });
  }
  return images;
}

function buildFallbackPromptPrefixFromChatAttachments(
  attachments?: readonly ChatMessageAttachment[]
): string {
  if (!attachments || attachments.length === 0) return "";
  const blocks: string[] = [];
  for (const att of attachments) {
    if (att.kind === "quote" && att.content) {
      const quoted = serializeQuotePromptBlock(att.content);
      if (quoted) blocks.push(quoted);
    } else if (att.kind === "folder" && att.path) {
      blocks.push(`<attached_folder path="${escapeXmlAttrInline(att.path)}" />`);
    } else if (att.kind === "file" && att.path) {
      const mimeAttr = att.mimeType ? ` mime="${escapeXmlAttrInline(att.mimeType)}"` : "";
      blocks.push(
        `<attached_file name="${escapeXmlAttrInline(att.name)}" path="${escapeXmlAttrInline(att.path)}"${mimeAttr} reference="local_path" />`
      );
    }
  }
  return blocks.join("\n\n");
}

/**
 * 合并目标持久化消息与本地乐观消息中的图片、展示附件、前导指令块及代码评审批注，用于回溯重发完整还原。
 */
export function extractReplayPayloadFromMessage(
  targetMsg?: ChatMessage | null,
  localTarget?: ChatMessage | null
) {
  const attachments = targetMsg?.attachments?.length
    ? targetMsg.attachments
    : localTarget?.attachments;
  const images = targetMsg?.images?.length
    ? targetMsg.images
    : localTarget?.images?.length
      ? localTarget.images
      : extractPromptImagesFromChatAttachments(attachments);
  const reviewComments = targetMsg?.reviewComments?.length
    ? targetMsg.reviewComments
    : localTarget?.reviewComments;
  const promptPrefix =
    targetMsg?.promptPrefix ||
    localTarget?.promptPrefix ||
    buildFallbackPromptPrefixFromChatAttachments(attachments);
  return {
    attachments: attachments?.length ? attachments : undefined,
    images: images.length > 0 ? images : undefined,
    reviewComments: reviewComments?.length ? reviewComments : undefined,
    promptPrefix: promptPrefix || undefined
  };
}

/** 判断消息或重放载荷是否携带非斜杠命令类的实质性附加内容（附件、图片、批注或非命令指令前缀） */
export function hasNonCommandMessageExtras(
  item?: {
    attachments?: readonly unknown[];
    displayAttachments?: readonly unknown[];
    images?: readonly unknown[];
    reviewComments?: readonly unknown[];
    promptPrefix?: string;
  } | null
): boolean {
  if (!item) return false;
  const strippedPrefix = item.promptPrefix ? stripCommandInstructionBlocks(item.promptPrefix) : "";
  return Boolean(
    item.attachments?.length ||
      item.displayAttachments?.length ||
      item.images?.length ||
      item.reviewComments?.length ||
      strippedPrefix
  );
}

/** 从指定索引向前查找最近一条已持久化的前置消息（忽略纯本地瞬态 system 提示） */
export function findPrevPersistedMessage(
  msgs: readonly ChatMessage[],
  beforeIdx: number
): ChatMessage | undefined {
  for (let i = Math.min(beforeIdx, msgs.length) - 1; i >= 0; i -= 1) {
    const cand = msgs[i];
    if (cand && (cand.entryId || cand.role !== "system")) {
      return cand;
    }
  }
  return undefined;
}

/** 无条件剥离旧斜杠命令块后，再与本次新解析的命令块拼接 */
export function buildRewindEffectivePrefix(
  parsedPrefix: string | undefined,
  rawReplayPrefix: string | undefined
): string {
  const baseReplayPrefix = rawReplayPrefix ? stripCommandInstructionBlocks(rawReplayPrefix) : "";
  return [parsedPrefix, baseReplayPrefix].filter(Boolean).join("\n\n");
}

/** 回溯截断已生效但重发/压缩失败时，将改稿、附件、图片与代码评审批注安全回填至原会话草稿（绝不串写、清空独立草稿或自动重发） */
export function restoreDraftAfterFailedRewind(
  get: () => Pick<
    DesktopStoreState,
    | "activeSessionId"
    | "sessions"
    | "messagesBySession"
    | "composerDraft"
    | "composerDraftsBySession"
    | "setComposerDraft"
  > &
    Partial<
      Pick<
        DesktopStoreState,
        | "composerAttachments"
        | "composerAttachmentsBySession"
        | "setComposerAttachments"
        | "reviewComments"
        | "reviewCommentsBySession"
      >
    >,
  sessionId: string,
  messageId: string,
  trimmedNext: string,
  replayPayload?: RewindReplayPayload | null,
  set?: (updater: (state: DesktopStoreState) => Partial<DesktopStoreState>) => void
): void {
  const restoredAttachments = restoreComposerAttachmentsFromReplayPayload(replayPayload);
  const restoredReviewComments = replayPayload?.reviewComments?.length
    ? [...replayPayload.reviewComments]
    : [];
  if (!trimmedNext && restoredAttachments.length === 0 && restoredReviewComments.length === 0) {
    return;
  }
  const st = get();
  const isAlive = st.activeSessionId === sessionId || st.sessions.some((s) => s.id === sessionId);
  if (!isAlive) return;
  const stillHasMsg = (st.messagesBySession[sessionId] ?? []).some(
    (m) => m.id === messageId || m.entryId === messageId
  );
  if (stillHasMsg) return;
  if (trimmedNext) {
    const currentDraft =
      st.activeSessionId === sessionId
        ? st.composerDraft
        : st.composerDraftsBySession?.[sessionId] ?? "";
    const merged =
      currentDraft.trim().length > 0 && currentDraft.trim() !== trimmedNext
        ? `${trimmedNext}\n${currentDraft}`
        : trimmedNext;
    st.setComposerDraft(merged, sessionId);
  }
  if (restoredAttachments.length > 0 && typeof st.setComposerAttachments === "function") {
    st.setComposerAttachments(
      (prev) => mergeRestoredComposerAttachments(restoredAttachments, prev),
      sessionId
    );
  }
  if (restoredReviewComments.length > 0 && typeof set === "function") {
    set((state) => {
      const isStillActive = state.activeSessionId === sessionId;
      const existing = isStillActive
        ? state.reviewComments
        : state.reviewCommentsBySession?.[sessionId] ?? [];
      const mergedComments = mergeReviewComments(restoredReviewComments, existing);
      return {
        ...(isStillActive ? { reviewComments: mergedComments } : {}),
        reviewCommentsBySession: syncSessionReviewComments(
          state.reviewCommentsBySession,
          sessionId,
          mergedComments
        )
      };
    });
  }
}

/** 统一封装历史消息行内编辑提交：失败/拒绝/超时且消息仍存在时保留编辑器与改稿 */
export async function runInlineMessageEditSubmit(params: {
  sessionId: string;
  messageId: string;
  nextText: string;
  rewindAndResendMessage: (sessionId: string, messageId: string, nextText: string) => Promise<boolean>;
  getMessagesForSession: (sessionId: string) => readonly ChatMessage[] | undefined;
  setEditingMessageId: (updater: (cur: string | null) => string | null) => void;
  onSettled: () => void;
}): Promise<boolean> {
  let ok = false;
  try {
    ok = Boolean(
      await params.rewindAndResendMessage(params.sessionId, params.messageId, params.nextText)
    );
  } catch {
    // catch-ok: 回溯重发拒绝或异常时保留行内编辑器与改稿，禁止吞报错或自动重发
    ok = false;
  } finally {
    params.onSettled();
  }
  const msgStillExists = Boolean(
    params.getMessagesForSession(params.sessionId)?.some(
      (m) => m.id === params.messageId || m.entryId === params.messageId
    )
  );
  if (ok || !msgStillExists) {
    params.setEditingMessageId((cur) => (cur === params.messageId ? null : cur));
  }
  return ok;
}

/**
 * 在发送失败/去重回滚时合并待恢复的 reviewComments 与发送窗口期间新批注的评论，避免覆盖丢失新增评论。
 */
export function mergeReviewComments(
  restored: readonly InlineReviewComment[],
  current: readonly InlineReviewComment[]
): InlineReviewComment[] {
  if (restored.length === 0) return [...current];
  const seen = new Set(restored.map((item) => item.id));
  return [...restored, ...current.filter((item) => !seen.has(item.id))];
}

/**
 * 合并后端 sessionsList 返回与前端活跃流式/标题乐观状态，防止并发列表响应冲掉本地运行态。
 */
export function mergeServerSessionsWithLocal(
  serverSessions: readonly DesktopSessionInfo[],
  state: Pick<DesktopStoreState, "sessions" | "streamingSessionIds">
): DesktopSessionInfo[] {
  const prevById = new Map(state.sessions.map((s) => [s.id, s]));
  const streamingSet = new Set(state.streamingSessionIds);
  return serverSessions.map((item) => {
    const prev = prevById.get(item.id);
    const keepRunning = Boolean(item.isRunning || streamingSet.has(item.id));
    const keepName =
      isPlaceholderSessionName(item.name, item.id) &&
      prev &&
      !isPlaceholderSessionName(prev.name, prev.id)
        ? prev.name
        : item.name;
    const keepFirstMessage = item.firstMessage || prev?.firstMessage || "";
    if (
      keepRunning === Boolean(item.isRunning) &&
      keepName === item.name &&
      keepFirstMessage === item.firstMessage
    ) {
      return item;
    }
    return {
      ...item,
      isRunning: keepRunning,
      name: keepName,
      firstMessage: keepFirstMessage
    };
  });
}
