import { StarterActions } from "./composer/StarterActions";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, ListPlus, Square } from "lucide-react";
import { COWORK_ENABLED, type FileSearchMatch, type MidTurnSendMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { useQuickEntryFocus } from "../hooks/useQuickEntryFocus";
import { getDesktopClient } from "../lib/client";
import {
  appendCommandAttachment, appendFolderAttachments, appendMentionAttachment, estimateSessionContextUsage,
  ingestDroppedDataTransfer, isSupportedImageMime, readBrowserFilesToAttachments, removeLastInlineTokenAttachment,
  type ComposerAttachment, type ComposerCommandAttachment, type ComposerMentionAttachment
} from "../lib/composer-attachments";
import { useT } from "../lib/i18n";
import { createSidebarWorkspaceFilter } from "../lib/sidebar-projects";
import { resolveSwarmCwd } from "../lib/swarm-sessions";
import { isImeComposingKeyEvent, useImeSafeEnter } from "../lib/useImeSafeEnter";
import { hasVisibleBlockingOverlay } from "../lib/useFocusTrap";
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
import { queueMatchesProject } from "../lib/prompt-queue";
import { ComposerQueueDock } from "./composer/ComposerQueueDock";
import { ComposerSlashMenu, filterSlashCommands, getBuiltinSlashCommands, mergeSlashCommands } from "./composer/ComposerSlashMenu";
import { executeComposerSubmit, resolveComposerLiveSubmit, type ComposerSubmitDeps } from "./composer/composer-submit";
import { ComposerInlineTokens, matchQuickInlineToken } from "./composer/SlashCommandPill";
import { ComposerTtsButton, ComposerVoiceButton, ComposerVoiceErrorBanner, useVoiceDictation } from "./composer/ComposerVoiceControls";

export { MessageAttachmentsList };
export { executeComposerSubmit, type ComposerSubmitDeps };

const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];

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
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const enqueuePrompt = useDesktopStore((s) => s.enqueuePrompt);
  const updateQueuedPrompt = useDesktopStore((s) => s.updateQueuedPrompt);
  const removeQueuedPrompt = useDesktopStore((s) => s.removeQueuedPrompt);
  const steerQueuedPrompt = useDesktopStore((s) => s.steerQueuedPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const openSideChatWithQuote = useDesktopStore((s) => s.openSideChatWithQuote);
  const askSideChat = useDesktopStore((s) => s.askSideChat);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const clearReviewComments = useDesktopStore((s) => s.clearReviewComments);

  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const effectiveSessionId = sessionIdProp ?? activeSessionId;
  const isExternalSession = Boolean(sessionIdProp && sessionIdProp !== activeSessionId);
  useQuickEntryFocus(textareaRef, !isExternalSession);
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
  const [attachmentErrors, setAttachmentErrors] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const submittingRef = useRef(false);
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

  // 底部与 [+] 弹层打开时按 Escape 收起并把焦点还回输入框
  useEffect(() => {
    if (!openMenu) return;
    const onEscape = (e: KeyboardEvent) => {
      if (settingsOpen || commandPaletteOpen || e.defaultPrevented || isImeComposingKeyEvent(e)) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpenMenu(null);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [openMenu, settingsOpen, commandPaletteOpen, textareaRef]);

  // 全局 Ctrl+U / Cmd+U 文件与图片选择快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || commandPaletteOpen) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        if (!containerRef.current || containerRef.current.offsetParent === null) return;
        if (isExternalSession && !containerRef.current.contains(document.activeElement)) return;
        e.preventDefault();
        setOpenMenu(null);
        fileInputRef.current?.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen, commandPaletteOpen, isExternalSession]);

  // 输入框内容变更时自适应高度（空草稿短路锁定 32px，避免窄分屏长 placeholder 折行撑高 20px）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!composerDraft) {
      el.style.height = "32px";
      return;
    }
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
        if (!cancelled && Array.isArray(cmds) && cmds.length > 0) {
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
    const before = composerDraft.slice(0, start).replace(/[ \t]+$/, "");
    const after = composerDraft.slice(end).replace(/^[ \t]+/, "");
    updateAttachments(updater);
    updateDraft(before && after ? `${before} ${after}` : `${before}${after}`);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applyAtMatch = (relPath: string) => {
    setAtState((prev) => ({ ...prev, open: false, loading: false }));
    spliceTriggerRange(atState.start, atState.end, (prev) => appendMentionAttachment(prev, relPath));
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
      el?.focus();
      el?.setSelectionRange(next.length, next.length);
    });
  };

  const readLiveAttachments = () => {
    const st = useDesktopStore.getState();
    return targetDraftSessionArg ? st.composerAttachmentsBySession?.[targetDraftSessionArg] ?? EMPTY_ATTACHMENTS : st.composerAttachments;
  };

  const applyAttachmentResult = (res: { added: ComposerAttachment[]; errors: string[] }) => {
    if (res.added.length > 0) {
      updateAttachments((prev) => {
        const ids = new Set(prev.map((a) => a.id));
        return [...prev, ...res.added.filter((a) => !ids.has(a.id))];
      });
    }
    setAttachmentErrors(res.errors.length > 0 ? res.errors : []);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const ingestFiles = async (fileList: File[]) => {
    if (fileList.length === 0) return;
    const client = getDesktopClient();
    applyAttachmentResult(await readBrowserFilesToAttachments(fileList, readLiveAttachments(), locale, {
      resolveFilePath: (file) => client.getPathForFile?.(file) ?? null
    }));
  };

  const addFolderByPath = (rawPath: string) => {
    const res = appendFolderAttachments(readLiveAttachments(), [rawPath], locale, extractFolderDisplayName);
    setOpenMenu(null);
    applyAttachmentResult(res);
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
    const snap = resolveComposerLiveSubmit(() => useDesktopStore.getState(), {
      sessionIdProp,
      fallbackSessionId: activeSessionId,
      fallbackMidTurnSendMode: midTurnSendMode,
      fallbackMessagesCount: activeMessages.length,
      forceSteer
    });
    if (submittingRef.current && !snap.isQueueEligible) return;
    if (mode === "code" && !snap.liveSessionId) {
      const state = useDesktopStore.getState();
      if (!createSidebarWorkspaceFilter(state.registeredProjects, state.worktrees)(state.cwd)) {
        state.setProjectModalOpen(true);
        return;
      }
    }
    if (!snap.isQueueEligible) {
      submittingRef.current = true;
      setSubmitting(true);
    }
    try {
      await executeComposerSubmit({
        mode, locale, isRunning: snap.liveIsRunning, midTurnSendMode: snap.liveMidTurnMode, forceSteer,
        activeSessionId: snap.liveSessionId, targetSessionId: snap.liveTargetArg,
        activeMessagesCount: snap.liveMessagesCount,
        composerDraft: snap.readLiveDraft(), attachments: snap.readLiveAtts(),
        reviewCommentsCount: snap.liveState.reviewComments.length, reviewComments: snap.liveState.reviewComments,
        readComposerDraft: snap.readLiveDraft, readAttachments: snap.readLiveAtts,
        setComposerDraft: (val) => setComposerDraft(val, snap.liveTargetArg),
        setAttachments: (upd) => setAttachments(upd, snap.liveTargetArg),
        setAttachmentErrors, setSubmitError, closeMenus: closeAllMenus,
        sendPrompt, enqueuePrompt, compactSession, setPermissionMode,
        openSideChatWithQuote, askSideChat,
        openSwarmPane: () => { const st = useDesktopStore.getState(); st.setTopMode("code"); st.openPane("swarm"); void st.loadSwarmsList(resolveSwarmCwd(st)); },
        readPermissionNotice: () => useDesktopStore.getState().permissionNotice,
        onSubmitted
      });
    } finally {
      if (!snap.isQueueEligible) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const composerIme = useImeSafeEnter<HTMLTextAreaElement>({
    allowShiftEnter: true,
    onEnter: (e) => {
      void handleSubmit(Boolean(isRunning && (e.ctrlKey || e.metaKey)));
    }
  });

  const handlePopupKeyDown = <T,>(
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    items: readonly T[],
    selectedIdx: number,
    setSelectedIdx: (updater: (prevIdx: number) => number) => void,
    onSelect: (item: T) => void,
    onClose: () => void,
    blockEmptyEnter = false
  ): boolean => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return true;
    }
    if ((e.key === "Enter" || e.key === "Tab") && items.length === 0) {
      if (!blockEmptyEnter) return false;
      e.preventDefault();
      return true;
    }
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
        () => setAtState((prev) => ({ ...prev, open: false, loading: false })),
        atState.loading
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

    if (
      e.key === "Backspace" &&
      !slashState.open &&
      !atState.open &&
      inlineTokens.length > 0 &&
      e.currentTarget.selectionStart === 0 &&
      e.currentTarget.selectionEnd === 0
    ) {
      e.preventDefault();
      updateAttachments((prev) => removeLastInlineTokenAttachment(prev));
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
      coworkInstructions: COWORK_ENABLED ? settings.cowork.globalInstructions : "",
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

  const handleDropFiles = (e: React.DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    const hasFiles = (e.dataTransfer?.files?.length ?? 0) > 0 || Array.from(e.dataTransfer?.items ?? []).some((i) => i.kind === "file");
    if (!hasFiles) return;
    e.preventDefault();
    const client = getDesktopClient();
    void ingestDroppedDataTransfer(e.dataTransfer, readLiveAttachments(), locale, {
      resolveFilePath: (f) => client.getPathForFile?.(f) ?? null,
      resolveFolderName: extractFolderDisplayName
    }).then(applyAttachmentResult);
  };

  return (
    <div ref={containerRef} data-testid="composer-root" data-composer-root="true" className={`@container relative mx-auto w-full ${widthClass} ${className}`}>
      <input ref={fileInputRef} type="file" multiple className="hidden" onChange={(e) => {
        const selected = Array.from(e.target.files ?? []);
        e.target.value = "";
        void ingestFiles(selected);
      }} />

      <ComposerAlertBanner kind="permission" message={permissionNotice} onDismiss={clearPermissionNotice} />
      <ComposerAlertBanner kind="submit" message={submitError === permissionNotice ? null : submitError} onDismiss={() => setSubmitError(null)} />

      <ComposerQueueDock
        key={effectiveSessionId} hold={queueMatchesProject(activeQueue, activeSession?.cwd) ? hold : "moved"}
        isAborting={isAborting} approvalPending={approvalPending} recovery={recovery} targetCwd={activeSession?.cwd}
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
            onRemoveReviewComment={removeReviewComment}
            onClearReviewComments={clearReviewComments}
          />

          <div className="flex items-end gap-1.5 px-2 py-1.5">
            <ComposerPlusButton
              isOpen={openMenu === "plus"}
              onToggle={() => setOpenMenu(openMenu === "plus" ? null : "plus")}
            />

            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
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
                  if (submitError) setSubmitError(null);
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
                  updateDraft(val);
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
                style={inlineTokens.length > 0 ? { minWidth: "120px" } : undefined}
                className={`max-h-[200px] min-h-[32px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-[22px] text-[var(--text-primary)] placeholder:truncate placeholder:text-[var(--text-muted)] outline-none ${
                  composerDraft ? "" : "overflow-hidden"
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

        <ComposerPlusMenu isOpen={openMenu === "plus"} onClose={() => setOpenMenu(null)} onPickFiles={() => fileInputRef.current?.click()} onAddFolderPath={addFolderByPath} onTriggerSlash={triggerInsertSlash} />
        <ComposerEnvPopovers showEnvBar={showEnvBar} activeMenu={activeEnvMenu} onClose={() => setOpenMenu(null)} />
        <ComposerModelMenu open={openMenu === "model"} onClose={() => setOpenMenu(null)} />
        <ComposerPermissionMenu open={openMenu === "perm"} onClose={() => setOpenMenu(null)} />
        <ComposerContextPopover open={openMenu === "context"} sessionId={targetDraftSessionArg} mode={mode} contextUsage={contextUsage} hasMessages={hasMessages} isRunning={isRunning} onClose={() => setOpenMenu(null)} />
      </div>

      <ComposerVoiceErrorBanner voiceError={voice.voiceError} locale={locale} onOpenSettings={voice.openVoiceSettings} onDismiss={voice.clearVoiceError} />

      <ComposerAlertBanner kind="attachment" message={attachmentErrors[0]} onDismiss={() => setAttachmentErrors([])} />

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[12px]">
        <ComposerEnvBar showEnvBar={showEnvBar} onToggleMenu={(menu) => setOpenMenu(openMenu === menu ? null : menu)} />
        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          <ComposerModelButton onToggle={() => setOpenMenu(openMenu === "model" ? null : "model")} />
          <ComposerPermissionButton onToggle={() => setOpenMenu(openMenu === "perm" ? null : "perm")} />
          <ComposerContextRingButton contextUsage={contextUsage} locale={locale} onToggle={() => setOpenMenu(openMenu === "context" ? null : "context")} />
        </div>
      </div>

      {activeMessages.length === 0 && !isRunning && !composerDraft && !attachments.length && !activeComments.length && (
        <StarterActions mode={mode} onChoose={(text) => {
          updateDraft(text);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }} />
      )}
    </div>
  );
};
