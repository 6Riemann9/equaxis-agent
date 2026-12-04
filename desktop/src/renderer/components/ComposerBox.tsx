import React, { useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, Square, X } from "lucide-react";
import type { FileSearchMatch } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import {
  estimateSessionContextUsage,
  extractPromptImages,
  formatAttachmentPromptPrefix,
  isSupportedImageMime,
  readBrowserFilesToAttachments,
  toChatMessageAttachments
} from "../lib/composer-attachments";
import { translate } from "../lib/i18n";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import {
  ComposerAttachmentStrip,
  MessageAttachmentsList,
  extractFolderDisplayName
} from "./composer/ComposerAttachments";
import {
  ComposerContextPopover,
  ComposerContextRingButton
} from "./composer/ComposerContextMenu";
import {
  ComposerEnvBar,
  type ComposerEnvMenuKind,
  ComposerEnvPopovers
} from "./composer/ComposerEnvControls";
import { ComposerFileSearchMenu } from "./composer/ComposerFileSearchMenu";
import { ComposerModelButton, ComposerModelMenu } from "./composer/ComposerModelControls";
import {
  ComposerPermissionButton,
  ComposerPermissionMenu
} from "./composer/ComposerPermissionMenu";
import { ComposerPlusMenu } from "./composer/ComposerPlusMenu";
import {
  ComposerSlashMenu,
  filterSlashCommands,
  getBuiltinSlashCommands,
  mergeSlashCommands
} from "./composer/ComposerSlashMenu";
import {
  ComposerVoiceButton,
  ComposerVoiceErrorBanner,
  useVoiceDictation
} from "./composer/ComposerVoiceControls";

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
  const isZh = locale === "zh";

  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const setAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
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
  const isRunning = Boolean(activeSession?.isRunning);

  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [attachmentErrors, setAttachmentErrors] = useState<string[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const voice = useVoiceDictation({ containerRef, textareaRef, isZh });

  // @ Rust 模糊文件检索弹层状态
  const [atState, setAtState] = useState<{
    open: boolean;
    start: number;
    end: number;
    query: string;
    matches: FileSearchMatch[];
    elapsedMs: number;
    totalScanned: number;
    selectedIdx: number;
  }>({
    open: false,
    start: 0,
    end: 0,
    query: "",
    matches: [],
    elapsedMs: 0,
    totalScanned: 0,
    selectedIdx: 0
  });

  // / 斜杠命令弹层状态
  const [slashState, setSlashState] = useState<{
    open: boolean;
    query: string;
    selectedIdx: number;
  }>({
    open: false,
    query: "",
    selectedIdx: 0
  });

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
    () => mergeSlashCommands(getBuiltinSlashCommands(isZh), slashCommands),
    [isZh, slashCommands]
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
      setSlashState({
        open: true,
        query: slashMatch[1] ?? "",
        selectedIdx: 0
      });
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

  const handleSubmit = async () => {
    const text = composerDraft.trim();
    const activeComments = mode === "chat" ? [] : reviewComments;
    if (!text && activeComments.length === 0 && attachments.length === 0) return;

    if (text === "/compact") {
      setComposerDraft("");
      await compactSession();
      onSubmitted?.();
      return;
    }
    if (text === "/plan") {
      setComposerDraft("");
      await setPermissionMode("plan");
      onSubmitted?.();
      return;
    }

    const promptImages = extractPromptImages(attachments);
    const displayAttachments = toChatMessageAttachments(attachments);
    const promptPrefix = formatAttachmentPromptPrefix(attachments);

    setComposerDraft("");
    setAttachments([]);
    setAttachmentErrors([]);
    setAtState((prev) => ({ ...prev, open: false }));
    setSlashState((prev) => ({ ...prev, open: false }));
    setOpenMenu(null);

    await sendPrompt(text, mode === "chat" ? [] : undefined, {
      images: promptImages.length > 0 ? promptImages : undefined,
      displayAttachments: displayAttachments.length > 0 ? displayAttachments : undefined,
      promptPrefix: promptPrefix || undefined
    });
    onSubmitted?.();
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (atState.open && atState.matches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAtState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx + 1) % prev.matches.length
        }));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAtState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx - 1 + prev.matches.length) % prev.matches.length
        }));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = atState.matches[atState.selectedIdx];
        if (chosen) applyAtMatch(chosen.relPath);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setAtState((prev) => ({ ...prev, open: false }));
        return;
      }
    }

    if (slashState.open && filteredCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx + 1) % filteredCommands.length
        }));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx - 1 + filteredCommands.length) % filteredCommands.length
        }));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = filteredCommands[slashState.selectedIdx];
        if (chosen) applySlashCommand(chosen.name);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashState((prev) => ({ ...prev, open: false }));
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!isRunning) {
        void handleSubmit();
      }
    }
  };

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const contextUsage = useMemo(
    () =>
      estimateSessionContextUsage({
        messages: activeMessages,
        globalInstructions: settings.profile.globalInstructions,
        coworkInstructions: settings.cowork.globalInstructions,
        draft: composerDraft,
        attachments,
        contextWindow: activeModelObj?.contextWindow
      }),
    [
      activeMessages,
      settings.profile.globalInstructions,
      settings.cowork.globalInstructions,
      composerDraft,
      attachments,
      activeModelObj?.contextWindow
    ]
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
        <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[11.5px] text-[var(--status-danger)]">
          <span className="truncate">{permissionNotice}</span>
          <button
            type="button"
            onClick={clearPermissionNotice}
            className="rounded p-0.5 opacity-80 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 弹层锚点包裹层，确保所有向上弹层位于输入卡片上方且不遮挡输入 */}
      <div className="relative">
        <ComposerFileSearchMenu
          open={atState.open}
          query={atState.query}
          matches={atState.matches}
          elapsedMs={atState.elapsedMs}
          selectedIdx={atState.selectedIdx}
          locale={locale}
          onSelectMatch={applyAtMatch}
        />

        <ComposerSlashMenu
          open={slashState.open}
          commands={filteredCommands}
          selectedIdx={slashState.selectedIdx}
          locale={locale}
          onSelectCommand={applySlashCommand}
        />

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
            onRemoveAttachment={(id) =>
              setAttachments((prev) => prev.filter((item) => item.id !== id))
            }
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
                setComposerDraft(val);
                detectTriggers(val, e.target.selectionStart ?? val.length);
              }}
              onFocus={() => setOpenMenu(null)}
              onKeyDown={handleComposerKeyDown}
              onPaste={handlePaste}
              placeholder={placeholder ?? translate(locale, "composerPlaceholder")}
              className="max-h-[200px] min-h-[32px] flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-[22px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />

            {voice.voiceEnabled && (
              <ComposerVoiceButton
                voiceState={voice.voiceState}
                shortcutDisplay={voice.shortcutDisplay}
                isZh={isZh}
                onToggle={() => void voice.toggleVoiceDictation()}
              />
            )}

            {isRunning ? (
              <button
                type="button"
                data-testid="composer-stop-btn"
                onClick={() => void abortAgent()}
                title={translate(locale, "stop")}
                aria-label={translate(locale, "stop")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                data-testid="composer-send-btn"
                onClick={() => void handleSubmit()}
                disabled={!canSubmit}
                title={translate(locale, "send")}
                aria-label={translate(locale, "send")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:text-[var(--text-muted)] disabled:opacity-45"
              >
                <CornerDownLeft className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <ComposerEnvPopovers
          showEnvBar={showEnvBar}
          activeMenu={activeEnvMenu}
          onClose={() => setOpenMenu(null)}
        />

        <ComposerModelMenu open={openMenu === "model"} onClose={() => setOpenMenu(null)} />

        <ComposerPermissionMenu open={openMenu === "perm"} onClose={() => setOpenMenu(null)} />

        <ComposerContextPopover
          open={openMenu === "context"}
          mode={mode}
          contextUsage={contextUsage}
          hasMessages={activeMessages.length > 0}
          isRunning={isRunning}
          onClose={() => setOpenMenu(null)}
        />
      </div>

      <ComposerVoiceErrorBanner
        voiceError={voice.voiceError}
        isZh={isZh}
        onOpenSettings={voice.openVoiceSettings}
        onDismiss={voice.clearVoiceError}
      />

      {attachmentErrors.length > 0 && (
        <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] text-[var(--status-danger)]">
          <span className="truncate">{attachmentErrors[0]}</span>
          <button
            type="button"
            onClick={() => setAttachmentErrors([])}
            className="rounded p-0.5 hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[12px]">
        <ComposerEnvBar
          showEnvBar={showEnvBar}
          onToggleMenu={(menu) => setOpenMenu(openMenu === menu ? null : menu)}
        />

        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          <ComposerModelButton
            onToggle={() => setOpenMenu(openMenu === "model" ? null : "model")}
          />

          <ComposerPermissionButton
            onToggle={() => setOpenMenu(openMenu === "perm" ? null : "perm")}
          />

          <ComposerContextRingButton
            contextUsage={contextUsage}
            isZh={isZh}
            onToggle={() => setOpenMenu(openMenu === "context" ? null : "context")}
          />
        </div>
      </div>
    </div>
  );
};
