import { StarterActions } from "./composer/StarterActions";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, ListPlus } from "lucide-react";
import { EqIcon } from "./EquaxisIcons";
import { type FileSearchMatch, type InlineReviewComment, type MidTurnSendMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { useQuickEntryFocus } from "../hooks/useQuickEntryFocus";
import { getDesktopClient } from "../lib/client";
import {
  appendCommandAttachment, appendFolderAttachments, appendMentionAttachment, estimateSessionContextUsage,
  ingestDroppedDataTransfer, isSupportedImageMime, readBrowserFilesToAttachments, removeLastInlineTokenAttachment,
  type ComposerAttachment, type ComposerCommandAttachment, type ComposerMentionAttachment
} from "../lib/composer-attachments";
import { useT } from "../lib/i18n";
import { isImeComposingKeyEvent, useImeSafeEnter } from "../lib/useImeSafeEnter";
import { hasVisibleBlockingOverlay } from "../lib/useFocusTrap";
import {
  isComposerTargetStillActive,
  setComposerAttachmentErrors,
  setComposerSubmitError,
  toComposerUiKey,
  useComposerUiState
} from "../lib/composer-ui-state";
import type { SessionSlice } from "../store/slices/types";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { ComposerAttachmentStrip, MessageAttachmentsList, extractFolderDisplayName } from "./composer/ComposerAttachments";
import { ComposerContextPopover, ComposerContextRingButton } from "./composer/ComposerContextMenu";
import { ComposerEnvBar, type ComposerEnvMenuKind, ComposerEnvPopovers } from "./composer/ComposerEnvControls";
import { ComposerFileSearchMenu } from "./composer/ComposerFileSearchMenu";
import { ComposerModelButton, ComposerModelMenu } from "./composer/ComposerModelControls";
import { ComposerPermissionButton, ComposerPermissionMenu } from "./composer/ComposerPermissionMenu";
import { ComposerAlertBanner } from "./composer/ComposerAlertBanner";
import { ComposerPlusButton, ComposerPlusMenu } from "./composer/ComposerPlusMenu";
import { isWorkspaceKnownUnavailable, queueMatchesProject, type QueueHold } from "../lib/prompt-queue";
import { ComposerQueueDock } from "./composer/ComposerQueueDock";
import { ComposerSlashMenu, filterSlashCommands, getBuiltinSlashCommands, mergeSlashCommands } from "./composer/ComposerSlashMenu";
import {
  applyComposerAttachmentResult,
  executeComposerSubmit,
  readSessionAttachments,
  submitComposerFromBox,
  type ComposerSubmitDeps
} from "./composer/composer-submit";
import {
  applyComposerClipboardPaste,
  applyTextareaRangeEdit,
  buildProgrammaticEditGuards,
  computeMentionInsertResult,
  computeTriggerSpliceResult,
  dispatchComposerKeyDown,
  restoreFocusAfterMenuEscape
} from "./composer/composer-input-helpers";
import { ComposerInlineTokens, matchQuickInlineToken } from "./composer/SlashCommandPill";
import { ComposerTtsButton, ComposerVoiceButton, ComposerVoiceErrorBanner, useVoiceDictation } from "./composer/ComposerVoiceControls";
import { subscribeFocusComposer } from "./files/editor-chat-link";

export { MessageAttachmentsList };
export { executeComposerSubmit, type ComposerSubmitDeps };

const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_REVIEW_COMMENTS: InlineReviewComment[] = [];

export interface ComposerBoxProps {
  sessionId?: string;
  mode?: "code" | "chat";
  showEnvBar?: boolean;
  placeholder?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSubmitted?: () => void;
  className?: string;
}

type PopoverKind = "plus" | "perm" | "model" | "context" | ComposerEnvMenuKind | null;

/** 桌面端底部指令与附件组合输入框（协调子组件与交互状态） */
export const ComposerBox: React.FC<ComposerBoxProps> = ({
  sessionId: sessionIdProp,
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
  const storePermissionMode = useDesktopStore((s) => s.permissionMode);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const queuedPromptsBySession = useDesktopStore((s) => s.queuedPromptsBySession);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);
  const reviewComments = useDesktopStore((s) => s.reviewComments);
  const reviewCommentsBySession = useDesktopStore((s) => s.reviewCommentsBySession);
  const storeComposerDraft = useDesktopStore((s) => s.composerDraft);
  const storeAttachments = useDesktopStore((s) => s.composerAttachments);
  const composerDraftsBySession = useDesktopStore((s) => s.composerDraftsBySession);
  const composerAttachmentsBySession = useDesktopStore((s) => s.composerAttachmentsBySession);
  const settings = useDesktopStore((s) => s.settings);
  const bootstrapping = useDesktopStore((s) => s.bootstrapping);
  const settingsOpen = useDesktopStore((s) => s.settingsOpen);
  const commandPaletteOpen = useDesktopStore((s) => s.commandPaletteOpen);
  const widthClass = getTranscriptWidthClass(settings.code.transcriptWidth);
  const midTurnSendMode: MidTurnSendMode = settings.code.midTurnSendMode ?? "queue";
  const t = useT(locale);

  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const setAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const updateQueuedPrompt = useDesktopStore((s) => s.updateQueuedPrompt);
  const removeQueuedPrompt = useDesktopStore((s) => s.removeQueuedPrompt);
  const steerQueuedPrompt = useDesktopStore((s) => s.steerQueuedPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const clearReviewComments = useDesktopStore((s) => s.clearReviewComments);

  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const composingRef = useRef(false);
  const suppressQuickTokenRef = useRef(false);
  const suppressTriggerDetectRef = useRef(false);

  const effectiveSessionId = sessionIdProp ?? activeSessionId;
  const livePropSessionIdRef = useRef(sessionIdProp);
  livePropSessionIdRef.current = sessionIdProp;
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);
  const focusOwnTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (isMountedRef.current && el && (!containerRef.current || containerRef.current.contains(el))) el.focus();
  }, [textareaRef]);
  const pendingFilePickSessionIdRef = useRef<string | null | undefined>(undefined);
  const composerUiKey = toComposerUiKey(effectiveSessionId);
  const isExternalSession = Boolean(sessionIdProp && sessionIdProp !== activeSessionId);
  useQuickEntryFocus(textareaRef, !isExternalSession);
  useEffect(
    () => subscribeFocusComposer(() => textareaRef.current, !isExternalSession, () => {
      const st = useDesktopStore.getState();
      return !st.settingsOpen && !st.commandPaletteOpen && !st.shortcutCheatsheetOpen && !st.projectModalOpen && (typeof document === "undefined" || !hasVisibleBlockingOverlay(document, '[role="dialog"]'));
    }),
    [isExternalSession, textareaRef]
  );
  const autoFocusedKeyRef = useRef<string | null>(null);
  const composerDraft =
    isExternalSession && effectiveSessionId
      ? composerDraftsBySession?.[effectiveSessionId] ?? ""
      : storeComposerDraft;
  const attachments =
    isExternalSession && effectiveSessionId
      ? composerAttachmentsBySession?.[effectiveSessionId] ?? EMPTY_ATTACHMENTS
      : storeAttachments;
  const inlineTokens = useMemo(
    () =>
      attachments.filter(
        (att): att is ComposerCommandAttachment | ComposerMentionAttachment =>
          att.kind === "command" || att.kind === "mention"
      ),
    [attachments]
  );
  const targetDraftSessionArg = isExternalSession ? effectiveSessionId ?? undefined : undefined;
  const updateDraft = (val: string) => setComposerDraft(val, targetDraftSessionArg);
  const updateAttachments: SessionSlice["setComposerAttachments"] = (updater) =>
    setAttachments(updater, targetDraftSessionArg);

  const activeSession = sessions.find((s) => s.id === effectiveSessionId) ?? null;
  const effectiveCwd = activeSession?.cwd || cwd;
  const activeMessages = useMemo(
    () => (effectiveSessionId ? messagesBySession[effectiveSessionId] ?? [] : []),
    [effectiveSessionId, messagesBySession]
  );
  const activeQueue = useMemo(
    () => (effectiveSessionId ? queuedPromptsBySession[effectiveSessionId] ?? [] : []),
    [effectiveSessionId, queuedPromptsBySession]
  );
  const isRunning = Boolean(activeSession?.isRunning);
  const hasMessages = activeMessages.length > 0;
  useEffect(() => {
    if (isExternalSession || bootstrapping || settingsOpen || commandPaletteOpen) return;
    const focusKey = `${effectiveSessionId ?? ""}:${hasMessages ? 1 : 0}`;
    if (autoFocusedKeyRef.current === focusKey) return;
    const raf = requestAnimationFrame(() => {
      const st = useDesktopStore.getState();
      const el = textareaRef.current;
      if (!el || st.settingsOpen || st.commandPaletteOpen || st.shortcutCheatsheetOpen || st.projectModalOpen || !containerRef.current?.offsetParent || hasVisibleBlockingOverlay(document, '[role="dialog"]')) return;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ae !== el && (ae.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.closest?.(".xterm"))) return;
      autoFocusedKeyRef.current = focusKey;
      el.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [isExternalSession, bootstrapping, effectiveSessionId, hasMessages, settingsOpen, commandPaletteOpen, textareaRef]);
  const activePermissionMode = isExternalSession
    ? (activeSession?.permissionMode ?? storePermissionMode)
    : storePermissionMode;
  const isZenActive = activePermissionMode === "zen";

  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const toggleMenu = useCallback((kind: Exclude<PopoverKind, null>) => {
    setOpenMenu((prev) => { menuTriggerRef.current = prev === kind || typeof document === "undefined" || !(document.activeElement instanceof HTMLElement) ? null : document.activeElement; return prev === kind ? null : kind; });
  }, []);
  const { submitError, attachmentErrors, submitting } = useComposerUiState(composerUiKey);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const isAborting = useIsSessionAborting(effectiveSessionId);
  const hold = useDesktopStore(s => effectiveSessionId ? s.queueHolds[effectiveSessionId] : undefined);
  const setQueueHold = useDesktopStore(s => s.setQueueHold);
  const moveQueuedPrompt = useDesktopStore(s => s.moveQueuedPrompt);
  const recovery = useDesktopStore(s => {
    if (!s.queueRecoveryEnabled || !effectiveSessionId) return undefined;
    return s.queueRecoveryFailed ? "saveFailed" : s.queueRecoveryStatus?.[effectiveSessionId] ?? "saving";
  });
  const approvalPending = useDesktopStore(s =>
    s.backgroundTasks?.pendingApprovals?.some(a => a.sessionId === effectiveSessionId && (!a.status || a.status === "pending")) ||
    s.approvals.some(a => (a.sessionId ?? s.activeSessionId) === effectiveSessionId && (!a.status || a.status === "pending"))
  );

  const voice = useVoiceDictation({ containerRef, textareaRef, locale, sessionId: targetDraftSessionArg });

  // @ Rust 模糊文件检索弹层与 / 斜杠命令弹层状态
  const [atState, setAtState] = useState<{ open: boolean; loading: boolean; start: number; end: number; query: string; matches: FileSearchMatch[]; elapsedMs: number; totalScanned: number; selectedIdx: number }>({
    open: false, loading: false, start: 0, end: 0, query: "", matches: [], elapsedMs: 0, totalScanned: 0, selectedIdx: 0
  });
  const [slashState, setSlashState] = useState<{ open: boolean; start: number; end: number; query: string; selectedIdx: number }>({
    open: false, start: 0, end: 0, query: "", selectedIdx: 0
  });

  const closeAllMenus = () => {
    setOpenMenu(null);
    setAtState((prev) => (prev.open || prev.loading ? { ...prev, open: false, loading: false } : prev));
    setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
  };

  // 点击外部区域时收起当前打开的弹层（含 @ 与 / 菜单）
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) closeAllMenus();
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  // 底部与 [+] 弹层打开时按 Escape 收起并把焦点归还给原触发按钮（若缺失则回退至输入框）
  useEffect(() => {
    if (!openMenu) return;
    const onEscape = (e: KeyboardEvent) => {
      if (settingsOpen || commandPaletteOpen || e.defaultPrevented || isImeComposingKeyEvent(e) || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const trigger = menuTriggerRef.current;
      menuTriggerRef.current = null;
      setOpenMenu(null);
      window.requestAnimationFrame(() => restoreFocusAfterMenuEscape(trigger, containerRef.current, textareaRef.current, focusOwnTextarea));
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [openMenu, settingsOpen, commandPaletteOpen, focusOwnTextarea, containerRef, textareaRef]);

  // 全局 Ctrl+U / Cmd+U 文件与图片选择快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || commandPaletteOpen) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        if (!containerRef.current || containerRef.current.offsetParent === null) return;
        if (isExternalSession && !containerRef.current.contains(document.activeElement)) return;
        e.preventDefault();
        setOpenMenu(null);
        pendingFilePickSessionIdRef.current = effectiveSessionId;
        fileInputRef.current?.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen, commandPaletteOpen, isExternalSession, effectiveSessionId]);

  // 输入框内容变更时自适应高度（空草稿短路锁定 32px，随视口高度按比例收紧上限以免小窗顶飞底部控件）
  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!composerDraft) {
      el.style.height = "32px";
      return;
    }
    el.style.height = "auto";
    const viewportCap =
      typeof window !== "undefined" && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? Math.min(200, Math.max(84, Math.floor(window.innerHeight * 0.16)))
        : 200;
    const nextHeight = Math.min(Math.max(el.scrollHeight, 32), viewportCap);
    el.style.height = `${nextHeight}px`;
  }, [composerDraft, textareaRef]);

  useEffect(() => {
    syncTextareaHeight();
  }, [syncTextareaHeight]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("resize", syncTextareaHeight);
    return () => window.removeEventListener("resize", syncTextareaHeight);
  }, [syncTextareaHeight]);

  const allCommands = useMemo(
    () => mergeSlashCommands(getBuiltinSlashCommands(locale), slashCommands),
    [locale, slashCommands]
  );

  const filteredCommands = useMemo(
    () => (slashState.open ? filterSlashCommands(allCommands, slashState.query) : []),
    [allCommands, slashState.open, slashState.query]
  );

  const fetchedCommandsCwdRef = useRef<string | null>(null);
  // 首屏/切换模式竞态导致扩展命令未就绪时，打开斜杠菜单按当前工作区懒补拉一次
  useEffect(() => {
    if (!slashState.open || slashCommands.length > 0 || !effectiveCwd) return;
    if (fetchedCommandsCwdRef.current === effectiveCwd) return;
    const api = getDesktopClient();
    if (typeof api.commandsList !== "function") return;
    fetchedCommandsCwdRef.current = effectiveCwd;
    let cancelled = false;
    void api
      .commandsList({ cwd: effectiveCwd })
      .then((cmds) => {
        if (!cancelled && Array.isArray(cmds) && cmds.length > 0 && useDesktopStore.getState().cwd === effectiveCwd) {
          useDesktopStore.setState({ slashCommands: cmds });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [slashState.open, slashCommands.length, effectiveCwd]);

  // @ 检索词变更时防抖调用 Rust fs.search
  useEffect(() => {
    if (!atState.open || !effectiveCwd) {
      setAtState((prev) => (prev.loading ? { ...prev, loading: false } : prev));
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void getDesktopClient()
        .fsSearch({ root: effectiveCwd, query: atState.query, limit: 10 })
        .then((res) => {
          if (cancelled) return;
          setAtState((prev) => ({
            ...prev, loading: false, matches: res.matches, elapsedMs: res.elapsedMs,
            totalScanned: res.totalScanned, selectedIdx: 0
          }));
        })
        .catch(() => {
          if (!cancelled) setAtState((prev) => ({ ...prev, loading: false }));
        });
    }, 35);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [atState.open, atState.query, effectiveCwd]);

  const detectTriggers = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const atMatch = /(^|\s)@([^\s@]*)$/.exec(before);
    if (atMatch) {
      const query = atMatch[2] ?? "";
      const start = cursor - query.length - 1;
      setAtState((prev) => {
        const sameQuery = prev.open && prev.query === query;
        return {
          ...prev, open: true, start, end: cursor, query,
          loading: Boolean(effectiveCwd) && (!sameQuery || prev.loading),
          matches: sameQuery ? prev.matches : []
        };
      });
      setSlashState((prev) => ({ ...prev, open: false }));
      return;
    }

    const slashMatch = /(^|\s)\/([a-zA-Z0-9_.:-]*)$/.exec(before);
    if (slashMatch) {
      const query = slashMatch[2] ?? "";
      const start = cursor - query.length - 1;
      setSlashState({ open: true, start, end: cursor, query, selectedIdx: 0 });
      setAtState((prev) => (prev.open || prev.loading ? { ...prev, open: false, loading: false } : prev));
      return;
    }

    setAtState((prev) => (prev.open || prev.loading ? { ...prev, open: false, loading: false } : prev));
    setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
  };

  const spliceTriggerRange = (
    start: number,
    end: number,
    updater: (prev: ComposerAttachment[]) => ComposerAttachment[]
  ) => {
    const edit = computeTriggerSpliceResult(composerDraft, start, end);
    updateAttachments(updater);
    applyTextareaRangeEdit(textareaRef.current, edit, {
      updateDraft,
      ...buildProgrammaticEditGuards(suppressQuickTokenRef, suppressTriggerDetectRef)
    });
  };

  const applyAtMatch = (relPath: string) => {
    const el = textareaRef.current;
    const edit = computeMentionInsertResult({
      draft: composerDraft, triggerStart: atState.start, triggerEnd: atState.end, relPath,
      selectionStart: el?.selectionStart ?? null, selectionEnd: el?.selectionEnd ?? null
    });
    setAtState((prev) => ({ ...prev, open: false, loading: false }));
    applyTextareaRangeEdit(el, edit, {
      updateDraft,
      ...buildProgrammaticEditGuards(suppressQuickTokenRef, suppressTriggerDetectRef)
    });
  };

  const applySlashCommand = (cmdName: string) => {
    setSlashState({ open: false, start: 0, end: 0, query: "", selectedIdx: 0 });
    spliceTriggerRange(slashState.start, slashState.end, (prev) => appendCommandAttachment(prev, cmdName));
  };

  const triggerInsertSlash = () => {
    const el = textareaRef.current;
    const trimmedEnd = composerDraft.replace(/[ \t]+$/, "");
    const next = trimmedEnd.length === 0 ? "/" : `${trimmedEnd} /`;
    const start = next.length - 1;
    updateDraft(next);
    setOpenMenu(null);
    setSlashState({ open: true, start, end: next.length, query: "", selectedIdx: 0 });
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => {
      if (!isMountedRef.current || !el || (containerRef.current && !containerRef.current.contains(el))) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
  };

  const applyAttachmentResult = (res: { added: ComposerAttachment[]; errors: string[] }, originId: string | null) =>
    applyComposerAttachmentResult({
      res, originId, getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => livePropSessionIdRef.current,
      isMounted: () => isMountedRef.current, focusTextarea: focusOwnTextarea
    });

  const ingestFiles = async (fileList: File[], explicitOriginId?: string | null) => {
    if (fileList.length === 0) return;
    const originId = explicitOriginId !== undefined ? explicitOriginId : effectiveSessionId;
    const client = getDesktopClient();
    const res = await readBrowserFilesToAttachments(
      fileList,
      readSessionAttachments(useDesktopStore.getState(), originId),
      locale,
      { resolveFilePath: (file) => client.getPathForFile?.(file) ?? null }
    );
    applyAttachmentResult(res, originId);
  };

  const addFolderByPath = (rawPath: string, explicitSessionId?: string | null) => {
    const originId = explicitSessionId !== undefined ? explicitSessionId : effectiveSessionId;
    const res = appendFolderAttachments(
      readSessionAttachments(useDesktopStore.getState(), originId),
      [rawPath],
      locale,
      extractFolderDisplayName
    );
    if (isComposerTargetStillActive(useDesktopStore.getState(), originId, livePropSessionIdRef.current, isMountedRef.current)) {
      setOpenMenu(null);
    }
    applyAttachmentResult(res, originId);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) =>
    applyComposerClipboardPaste({
      clipboardData: e.clipboardData, preventDefault: () => e.preventDefault(),
      isSupportedImage: isSupportedImageMime, ingestFiles: (files) => { void ingestFiles(files); },
      el: textareaRef.current ?? e.currentTarget, draft: composerDraft, updateDraft, detectTriggers, suppressQuickTokenRef
    });

  const handleSubmit = (forceSteer = false) =>
    submitComposerFromBox({
      mode, locale, sessionIdProp, fallbackSessionId: activeSessionId,
      fallbackMidTurnSendMode: midTurnSendMode, fallbackMessagesCount: activeMessages.length,
      forceSteer, getLiveState: () => useDesktopStore.getState(),
      getCurrentPropSessionId: () => livePropSessionIdRef.current,
      isMounted: () => isMountedRef.current, closeMenus: closeAllMenus, onSubmitted
    });

  const composerIme = useImeSafeEnter<HTMLTextAreaElement>({
    allowShiftEnter: true,
    onEnter: (e) => {
      void handleSubmit(Boolean(isRunning && (e.ctrlKey || e.metaKey)));
    }
  });

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    dispatchComposerKeyDown({
      event: e,
      isComposing: composingRef.current,
      atMenu: {
        open: atState.open,
        items: atState.matches,
        selectedIdx: atState.selectedIdx,
        blockEmptyEnter: atState.loading,
        setSelectedIdx: (fn) => setAtState((prev) => ({ ...prev, selectedIdx: fn(prev.selectedIdx) })),
        onSelect: (item) => applyAtMatch(item.relPath),
        onClose: () => setAtState((prev) => ({ ...prev, open: false, loading: false }))
      },
      slashMenu: {
        open: slashState.open,
        items: filteredCommands,
        selectedIdx: slashState.selectedIdx,
        setSelectedIdx: (fn) => setSlashState((prev) => ({ ...prev, selectedIdx: fn(prev.selectedIdx) })),
        onSelect: (item) => applySlashCommand(item.name),
        onClose: () => setSlashState((prev) => ({ ...prev, open: false }))
      },
      inlineTokensCount: inlineTokens.length,
      onRemoveLastInlineToken: () => updateAttachments((prev) => removeLastInlineTokenAttachment(prev)),
      onImeKeyDown: (ev) => composerIme.handleKeyDown(ev as React.KeyboardEvent<HTMLTextAreaElement>)
    });
  };

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const contextUsage = useMemo(
    () => estimateSessionContextUsage({
      messages: activeMessages,
      globalInstructions: settings.profile.globalInstructions,
      coworkInstructions: "",
      draft: composerDraft,
      attachments,
      contextWindow: activeModelObj?.contextWindow
    }),
    [activeMessages, settings.profile.globalInstructions, composerDraft, attachments, activeModelObj?.contextWindow]
  );

  const activeComments =
    mode === "chat"
      ? EMPTY_REVIEW_COMMENTS
      : isExternalSession && effectiveSessionId
        ? reviewCommentsBySession?.[effectiveSessionId] ?? EMPTY_REVIEW_COMMENTS
        : reviewComments;
  const canSubmit = Boolean(
    composerDraft.trim() || activeComments.length > 0 || attachments.length > 0
  );
  const activeEnvMenu: ComposerEnvMenuKind | null =
    openMenu === "env" || openMenu === "dir" || openMenu === "branch" ? openMenu : null;

  const handleDropFiles = (e: React.DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    const hasFiles = (e.dataTransfer?.files?.length ?? 0) > 0 || Array.from(e.dataTransfer?.items ?? []).some((i) => i.kind === "file");
    if (!hasFiles) return;
    e.preventDefault();
    const originId = effectiveSessionId;
    const client = getDesktopClient();
    void ingestDroppedDataTransfer(
      e.dataTransfer,
      readSessionAttachments(useDesktopStore.getState(), originId),
      locale,
      {
        resolveFilePath: (f) => client.getPathForFile?.(f) ?? null,
        resolveFolderName: extractFolderDisplayName
      }
    ).then((res) => applyAttachmentResult(res, originId));
  };

  return (
    <div ref={containerRef} data-testid="composer-root" data-composer-root="true" className={`@container relative mx-auto w-full ${widthClass} ${className}`}>
      <input ref={fileInputRef} type="file" multiple className="hidden" onChange={(e) => {
        const selected = Array.from(e.target.files ?? []);
        e.target.value = "";
        const pickedForSession = pendingFilePickSessionIdRef.current;
        pendingFilePickSessionIdRef.current = undefined;
        void ingestFiles(selected, pickedForSession);
      }} />

      <ComposerAlertBanner kind="permission" message={permissionNotice} onDismiss={clearPermissionNotice} />
      <ComposerAlertBanner kind="submit" message={submitError === permissionNotice ? null : submitError} onDismiss={() => setComposerSubmitError(composerUiKey, null)} />

      <ComposerQueueDock
        key={effectiveSessionId}
        hold={(() => {
          const targetUnavailable = Boolean(
            activeSession?.cwd &&
              isWorkspaceKnownUnavailable(useDesktopStore.getState().registeredProjects, activeSession.cwd)
          );
          if (hold === "unavailable" || targetUnavailable) return "unavailable" satisfies QueueHold;
          return queueMatchesProject(activeQueue, activeSession?.cwd) ? hold : "moved";
        })()}
        isAborting={isAborting} approvalPending={approvalPending} recovery={recovery} targetCwd={activeSession?.cwd}
        targetCwdAvailable={Boolean(
          activeSession?.cwd &&
            !isWorkspaceKnownUnavailable(useDesktopStore.getState().registeredProjects, activeSession.cwd) &&
            hold !== "unavailable"
        )}
        onRebind={() => activeSession ? useDesktopStore.getState().rebindQueuedPromptsToCwd(activeSession.id, activeSession.cwd) : Promise.resolve(false)}
        onDiscard={() => effectiveSessionId && useDesktopStore.getState().discardQueuedPrompts(effectiveSessionId)}
        onHold={(reason) => effectiveSessionId && setQueueHold(effectiveSessionId, reason)}
        onMove={(id, direction) => effectiveSessionId && moveQueuedPrompt(effectiveSessionId, id, direction)}
        sessionId={effectiveSessionId} items={activeQueue} isRunning={isRunning} locale={locale}
        onSteer={(id) => effectiveSessionId && void steerQueuedPrompt(effectiveSessionId, id)}
        onUpdate={(id, nextText) => effectiveSessionId && updateQueuedPrompt(effectiveSessionId, id, nextText)}
        onRemove={(id) => effectiveSessionId && removeQueuedPrompt(effectiveSessionId, id)}
      />

      {/* 弹层锚点包裹层，确保所有向上弹层位于输入卡片上方且不遮挡输入 */}
      <div className="relative">
        <ComposerFileSearchMenu open={atState.open} query={atState.query} matches={atState.matches} elapsedMs={atState.elapsedMs} selectedIdx={atState.selectedIdx} locale={locale} loading={atState.loading} onSelectMatch={applyAtMatch} />
        <ComposerSlashMenu open={slashState.open} commands={filteredCommands} selectedIdx={slashState.selectedIdx} locale={locale} query={slashState.query} totalCount={allCommands.length} onSelectCommand={applySlashCommand} />

        <div
          data-testid="composer-card"
          role="group"
          aria-label={t("chatTools.composer")}
          aria-keyshortcuts="Control+U Meta+U"
          // Process file drops before a nested textarea can insert a local path.
          onDragEnterCapture={(e) => { if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); dragDepthRef.current += 1; setIsDraggingFiles(true); } }}
          onDragOverCapture={(e) => { if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
          onDragLeaveCapture={() => { dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setIsDraggingFiles(false); }}
          onDropCapture={handleDropFiles}
          className={`relative mx-auto w-full min-w-0 overflow-hidden ${widthClass} rounded-2xl border bg-[var(--bg-input)] transition-colors ${
            isDraggingFiles
              ? "border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)]"
              : isZenActive
                ? "border-[var(--status-danger)]/55 ring-1 ring-[var(--status-danger)]/20 focus-within:border-[var(--status-danger)]"
                : "border-[var(--border-strong)] focus-within:border-[var(--border-focus)]"
          }`}
        >
          <ComposerAttachmentStrip
            attachments={attachments}
            activeComments={activeComments}
            locale={locale}
            onRemoveAttachment={(id) => updateAttachments((prev) => prev.filter((item) => item.id !== id))}
            onRemoveReviewComment={(id) => removeReviewComment(id, targetDraftSessionArg)}
            onClearReviewComments={() => clearReviewComments(targetDraftSessionArg)}
          />

          <div className="flex items-end gap-1.5 px-2 py-1.5">
            <ComposerPlusButton isOpen={openMenu === "plus"} onToggle={() => toggleMenu("plus")} />

            <div className="flex max-h-[min(19vh,220px)] min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-y-auto overscroll-contain">
              <ComposerInlineTokens
                tokens={inlineTokens}
                locale={locale}
                onRemove={(id) => updateAttachments((prev) => prev.filter((item) => item.id !== id))}
              />
              <textarea
                ref={textareaRef}
                data-testid="composer-textarea"
                aria-label={placeholder || t("composerPlaceholder")}
                rows={1}
                value={composerDraft}
                onChange={(e) => {
                  const val = e.target.value;
                  if (submitError) setComposerSubmitError(composerUiKey, null);
                  if (!suppressQuickTokenRef.current) {
                    const quickToken = matchQuickInlineToken(val, allCommands);
                    if (quickToken) {
                      updateAttachments((prev) =>
                        quickToken.kind === "command"
                          ? appendCommandAttachment(prev, quickToken.value)
                          : appendMentionAttachment(prev, quickToken.value)
                      );
                      updateDraft("");
                      setSlashState((prev) => ({ ...prev, open: false }));
                      setAtState((prev) => ({ ...prev, open: false }));
                      return;
                    }
                  }
                  updateDraft(val);
                  if (!suppressTriggerDetectRef.current) {
                    detectTriggers(val, e.target.selectionStart ?? val.length);
                  }
                }}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false;
                  if (!suppressTriggerDetectRef.current) {
                    detectTriggers(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                  }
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
                style={inlineTokens.length > 0 ? { minWidth: "120px" } : undefined}
                className={`max-h-[min(16vh,200px)] min-h-[32px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-[22px] text-[var(--text-primary)] placeholder:truncate placeholder:text-[var(--text-muted)] outline-none ${
                  composerDraft ? "overflow-y-auto" : "overflow-hidden"
                }`}
              />
            </div>

            <ComposerTtsButton locale={locale} />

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
                    disabled={submitting && midTurnSendMode !== "queue"}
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
                  onClick={() => void abortAgent(effectiveSessionId ?? undefined)}
                  disabled={isAborting}
                  title={isAborting ? t("activity.stopping") : t("stop")}
                  aria-label={isAborting ? t("activity.stopping") : t("stop")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <EqIcon name="stop" size={14} className="h-3.5 w-3.5" />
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

        <ComposerPlusMenu isOpen={openMenu === "plus"} sessionId={effectiveSessionId} onClose={() => setOpenMenu(null)} onPickFiles={() => { pendingFilePickSessionIdRef.current = effectiveSessionId; fileInputRef.current?.click(); }} onAddFolderPath={addFolderByPath} onTriggerSlash={triggerInsertSlash} />
        <ComposerEnvPopovers showEnvBar={showEnvBar} activeMenu={activeEnvMenu} onClose={() => setOpenMenu(null)} />
        <ComposerModelMenu open={openMenu === "model"} sessionId={targetDraftSessionArg} onClose={() => setOpenMenu(null)} />
        <ComposerPermissionMenu open={openMenu === "perm"} sessionId={targetDraftSessionArg} permissionMode={activePermissionMode} onClose={() => setOpenMenu(null)} />
        <ComposerContextPopover open={openMenu === "context"} sessionId={targetDraftSessionArg} mode={mode} contextUsage={contextUsage} hasMessages={hasMessages} isRunning={isRunning} onClose={() => setOpenMenu(null)} />
      </div>

      <ComposerVoiceErrorBanner voiceError={voice.voiceError} locale={locale} onOpenSettings={voice.openVoiceSettings} onDismiss={voice.clearVoiceError} />

      <ComposerAlertBanner kind="attachment" message={attachmentErrors[0]} onDismiss={() => setComposerAttachmentErrors(composerUiKey, [])} />

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[12px]">
        <ComposerEnvBar showEnvBar={showEnvBar} onToggleMenu={(menu) => toggleMenu(menu)} />
        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          <ComposerModelButton sessionId={targetDraftSessionArg} isOpen={openMenu === "model"} onToggle={() => toggleMenu("model")} />
          <ComposerPermissionButton permissionMode={activePermissionMode} isOpen={openMenu === "perm"} onToggle={() => toggleMenu("perm")} />
          <ComposerContextRingButton contextUsage={contextUsage} locale={locale} onToggle={() => toggleMenu("context")} />
        </div>
      </div>

      {activeMessages.length === 0 && !isRunning && !composerDraft && !attachments.length && !activeComments.length && (
        <StarterActions mode={mode} onChoose={(text) => {
          updateDraft(text);
          requestAnimationFrame(focusOwnTextarea);
        }} />
      )}
    </div>
  );
};
