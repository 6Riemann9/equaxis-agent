import React, { useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, ListPlus, Square, X } from "lucide-react";
import type { FileSearchMatch, InlineReviewComment, MidTurnSendMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { getDesktopClient } from "../lib/client";
import {
  estimateSessionContextUsage, extractPromptImages, formatAttachmentPromptPrefix,
  isSupportedImageMime, readBrowserFilesToAttachments, toChatMessageAttachments,
  type ComposerAttachment
} from "../lib/composer-attachments";
import { createTranslator, type Locale, useT } from "../lib/i18n";
import { resolveSwarmCwd } from "../lib/swarm-sessions";
import { isImeComposingKeyEvent, useImeSafeEnter } from "../lib/useImeSafeEnter";
import type { SessionSlice } from "../store/slices/types";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { ComposerAttachmentStrip, MessageAttachmentsList, extractFolderDisplayName } from "./composer/ComposerAttachments";
import { ComposerContextPopover, ComposerContextRingButton } from "./composer/ComposerContextMenu";
import { ComposerEnvBar, type ComposerEnvMenuKind, ComposerEnvPopovers } from "./composer/ComposerEnvControls";
import { ComposerFileSearchMenu } from "./composer/ComposerFileSearchMenu";
import { ComposerModelButton, ComposerModelMenu } from "./composer/ComposerModelControls";
import { ComposerPermissionButton, ComposerPermissionMenu } from "./composer/ComposerPermissionMenu";
import { ComposerPlusMenu } from "./composer/ComposerPlusMenu";
import { ComposerQueueDock } from "./composer/ComposerQueueDock";
import {
  ComposerSlashMenu, filterSlashCommands, getBuiltinSlashCommands,
  mergeSlashCommands, parseSwarmSlashCommand
} from "./composer/ComposerSlashMenu";
import { ComposerVoiceButton, ComposerVoiceErrorBanner, useVoiceDictation } from "./composer/ComposerVoiceControls";

export { MessageAttachmentsList };

export interface ComposerBoxProps {
  mode?: "code" | "chat";
  showEnvBar?: boolean;
  placeholder?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSubmitted?: () => void;
  className?: string;
}

type PopoverKind = "plus" | "perm" | "model" | "context" | ComposerEnvMenuKind | null;

export interface ComposerSubmitDeps extends Partial<{ isZh: boolean }> {
  mode: "code" | "chat";
  locale?: Locale;
  isRunning?: boolean;
  midTurnSendMode?: MidTurnSendMode;
  forceSteer?: boolean;
  activeSessionId: string | null;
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
  readPermissionNotice?: () => string | null;
  onSubmitted?: () => void;
  readComposerDraft?: () => string;
  readAttachments?: () => ComposerAttachment[];
}

const inFlightComposerSubmitLocks = new Set<string>();

/** 执行 Composer 提交：参数校验后立即乐观清空并在失败/拒绝时精确回滚草稿与附件，同会话加锁防冷启动双发 */
export async function executeComposerSubmit(deps: ComposerSubmitDeps): Promise<boolean> {
  const prevDraft = deps.composerDraft;
  const prevAttachments = [...deps.attachments];
  const text = prevDraft.trim();
  const activeCommentsCount = deps.mode === "chat" ? 0 : deps.reviewCommentsCount;
  if (!text && activeCommentsCount === 0 && prevAttachments.length === 0) return false;

  const lockKey = deps.activeSessionId || "__new_session__";
  if (inFlightComposerSubmitLocks.has(lockKey)) return false;
  inFlightComposerSubmitLocks.add(lockKey);

  try {
    deps.setSubmitError(null);
    const resolvedLocale: Locale = deps.locale ?? (deps.isZh === false ? "en" : "zh");
    const t = createTranslator(resolvedLocale);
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
          deps.setAttachments([...prevAttachments, ...currentAttachments.filter((a) => !existingIds.has(a.id))]);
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

    if (text === "/compact") {
      if (!deps.activeSessionId) return failAndRestore(t("ccs.composer.compactNoSession"));
      if (deps.activeMessagesCount === 0) return failAndRestore(t("ccs.composer.compactEmptySession"));
      const fallbackMsg = t("ccs.composer.compactFailed");
      clearOptimistically(false);
      try {
        const result = await deps.compactSession();
        return result === false ? failAndRestore(deps.readPermissionNotice?.() || fallbackMsg) : finishSuccess(false, true);
      } catch (err) {
        return failAndRestore(toErrorMessage(err, fallbackMsg));
      }
    }

    if (text === "/plan") {
      clearOptimistically(false);
      try {
        await deps.setPermissionMode("plan");
        const notice = deps.readPermissionNotice?.();
        return notice ? failAndRestore(notice) : finishSuccess(false, true);
      } catch (err) {
        return failAndRestore(toErrorMessage(err, String(err)));
      }
    }

    const swarmCmd = parseSwarmSlashCommand(text, resolvedLocale);
    if (swarmCmd.matched) {
      deps.openSwarmPane?.();
      if (swarmCmd.openOnly) return finishSuccess(false);
    }

    const finalText = swarmCmd.matched ? swarmCmd.promptText : text;
    const promptImages = extractPromptImages(prevAttachments);
    const displayAttachments = toChatMessageAttachments(prevAttachments);
    const basePromptPrefix = formatAttachmentPromptPrefix(prevAttachments);
    const promptPrefix =
      swarmCmd.matched && swarmCmd.promptPrefix
        ? [swarmCmd.promptPrefix, basePromptPrefix].filter(Boolean).join("\n\n")
        : basePromptPrefix;
    const sendFallback = t("ccs.composer.sendFailed");

    if (deps.isRunning && deps.midTurnSendMode === "queue" && !deps.forceSteer && deps.enqueuePrompt && deps.activeSessionId) {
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
        streamingBehavior: deps.isRunning ? "steer" : undefined
      });
      return result === false
        ? failAndRestore(deps.readPermissionNotice?.() || sendFallback, true)
        : finishSuccess(true, true);
    } catch (err) {
      return failAndRestore(toErrorMessage(err, sendFallback), true);
    }
  } finally {
    inFlightComposerSubmitLocks.delete(lockKey);
  }
}

