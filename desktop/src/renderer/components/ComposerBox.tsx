import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Cloud,
  FileCode,
  Folder,
  FolderOpen,
  GitBranch,
  GitFork,
  Laptop,
  Lock,
  Plus,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Sparkles,
  Square,
  Trash2,
  X
} from "lucide-react";
import {
  PERMISSION_MODES,
  type FileSearchMatch,
  type PermissionMode,
  type SlashCommandItem
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";

export interface ComposerBoxProps {
  showEnvBar?: boolean;
  placeholder?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSubmitted?: () => void;
  className?: string;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

const THINKING_LABELS: Record<string, { en: string; zh: string }> = {
  off: { en: "Off", zh: "关闭" },
  minimal: { en: "Minimal", zh: "极简" },
  low: { en: "Low", zh: "低" },
  medium: { en: "Medium", zh: "中等" },
  high: { en: "High", zh: "深度" }
};

function getPermissionLabel(mode: PermissionMode, locale: "zh" | "en"): string {
  switch (mode) {
    case "default":
      return locale === "zh" ? "询问权限" : "Ask permissions";
    case "acceptEdits":
      return locale === "zh" ? "接受编辑" : "Accept edits";
    case "plan":
      return locale === "zh" ? "Plan mode" : "Plan mode";
    case "auto":
      return "Auto";
    case "dontAsk":
      return "Don't ask";
    case "bypass":
      return "Bypass";
  }
}

function ModeIcon({ mode, className = "h-3.5 w-3.5" }: { mode: PermissionMode; className?: string }) {
  switch (mode) {
    case "plan":
      return <Lock className={`${className} text-[var(--status-warn)]`} />;
    case "acceptEdits":
      return <ShieldCheck className={`${className} text-[var(--status-ok)]`} />;
    case "auto":
      return <Sparkles className={`${className} text-[var(--accent-primary)]`} />;
    case "bypass":
      return <ShieldAlert className={`${className} text-[var(--status-danger)]`} />;
    default:
      return <Shield className={`${className} text-[var(--text-secondary)]`} />;
  }
}

export const ComposerBox: React.FC<ComposerBoxProps> = ({
  showEnvBar = true,
  placeholder,
  textareaRef: externalRef,
  onSubmitted,
  className = ""
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const worktrees = useDesktopStore((s) => s.worktrees);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const thinkingLevel = useDesktopStore((s) => s.thinkingLevel);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);
  const reviewComments = useDesktopStore((s) => s.reviewComments);
  const composerDraft = useDesktopStore((s) => s.composerDraft);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const widthClass = getTranscriptWidthClass(transcriptWidth);

  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const setModel = useDesktopStore((s) => s.setModel);
  const setThinkingLevel = useDesktopStore((s) => s.setThinkingLevel);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const clearReviewComments = useDesktopStore((s) => s.clearReviewComments);
  const setExecutionEnv = useDesktopStore((s) => s.setExecutionEnv);
  const setSelectedSshHost = useDesktopStore((s) => s.setSelectedSshHost);
  const refreshSshHosts = useDesktopStore((s) => s.refreshSshHosts);
  const pickWorkspaceDirectory = useDesktopStore((s) => s.pickWorkspaceDirectory);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const removeWorktree = useDesktopStore((s) => s.removeWorktree);

  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;
  const containerRef = useRef<HTMLDivElement>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const isRunning = Boolean(activeSession?.isRunning);
  const sandboxed = Boolean(bootstrap?.sandboxed);

  type PopoverKind = "plus" | "perm" | "model" | "env" | "dir" | "branch" | null;
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [pathDraft, setPathDraft] = useState(cwd);
  const [wtBranch, setWtBranch] = useState("");
  const [wtIncludeSync, setWtIncludeSync] = useState(true);
  const [creatingWt, setCreatingWt] = useState(false);
  const [wtResultNote, setWtResultNote] = useState<string | null>(null);

  // @ Rust fuzzy file search popover state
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

  // / slash command popover state
  const [slashState, setSlashState] = useState<{
    open: boolean;
    query: string;
    selectedIdx: number;
  }>({
    open: false,
    query: "",
    selectedIdx: 0
  });

  useEffect(() => {
    setPathDraft(cwd);
  }, [cwd]);

  // Close menus on outside click
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  // Auto-resize textarea height cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(Math.max(el.scrollHeight, 52), 200);
    el.style.height = `${nextHeight}px`;
  }, [composerDraft, textareaRef]);

  const builtinCommands = useMemo<SlashCommandItem[]>(
    () => [
      {
        name: "code-review",
        description:
          locale === "zh" ? "审查工作区 Git 变更并提出改进建议" : "Review workspace Git diff",
        source: "builtin"
      },
      {
        name: "ultrareview",
        description:
          locale === "zh"
            ? "深度多维度代码审查（逻辑、并发、安全与性能）"
            : "Deep multi-angle review for bugs, security & performance",
        source: "builtin"
      },
      {
        name: "compact",
        description:
          locale === "zh"
            ? "压缩当前会话历史释放上下文窗口"
            : "Compact active conversation context",
        source: "builtin"
      },
      {
        name: "plan",
        description:
          locale === "zh" ? "切换到只读规划模式" : "Switch to read-only Plan mode",
        source: "builtin"
      }
    ],
    [locale]
  );

  const allCommands = useMemo(() => {
    const merged = [...builtinCommands];
    for (const cmd of slashCommands) {
      if (!merged.some((b) => b.name === cmd.name)) {
        merged.push(cmd);
      }
    }
    return merged;
  }, [builtinCommands, slashCommands]);

  const filteredCommands = useMemo(() => {
    if (!slashState.open) return [];
    const q = slashState.query.toLowerCase();
    return allCommands
      .filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .slice(0, 10);
  }, [allCommands, slashState.open, slashState.query]);

  // Trigger Rust fs.search when @ query changes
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
    const next = `${before}@${relPath} ${after}`;
    setComposerDraft(next);
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applySlashCommand = (cmdName: string) => {
    setComposerDraft(`/${cmdName} `);
    setSlashState({ open: false, query: "", selectedIdx: 0 });
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerInsertAt = () => {
    const el = textareaRef.current;
    const cur = composerDraft;
    const needsSpace = cur.length > 0 && !cur.endsWith(" ") && !cur.endsWith("\n");
    const next = `${cur}${needsSpace ? " " : ""}@`;
    setComposerDraft(next);
    setOpenMenu(null);
    setAtState((prev) => ({
      ...prev,
      open: true,
      start: next.length - 1,
      end: next.length,
      query: ""
    }));
    setSlashState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.length, next.length);
    });
  };

  const triggerInsertSlash = () => {
    const el = textareaRef.current;
    const next = composerDraft.trim().length === 0 ? "/" : `/${composerDraft.replace(/^\/+/, "")}`;
    setComposerDraft(next);
    setOpenMenu(null);
    setSlashState({ open: true, query: "", selectedIdx: 0 });
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.length, next.length);
    });
  };

  const handleSubmit = async () => {
    const text = composerDraft.trim();
    if (!text && reviewComments.length === 0) return;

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

    setComposerDraft("");
    setAtState((prev) => ({ ...prev, open: false }));
    setSlashState((prev) => ({ ...prev, open: false }));
    setOpenMenu(null);
    await sendPrompt(text);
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

  const handleCreateWorktree = async (e: React.FormEvent) => {
    e.preventDefault();
    const branch = wtBranch.trim();
    if (!branch || !cwd || creatingWt) return;
    setCreatingWt(true);
    setWtResultNote(null);
    try {
      const res = await getDesktopClient().gitWorktreeCreate({
        cwd,
        branch,
        includeSync: wtIncludeSync
      });
      setWtBranch("");
      if (res.copiedIncludes.length > 0) {
        setWtResultNote(
          locale === "zh"
            ? `已同步 ${res.copiedIncludes.join(", ")}`
            : `Synced ${res.copiedIncludes.join(", ")}`
        );
      }
      if (res.path) {
        await switchWorkspace(res.path);
      } else {
        await refreshGit(cwd);
      }
      setOpenMenu(null);
    } catch (err) {
      setWtResultNote(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingWt(false);
    }
  };

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const modelShortName = activeModelObj?.name || activeModel?.id || "Default";
  const thinkingMeta = THINKING_LABELS[thinkingLevel] ?? { en: thinkingLevel, zh: thinkingLevel };
  const thinkingLabel = locale === "zh" ? thinkingMeta.zh : thinkingMeta.en;

  const folderName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Workspace";
  const branchLabel = gitStatus?.isRepo
    ? gitStatus.branch || "HEAD"
    : locale === "zh"
      ? "非 Git"
      : "No Git";

  const envLabel =
    executionEnv === "cloud"
      ? "Cloud"
      : executionEnv === "ssh"
        ? `SSH: ${selectedSshHost || "host"}`
        : "Local";

  const canSubmit = Boolean(composerDraft.trim() || reviewComments.length > 0);

  return (
    <div ref={containerRef} className={`@container relative mx-auto w-full ${widthClass} ${className}`}>
      {/* Permission Rejection / Notice Pill */}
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

      {/* @ Rust File Search Popover */}
      {atState.open && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-xl overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="font-mono text-[var(--text-primary)]">@{atState.query || "..."}</span>
            <span className="tabular-nums font-mono text-[10.5px] text-[var(--accent-primary)]">
              {translate(locale, "rustSearchTiming")}: {atState.elapsedMs.toFixed(1)}ms ·{" "}
              {atState.matches.length} {translate(locale, "matchesCount")}
            </span>
          </div>
          <div className="max-h-56 overflow-y-auto p-1">
            {atState.matches.length === 0 ? (
              <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
                {translate(locale, "noMatches")}
              </div>
            ) : (
              atState.matches.map((m, idx) => (
                <button
                  key={m.relPath}
                  type="button"
                  onClick={() => applyAtMatch(m.relPath)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-mono text-[11.5px] transition-colors ${
                    idx === atState.selectedIdx
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <FileCode className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                    <span className="truncate">{m.relPath}</span>
                  </span>
                  <span className="tabular-nums ml-2 shrink-0 text-[10px] text-[var(--text-muted)]">
                    {Number(m.score).toFixed(1)}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {/* / Slash Command Popover */}
      {slashState.open && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="max-h-56 overflow-y-auto p-1">
            {filteredCommands.length === 0 ? (
              <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
                {translate(locale, "noMatches")}
              </div>
            ) : (
              filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  type="button"
                  onClick={() => applySlashCommand(cmd.name)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                    idx === slashState.selectedIdx
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                      /{cmd.name}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-muted)]">
                      {cmd.description}
                    </div>
                  </div>
                  <span className="shrink-0 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                    {cmd.source}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {/* Main Rounded Composer Card */}
      <div className={`relative mx-auto w-full ${widthClass} rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-input)] transition-colors focus-within:border-[var(--accent-primary)]/70`}>
        {/* Queued Inline Diff Comments Strip */}
        {reviewComments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3.5 py-2">
            <span className="text-[10.5px] font-medium text-[var(--text-muted)]">
              {translate(locale, "queuedReviewComments")}:
            </span>
            {reviewComments.map((rc) => (
              <span
                key={rc.id}
                title={rc.body}
                className="inline-flex max-w-[240px] items-center gap-1 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
              >
                <span className="truncate font-mono text-[10.5px] text-[var(--accent-primary)]">
                  {rc.filePath}:{rc.line}
                </span>
                <span className="truncate text-[var(--text-secondary)]">{rc.body}</span>
                <button
                  type="button"
                  onClick={() => removeReviewComment(rc.id)}
                  className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <button
              type="button"
              onClick={clearReviewComments}
              className="ml-auto text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
            >
              {translate(locale, "clearAll")}
            </button>
          </div>
        )}

        {/* Textarea */}
        <textarea
          ref={textareaRef}
          rows={2}
          value={composerDraft}
          onChange={(e) => {
            const val = e.target.value;
            setComposerDraft(val);
            detectTriggers(val, e.target.selectionStart ?? val.length);
          }}
          onKeyDown={handleComposerKeyDown}
          placeholder={placeholder ?? translate(locale, "composerPlaceholder")}
          className="max-h-[200px] min-h-[52px] w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
        />

        {/* Inside Card Footer Bar */}
        <div className="flex items-center justify-between gap-1.5 px-2.5 pb-2.5 pt-1">
          {/* Bottom-left: + Quick Menu & Permission Mode Pill */}
          <div className="relative flex min-w-0 items-center gap-1">
            {/* + Quick Action Button */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu(openMenu === "plus" ? null : "plus")}
                title={locale === "zh" ? "插入 @文件 或 /命令" : "Insert @file or /command"}
                className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
                  openMenu === "plus"
                    ? "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Plus className="h-4 w-4" />
              </button>

              {openMenu === "plus" && (
                <div
                  className="absolute bottom-full left-0 z-50 mb-2 w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                  style={{ boxShadow: "var(--shadow-popover)" }}
                >
                  <button
                    type="button"
                    onClick={triggerInsertAt}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <AtSign className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <div className="min-w-0">
                      <div className="font-medium">
                        {locale === "zh" ? "引用工作区文件" : "Reference file (@)"}
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        {locale === "zh" ? "Rust 极速模糊检索" : "Rust fuzzy search"}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={triggerInsertSlash}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <Slash className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <div className="min-w-0">
                      <div className="font-medium">
                        {locale === "zh" ? "插入斜杠命令" : "Slash command (/)"}
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        /code-review · /compact · /plan
                      </div>
                    </div>
                  </button>
                </div>
              )}
            </div>

            {/* Permission Mode Pill */}
            <div className="relative min-w-0">
              <button
                type="button"
                onClick={() => setOpenMenu(openMenu === "perm" ? null : "perm")}
                title={`${translate(locale, "permissionMode")} (${translate(locale, "shiftTabHint")})`}
                className={`inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-lg border px-2 text-[11px] font-medium transition-colors @[420px]:px-2.5 @[420px]:text-[11.5px] ${
                  permissionMode === "plan"
                    ? "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                    : permissionMode === "bypass"
                      ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                      : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <ModeIcon mode={permissionMode} className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{getPermissionLabel(permissionMode, locale)}</span>
                <ChevronDown className="h-3 w-3 shrink-0 opacity-65" />
              </button>

              {openMenu === "perm" && (
                <div
                  className="absolute bottom-full left-0 z-50 mb-2 w-[340px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                  style={{ boxShadow: "var(--shadow-popover)" }}
                >
                  <div className="mb-1.5 flex items-center justify-between px-2 py-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {translate(locale, "permissionMode")}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                        Shift+Tab
                      </kbd>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          sandboxed
                            ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                            : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {sandboxed
                          ? translate(locale, "sandboxedBadge")
                          : translate(locale, "hostBadge")}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1">
                    {PERMISSION_MODES.map((meta) => {
                      const selected = meta.id === permissionMode;
                      const bypassBlocked = Boolean(meta.requiresSandbox && !sandboxed);
                      return (
                        <button
                          key={meta.id}
                          type="button"
                          disabled={bypassBlocked}
                          onClick={async () => {
                            await setPermissionMode(meta.id);
                            setOpenMenu(null);
                          }}
                          className={`flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                            bypassBlocked
                              ? "cursor-not-allowed border-transparent opacity-45"
                              : selected
                                ? "border-[var(--accent-primary)]/45 bg-[var(--bg-active)]"
                                : "border-transparent hover:bg-[var(--bg-hover)]"
                          }`}
                        >
                          <div className="mt-0.5 shrink-0">
                            <ModeIcon mode={meta.id} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                                {getPermissionLabel(meta.id, locale)}
                              </span>
                              <div className="flex items-center gap-1">
                                {meta.readOnly && (
                                  <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-warn)]">
                                    READ-ONLY
                                  </span>
                                )}
                                {meta.requiresSandbox && (
                                  <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-danger)]">
                                    SANDBOX ONLY
                                  </span>
                                )}
                                {selected && (
                                  <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                                )}
                              </div>
                            </div>
                            <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                              {bypassBlocked
                                ? translate(locale, "sandboxOnlyBypass")
                                : locale === "zh"
                                  ? meta.descriptionZh
                                  : meta.description}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Bottom-right: Combined Model & Thinking Dropdown + Accent Send/Stop Button */}
          <div className="relative flex shrink-0 items-center gap-1.5">
            {/* Compact Model · Thinking Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
                className="inline-flex h-7 max-w-[115px] items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] @[440px]:max-w-[190px] @[440px]:px-2.5 @[440px]:text-[11.5px]"
              >
                <span className="truncate">{modelShortName}</span>
                <span className="hidden text-[var(--text-muted)] @[380px]:inline">·</span>
                <span className="hidden shrink-0 text-[var(--text-muted)] @[380px]:inline">
                  {thinkingLabel}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0 opacity-65" />
              </button>

              {openMenu === "model" && (
                <div
                  className="absolute bottom-full right-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5"
                  style={{ boxShadow: "var(--shadow-popover)" }}
                >
                  {/* Thinking Intensity Section */}
                  <div className="mb-2.5">
                    <div className="mb-1.5 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {translate(locale, "thinkingDepth")}
                    </div>
                    <div className="grid grid-cols-5 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-1">
                      {THINKING_LEVELS.map((lv) => {
                        const active = thinkingLevel === lv;
                        const label = locale === "zh" ? THINKING_LABELS[lv].zh : THINKING_LABELS[lv].en;
                        return (
                          <button
                            key={lv}
                            type="button"
                            onClick={() => void setThinkingLevel(lv)}
                            className={`rounded-md py-1 text-[10.5px] font-medium transition-colors ${
                              active
                                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Models Section */}
                  <div>
                    <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {translate(locale, "modelLabel")}
                    </div>
                    <div className="max-h-52 space-y-0.5 overflow-y-auto">
                      {models.length === 0 ? (
                        <div className="px-2 py-2 text-[11.5px] text-[var(--text-muted)]">
                          Default runtime model
                        </div>
                      ) : (
                        models.map((m) => {
                          const selected =
                            activeModel?.provider === m.provider && activeModel?.id === m.id;
                          return (
                            <button
                              key={`${m.provider}/${m.id}`}
                              type="button"
                              onClick={async () => {
                                await setModel(m.provider, m.id);
                                setOpenMenu(null);
                              }}
                              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                                selected
                                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="truncate font-medium text-[var(--text-primary)]">
                                  {m.name || m.id}
                                </div>
                                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  {m.provider}
                                  {m.contextWindow
                                    ? ` · ${Math.round(m.contextWindow / 1000)}k`
                                    : ""}
                                </div>
                              </div>
                              {selected && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Accent Rounded Up-Arrow Send / Stop Button */}
            {isRunning ? (
              <button
                type="button"
                onClick={() => void abortAgent()}
                title={translate(locale, "stop")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={!canSubmit}
                title={translate(locale, "send")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowUp className="h-4 w-4 stroke-[2.25]" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* External Environment Bar (3-pill strip below composer) */}
      {showEnvBar && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 px-1 text-[11.5px]">
          {/* Pill 1: Execution Environment (Local / Cloud / SSH) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "env" ? null : "env")}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {executionEnv === "cloud" ? (
                <Cloud className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              ) : executionEnv === "ssh" ? (
                <Server className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              ) : (
                <Laptop className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              )}
              <span className="font-medium">{envLabel}</span>
              <ChevronDown className="h-3 w-3 opacity-60" />
            </button>

            {openMenu === "env" && (
              <div
                className="absolute bottom-full left-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                <div className="mb-1 px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {locale === "zh" ? "运行环境" : "Execution Environment"}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setExecutionEnv("local");
                    setOpenMenu(null);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
                    executionEnv === "local"
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Laptop className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <div>
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">Local</div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        {locale === "zh" ? "本机 Rust 原生引擎与沙箱" : "Local workspace & Rust engine"}
                      </div>
                    </div>
                  </div>
                  {executionEnv === "local" && (
                    <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setExecutionEnv("cloud");
                    setOpenMenu(null);
                  }}
                  className={`mt-0.5 flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
                    executionEnv === "cloud"
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Cloud className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <div>
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">
                        Cloud (Managed/Self-hosted)
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        {locale === "zh"
                          ? "托管容器 / 远端 Equaxis 节点"
                          : "Managed or self-hosted Equaxis runner"}
                      </div>
                    </div>
                  </div>
                  {executionEnv === "cloud" && (
                    <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  )}
                </button>

                <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
                  <div className="mb-1 flex items-center justify-between px-2">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      SSH (~/.ssh/config)
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshSshHosts()}
                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      title={translate(locale, "settingsSshRefresh")}
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  </div>

                  {sshHosts.length === 0 ? (
                    <div className="px-2 py-1.5 text-[11px] text-[var(--text-muted)]">
                      {translate(locale, "settingsSshEmpty")}
                    </div>
                  ) : (
                    <div className="max-h-36 space-y-0.5 overflow-y-auto">
                      {sshHosts.map((host) => {
                        const selected =
                          executionEnv === "ssh" && selectedSshHost === host.alias;
                        return (
                          <button
                            key={host.alias}
                            type="button"
                            onClick={() => {
                              setSelectedSshHost(host.alias);
                              setExecutionEnv("ssh");
                              setOpenMenu(null);
                            }}
                            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                              selected
                                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                                {host.alias}
                              </div>
                              {(host.hostName || host.user) && (
                                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  {host.user ? `${host.user}@` : ""}
                                  {host.hostName || ""}
                                  {host.port ? `:${host.port}` : ""}
                                </div>
                              )}
                            </div>
                            {selected && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <span className="text-[var(--border-strong)]">·</span>

          {/* Pill 2: Workspace Directory Switcher */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "dir" ? null : "dir")}
              title={cwd || translate(locale, "switchWorkspace")}
              className="inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-lg px-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span className="truncate font-medium">{folderName}</span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
            </button>

            {openMenu === "dir" && (
              <div
                className="absolute bottom-full left-0 z-50 mb-2 w-[360px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {translate(locale, "switchWorkspace")}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await pickWorkspaceDirectory();
                      setOpenMenu(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
                  >
                    <FolderOpen className="h-3 w-3 text-[var(--accent-primary)]" />
                    {translate(locale, "pickDirectory")}
                  </button>
                </div>

                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!pathDraft.trim()) return;
                    await switchWorkspace(pathDraft);
                    setOpenMenu(null);
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    value={pathDraft}
                    onChange={(e) => setPathDraft(e.target.value)}
                    placeholder={translate(locale, "enterPathPlaceholder")}
                    className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="submit"
                    className="h-8 rounded-lg bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                  >
                    {translate(locale, "applyPath")}
                  </button>
                </form>

                {recentWorkspaces.length > 0 && (
                  <div className="mt-3">
                    <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                      {translate(locale, "recentWorkspaces")}
                    </div>
                    <div className="max-h-40 space-y-0.5 overflow-y-auto">
                      {recentWorkspaces.map((item) => (
                        <button
                          key={item}
                          type="button"
                          onClick={async () => {
                            await switchWorkspace(item);
                            setOpenMenu(null);
                          }}
                          className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left font-mono text-[11px] transition-colors ${
                            item === cwd
                              ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <span className="truncate">{item}</span>
                          {item === cwd && (
                            <Check className="ml-2 h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <span className="text-[var(--border-strong)]">·</span>

          {/* Pill 3: Git Branch & Isolated Worktrees Manager */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "branch" ? null : "branch")}
              className="inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-lg px-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
              <span className="truncate font-mono text-[11.5px]">{branchLabel}</span>
              {gitStatus?.dirty && (
                <span
                  title={translate(locale, "dirty")}
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-warn)]"
                />
              )}
              <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
            </button>

            {openMenu === "branch" && (
              <div
                className="absolute bottom-full left-0 z-50 mb-2 w-[380px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                {/* Create Isolated Branch Worktree Form */}
                <form
                  onSubmit={handleCreateWorktree}
                  className="mb-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-2.5"
                >
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                    <GitFork className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span>
                      {locale === "zh"
                        ? "创建新分支隔离 Worktree"
                        : "Create isolated branch worktree"}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={wtBranch}
                      onChange={(e) => setWtBranch(e.target.value)}
                      placeholder={translate(locale, "branchNamePlaceholder")}
                      className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="submit"
                      disabled={creatingWt || !wtBranch.trim() || !cwd}
                      className="h-7 shrink-0 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                    >
                      {creatingWt ? "..." : translate(locale, "createBtn")}
                    </button>
                  </div>
                  <label className="mt-2 flex cursor-pointer items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={wtIncludeSync}
                      onChange={(e) => setWtIncludeSync(e.target.checked)}
                      className="accent-[var(--accent-primary)]"
                    />
                    <span>
                      {locale === "zh"
                        ? "自动按 .worktreeinclude 同步 .env 等忽略文件"
                        : "Auto-sync .env via .worktreeinclude"}
                    </span>
                  </label>
                  {wtResultNote && (
                    <div className="mt-1.5 text-[10.5px] text-[var(--accent-primary)]">
                      {wtResultNote}
                    </div>
                  )}
                </form>

                {/* All Worktrees List */}
                <div className="mb-1 flex items-center justify-between px-1">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {translate(locale, "worktreesTitle")} ({worktrees.length})
                  </span>
                </div>

                {worktrees.length === 0 ? (
                  <div className="px-2 py-2 text-[11px] text-[var(--text-muted)]">
                    {translate(locale, "noWorktrees")}
                  </div>
                ) : (
                  <div className="max-h-44 space-y-1 overflow-y-auto">
                    {worktrees.map((wt) => {
                      const isCurrent = wt.path.toLowerCase() === cwd.toLowerCase();
                      return (
                        <div
                          key={wt.path}
                          className={`group flex items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-[11.5px] transition-colors ${
                            isCurrent
                              ? "border-[var(--accent-primary)]/40 bg-[var(--bg-active)]"
                              : "border-transparent hover:bg-[var(--bg-hover)]"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={async () => {
                              await switchWorkspace(wt.path);
                              setOpenMenu(null);
                            }}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            <span
                              title={
                                wt.dirty ? translate(locale, "dirty") : translate(locale, "clean")
                              }
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                wt.dirty
                                  ? "bg-[var(--status-warn)]"
                                  : "bg-[var(--status-ok)]"
                              }`}
                            />
                            <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                              {wt.branch || wt.head.slice(0, 7)}
                            </span>
                            {wt.isMain && (
                              <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.2 text-[9.5px] text-[var(--text-muted)]">
                                {translate(locale, "mainWorktree")}
                              </span>
                            )}
                            {wt.changedCount > 0 && (
                              <span className="tabular-nums font-mono text-[10px] text-[var(--status-warn)]">
                                ({wt.changedCount})
                              </span>
                            )}
                          </button>

                          {!wt.isMain && (
                            <button
                              type="button"
                              onClick={() => void removeWorktree(wt.path, wt.dirty)}
                              title={translate(locale, "removeWorktree")}
                              className="rounded p-1 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] group-hover:opacity-100"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