const ComposerAlertBanner: React.FC<{
  message: string;
  onDismiss: () => void;
  testId?: string;
  dismissLabel: string;
  className?: string;
  iconSize?: string;
}> = ({ message, onDismiss, testId, dismissLabel, className = "mb-2 rounded-xl px-3 py-1.5 text-[11.5px]", iconSize = "h-3.5 w-3.5" }) => (
  <div
    data-testid={testId}
    role="alert"
    className={`flex items-center justify-between gap-2 border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)] ${className}`}
  >
    <span className="truncate">{message}</span>
    <button type="button" onClick={onDismiss} aria-label={dismissLabel} className="rounded p-0.5 opacity-80 hover:opacity-100">
      <X className={iconSize} />
    </button>
  </div>
);

/** 桌面端底部指令与附件组合输入框（协调子组件与交互状态） */
export const ComposerBox: React.FC<ComposerBoxProps> = ({
  mode = "code",
  showEnvBar = true,
  placeholder,
  textareaRef: externalRef,
  onSubmitted,
  className = ""
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const queuedPromptsBySession = useDesktopStore((s) => s.queuedPromptsBySession);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);
  const reviewComments = useDesktopStore((s) => s.reviewComments);
  const composerDraft = useDesktopStore((s) => s.composerDraft);
  const attachments = useDesktopStore((s) => s.composerAttachments);
  const settings = useDesktopStore((s) => s.settings);
  const settingsOpen = useDesktopStore((s) => s.settingsOpen);
  const commandPaletteOpen = useDesktopStore((s) => s.commandPaletteOpen);
  const widthClass = getTranscriptWidthClass(settings.code.transcriptWidth);
  const midTurnSendMode: MidTurnSendMode = settings.code.midTurnSendMode ?? "queue";
  const t = useT(locale);

  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const setAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const enqueuePrompt = useDesktopStore((s) => s.enqueuePrompt);
  const updateQueuedPrompt = useDesktopStore((s) => s.updateQueuedPrompt);
  const removeQueuedPrompt = useDesktopStore((s) => s.removeQueuedPrompt);
  const steerQueuedPrompt = useDesktopStore((s) => s.steerQueuedPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const clearReviewComments = useDesktopStore((s) => s.clearReviewComments);

  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeMessages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );
  const activeQueue = useMemo(
    () => (activeSessionId ? queuedPromptsBySession[activeSessionId] ?? [] : []),
    [activeSessionId, queuedPromptsBySession]
  );
  const isRunning = Boolean(activeSession?.isRunning);

  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [attachmentErrors, setAttachmentErrors] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const submittingRef = useRef(false);
  const isAborting = useIsSessionAborting(activeSessionId);

  const voice = useVoiceDictation({ containerRef, textareaRef, locale });

  // @ Rust 模糊文件检索弹层与 / 斜杠命令弹层状态
  const [atState, setAtState] = useState<{ open: boolean; start: number; end: number; query: string; matches: FileSearchMatch[]; elapsedMs: number; totalScanned: number; selectedIdx: number }>({
    open: false, start: 0, end: 0, query: "", matches: [], elapsedMs: 0, totalScanned: 0, selectedIdx: 0
  });
  const [slashState, setSlashState] = useState<{ open: boolean; query: string; selectedIdx: number }>({ open: false, query: "", selectedIdx: 0 });

  // 点击外部区域时收起当前打开的弹层
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  // 全局 Ctrl+U / Cmd+U 文件与图片选择快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || commandPaletteOpen) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        if (!containerRef.current || containerRef.current.offsetParent === null) return;
        e.preventDefault();
        setOpenMenu(null);
        fileInputRef.current?.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen, commandPaletteOpen]);

  // 输入框内容变更时自适应高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(Math.max(el.scrollHeight, 32), 200);
    el.style.height = `${nextHeight}px`;
  }, [composerDraft, textareaRef]);

  const allCommands = useMemo(
    () => mergeSlashCommands(getBuiltinSlashCommands(locale), slashCommands),
    [locale, slashCommands]
  );

  const filteredCommands = useMemo(
    () => (slashState.open ? filterSlashCommands(allCommands, slashState.query) : []),
    [allCommands, slashState.open, slashState.query]
  );

  // @ 检索词变更时防抖调用 Rust fs.search
  useEffect(() => {
    if (!atState.open || !cwd) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void getDesktopClient()
        .fsSearch({ root: cwd, query: atState.query, limit: 10 })
        .then((res) => {
          if (cancelled) return;
          setAtState((prev) => ({
            ...prev,
            matches: res.matches,
            elapsedMs: res.elapsedMs,
            totalScanned: res.totalScanned,
            selectedIdx: 0
          }));
        })
        .catch(() => undefined);
    }, 35);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [atState.open, atState.query, cwd]);

  const detectTriggers = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const atMatch = /(^|\s)@([^\s@]*)$/.exec(before);
    if (atMatch) {
      const query = atMatch[2] ?? "";
      const start = cursor - query.length - 1;
      setAtState((prev) => ({
        ...prev,
        open: true,
        start,
        end: cursor,
        query
      }));
      setSlashState((prev) => ({ ...prev, open: false }));
      return;
    }

    const slashMatch = /^\/([a-zA-Z0-9_-]*)$/.exec(before);
    if (slashMatch) {
      setSlashState({ open: true, query: slashMatch[1] ?? "", selectedIdx: 0 });
      setAtState((prev) => ({ ...prev, open: false }));
      return;
    }

    setAtState((prev) => (prev.open ? { ...prev, open: false } : prev));
    setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
  };

  const applyAtMatch = (relPath: string) => {
    const before = composerDraft.slice(0, atState.start);
    const after = composerDraft.slice(atState.end);
    setComposerDraft(`${before}@${relPath} ${after}`);
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applySlashCommand = (cmdName: string) => {
    setComposerDraft(`/${cmdName} `);
    setSlashState({ open: false, query: "", selectedIdx: 0 });
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerInsertSlash = () => {
    const el = textareaRef.current;
    const next =
      composerDraft.trim().length === 0 ? "/" : `/${composerDraft.replace(/^\/+/, "")}`;
    setComposerDraft(next);
    setOpenMenu(null);
    setSlashState({ open: true, query: "", selectedIdx: 0 });
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.length, next.length);
    });
  };

  const ingestFiles = async (fileList: File[]) => {
    if (fileList.length === 0) return;
    const client = getDesktopClient();
    const res = await readBrowserFilesToAttachments(fileList, attachments, locale, {
      resolveFilePath: (file) => client.getPathForFile?.(file) ?? null
    });
    if (res.added.length > 0) {
      setAttachments((prev) => [...prev, ...res.added]);
    }
    setAttachmentErrors(res.errors.length > 0 ? res.errors : []);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const addFolderByPath = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    setAttachments((prev) => {
      if (prev.some((a) => a.kind === "folder" && a.path.toLowerCase() === trimmed.toLowerCase())) {
        return prev;
      }
      return [
        ...prev,
        {
          id: `att-dir-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: "folder",
          name: extractFolderDisplayName(trimmed),
          path: trimmed
        }
      ];
    });
    setOpenMenu(null);
    setAttachmentErrors([]);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedImages: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && isSupportedImageMime(item.type)) {
        const f = item.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void ingestFiles(pastedImages);
    }
  };

  const handleSubmit = async (forceSteer = false) => {
    if (submittingRef.current) return;
    const liveState = useDesktopStore.getState();
    const liveSessionId = liveState.activeSessionId ?? activeSessionId;
    const liveMessagesCount =
      (liveSessionId ? liveState.messagesBySession[liveSessionId]?.length : undefined) ??
      activeMessages.length;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await executeComposerSubmit({
        mode, locale, isRunning, midTurnSendMode, forceSteer, activeSessionId: liveSessionId,
        activeMessagesCount: liveMessagesCount, composerDraft: liveState.composerDraft,
        attachments: liveState.composerAttachments, reviewCommentsCount: liveState.reviewComments.length,
        reviewComments: liveState.reviewComments,
        readComposerDraft: () => useDesktopStore.getState().composerDraft,
        readAttachments: () => useDesktopStore.getState().composerAttachments,
        setComposerDraft, setAttachments, setAttachmentErrors, setSubmitError,
        closeMenus: () => { setAtState((p) => ({ ...p, open: false })); setSlashState((p) => ({ ...p, open: false })); setOpenMenu(null); },
        sendPrompt, enqueuePrompt, compactSession, setPermissionMode,
        openSwarmPane: () => { const st = useDesktopStore.getState(); st.setTopMode("code"); st.openPane("swarm"); void st.loadSwarmsList(resolveSwarmCwd(st)); },
        readPermissionNotice: () => useDesktopStore.getState().permissionNotice,
        onSubmitted
      });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const composerIme = useImeSafeEnter<HTMLTextAreaElement>({
    allowShiftEnter: true,
    onEnter: (e) => {
      if (!submittingRef.current) void handleSubmit(Boolean(isRunning && (e.ctrlKey || e.metaKey)));
    }
  });

  const handlePopupKeyDown = <T,>(
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    items: readonly T[],
    selectedIdx: number,
    setSelectedIdx: (updater: (prevIdx: number) => number) => void,
    onSelect: (item: T) => void,
    onClose: () => void
  ): boolean => {
    if (items.length === 0) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setSelectedIdx((idx) => (idx + delta + items.length) % items.length);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const chosen = items[selectedIdx];
      if (chosen) onSelect(chosen);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return true;
    }
    return false;
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(e)) return;

    if (
      atState.open &&
      handlePopupKeyDown(
        e,
        atState.matches,
        atState.selectedIdx,
        (fn) => setAtState((prev) => ({ ...prev, selectedIdx: fn(prev.selectedIdx) })),
        (item) => applyAtMatch(item.relPath),
        () => setAtState((prev) => ({ ...prev, open: false }))
      )
    ) {
      return;
    }

    if (
      slashState.open &&
      handlePopupKeyDown(
        e,
        filteredCommands,
        slashState.selectedIdx,
        (fn) => setSlashState((prev) => ({ ...prev, selectedIdx: fn(prev.selectedIdx) })),
        (item) => applySlashCommand(item.name),
        () => setSlashState((prev) => ({ ...prev, open: false }))
      )
    ) {
      return;
    }

    composerIme.handleKeyDown(e);
  };

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const contextUsage = useMemo(
    () => estimateSessionContextUsage({
      messages: activeMessages,
      globalInstructions: settings.profile.globalInstructions,
      coworkInstructions: settings.cowork.globalInstructions,
      draft: composerDraft,
      attachments,
      contextWindow: activeModelObj?.contextWindow
    }),
    [activeMessages, settings.profile.globalInstructions, settings.cowork.globalInstructions, composerDraft, attachments, activeModelObj?.contextWindow]
  );

  const activeComments = mode === "chat" ? [] : reviewComments;
  const canSubmit = Boolean(
    composerDraft.trim() || activeComments.length > 0 || attachments.length > 0
  );
  const activeEnvMenu: ComposerEnvMenuKind | null =
    openMenu === "env" || openMenu === "dir" || openMenu === "branch" ? openMenu : null;

  return (
    <div
      ref={containerRef}
      data-testid="composer-root"
      className={`@container relative mx-auto w-full ${widthClass} ${className}`}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const selected = Array.from(e.target.files ?? []);
          e.target.value = "";
          void ingestFiles(selected);
        }}
      />

      {permissionNotice && (
        <ComposerAlertBanner
          message={permissionNotice}
          onDismiss={clearPermissionNotice}
          dismissLabel={t("ccs.composer.dismissNotice")}
        />
      )}
      {submitError && submitError !== permissionNotice && (
        <ComposerAlertBanner
          testId="composer-submit-error"
          message={submitError}
          onDismiss={() => setSubmitError(null)}
          dismissLabel={t("ccs.composer.dismissError")}
        />
      )}

      <ComposerQueueDock
        sessionId={activeSessionId}
        items={activeQueue}
        isRunning={isRunning}
        locale={locale}
        onSteer={(id) => activeSessionId && void steerQueuedPrompt(activeSessionId, id)}
        onUpdate={(id, nextText) => activeSessionId && updateQueuedPrompt(activeSessionId, id, nextText)}
        onRemove={(id) => activeSessionId && removeQueuedPrompt(activeSessionId, id)}
      />

      {/* 弹层锚点包裹层，确保所有向上弹层位于输入卡片上方且不遮挡输入 */}
      <div className="relative">
        <ComposerFileSearchMenu open={atState.open} query={atState.query} matches={atState.matches} elapsedMs={atState.elapsedMs} selectedIdx={atState.selectedIdx} locale={locale} onSelectMatch={applyAtMatch} />
        <ComposerSlashMenu open={slashState.open} commands={filteredCommands} selectedIdx={slashState.selectedIdx} locale={locale} onSelectCommand={applySlashCommand} />

        <div
          data-testid="composer-card"
          onDragEnter={(e) => {
            if (e.dataTransfer?.types?.includes("Files")) {
              e.preventDefault();
              dragDepthRef.current += 1;
              setIsDraggingFiles(true);
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes("Files")) {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }
          }}
          onDragLeave={() => {
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) {
              setIsDraggingFiles(false);
            }
          }}
          onDrop={(e) => {
            dragDepthRef.current = 0;
            setIsDraggingFiles(false);
            const dropped = Array.from(e.dataTransfer?.files ?? []);
            if (dropped.length > 0) {
              e.preventDefault();
              void ingestFiles(dropped);
            }
          }}
          className={`relative mx-auto w-full ${widthClass} rounded-2xl border bg-[var(--bg-input)] transition-colors ${
            isDraggingFiles
              ? "border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)]"
              : "border-[var(--border-strong)] focus-within:border-[var(--border-focus)]"
          }`}
        >
          <ComposerAttachmentStrip
            attachments={attachments}
            activeComments={activeComments}
            locale={locale}
            onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((item) => item.id !== id))}
            onRemoveReviewComment={removeReviewComment}
            onClearReviewComments={clearReviewComments}
          />

          <div className="flex items-end gap-1.5 px-2 py-1.5">
            <ComposerPlusMenu
              isOpen={openMenu === "plus"}
              onToggle={() => setOpenMenu(openMenu === "plus" ? null : "plus")}
              onClose={() => setOpenMenu(null)}
              onPickFiles={() => fileInputRef.current?.click()}
              onAddFolderPath={addFolderByPath}
              onTriggerSlash={triggerInsertSlash}
            />

            <textarea
              ref={textareaRef}
              data-testid="composer-textarea"
              rows={1}
              value={composerDraft}
              onChange={(e) => {
                const val = e.target.value;
                if (submitError) setSubmitError(null);
                setComposerDraft(val);
                detectTriggers(val, e.target.selectionStart ?? val.length);
              }}
              onFocus={() => setOpenMenu(null)}
              onKeyDown={handleComposerKeyDown}
              onPaste={handlePaste}
              placeholder={
                placeholder ??
                (isRunning
                  ? midTurnSendMode === "queue"
                    ? t("ccs.composer.replyQueuePlaceholder")
                    : t("ccs.composer.replySteerPlaceholder")
                  : t("composerPlaceholder"))
              }
              className="max-h-[200px] min-h-[32px] flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-[22px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />

            {voice.voiceEnabled && (
              <ComposerVoiceButton
                voiceState={voice.voiceState}
                shortcutDisplay={voice.shortcutDisplay}
                locale={locale}
                onToggle={() => void voice.toggleVoiceDictation()}
              />
            )}

            {isRunning ? (
              <div className="flex shrink-0 items-center gap-1">
                {canSubmit && (
                  <button
                    type="button"
                    data-testid={midTurnSendMode === "queue" ? "composer-queue-btn" : "composer-steer-btn"}
                    onClick={() => void handleSubmit()}
                    disabled={submitting}
                    title={midTurnSendMode === "queue" ? t("ccs.composer.queueTitle") : t("ccs.composer.steerTitle")}
                    aria-label={midTurnSendMode === "queue" ? t("ccs.composer.queueAria") : t("ccs.composer.steerAria")}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {midTurnSendMode === "queue" ? <ListPlus className="h-4 w-4" /> : <CornerDownLeft className="h-4 w-4" />}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="composer-stop-btn"
                  onClick={() => void abortAgent()}
                  disabled={isAborting}
                  title={isAborting ? t("activity.stopping") : t("stop")}
                  aria-label={isAborting ? t("activity.stopping") : t("stop")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="composer-send-btn"
                onClick={() => void handleSubmit()}
                disabled={!canSubmit || submitting}
                title={t("send")}
                aria-label={t("send")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:text-[var(--text-muted)] disabled:opacity-45"
              >
                <CornerDownLeft className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <ComposerEnvPopovers showEnvBar={showEnvBar} activeMenu={activeEnvMenu} onClose={() => setOpenMenu(null)} />
        <ComposerModelMenu open={openMenu === "model"} onClose={() => setOpenMenu(null)} />
        <ComposerPermissionMenu open={openMenu === "perm"} onClose={() => setOpenMenu(null)} />
        <ComposerContextPopover open={openMenu === "context"} mode={mode} contextUsage={contextUsage} hasMessages={activeMessages.length > 0} isRunning={isRunning} onClose={() => setOpenMenu(null)} />
      </div>

      <ComposerVoiceErrorBanner voiceError={voice.voiceError} locale={locale} onOpenSettings={voice.openVoiceSettings} onDismiss={voice.clearVoiceError} />

      {attachmentErrors.length > 0 && (
        <ComposerAlertBanner
          message={attachmentErrors[0]}
          onDismiss={() => setAttachmentErrors([])}
          dismissLabel={t("ccs.composer.dismissAttachError")}
          className="mt-1.5 rounded-lg px-2.5 py-1 text-[11px]"
          iconSize="h-3 w-3"
        />
      )}

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[12px]">
        <ComposerEnvBar showEnvBar={showEnvBar} onToggleMenu={(menu) => setOpenMenu(openMenu === menu ? null : menu)} />
        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          <ComposerModelButton onToggle={() => setOpenMenu(openMenu === "model" ? null : "model")} />
          <ComposerPermissionButton onToggle={() => setOpenMenu(openMenu === "perm" ? null : "perm")} />
          <ComposerContextRingButton contextUsage={contextUsage} locale={locale} onToggle={() => setOpenMenu(openMenu === "context" ? null : "context")} />
        </div>
      </div>
    </div>
  );
};
