import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Archive,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  Trash2,
  X
} from "lucide-react";
import type { DesktopSessionInfo, GitWorktreeInfo } from "@shared/protocol";
import {
  buildWorktreeExitAgentPrompt,
  type WorktreeExitAction
} from "../lib/worktree-exit";
import { useDesktopStore } from "../store/useDesktopStore";

export interface WorktreeExitModalProps {
  open: boolean;
  action: WorktreeExitAction;
  session: DesktopSessionInfo | null;
  worktree: GitWorktreeInfo | null;
  mainBranch?: string;
  onRemoveWorktree?: (worktree: GitWorktreeInfo, force: boolean) => Promise<void>;
  onClose: () => void;
}

type BusyAction = "merge" | "pr" | "keep" | "discard" | null;

export const WorktreeExitModal: React.FC<WorktreeExitModalProps> = ({
  open,
  action,
  session,
  worktree,
  mainBranch = "main",
  onRemoveWorktree,
  onClose
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const archiveSession = useDesktopStore((s) => s.archiveSession);
  const deleteSession = useDesktopStore((s) => s.deleteSession);
  const removeWorktree = useDesktopStore((s) => s.removeWorktree);

  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const isZh = locale === "zh";
  const targetMainBranch = mainBranch.trim() || "main";

  useEffect(() => {
    setConfirmDiscard(false);
    setBusyAction(null);
    setErrorMessage(null);
  }, [open, action, session?.id, worktree?.path]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && busyAction === null) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, busyAction, onClose]);

  if (!open || !session || !worktree || typeof document === "undefined") {
    return null;
  }

  const isDelete = action === "delete";
  const isBusy = busyAction !== null;
  const sessionTitle = session.name || session.firstMessage || session.id.slice(0, 8);
  const changedCount = worktree.changedCount;

  const completeSessionExit = async () => {
    if (action === "archive") {
      await archiveSession(session.id, true);
    } else {
      await deleteSession(session.id);
    }
  };

  const handleAgentOption = async (kind: "merge" | "pr") => {
    if (isBusy) return;
    setBusyAction(kind);
    setErrorMessage(null);
    try {
      await selectSession(session);
      const prompt = buildWorktreeExitAgentPrompt(
        kind,
        worktree.branch,
        targetMainBranch,
        locale
      );
      await sendPrompt(prompt);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setBusyAction(null);
    }
  };

  const handleKeepWorktree = async () => {
    if (isBusy) return;
    setBusyAction("keep");
    setErrorMessage(null);
    try {
      await completeSessionExit();
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setBusyAction(null);
    }
  };

  const handleConfirmDiscard = async () => {
    if (isBusy) return;
    setBusyAction("discard");
    setErrorMessage(null);
    try {
      if (onRemoveWorktree) {
        await onRemoveWorktree(worktree, true);
      } else {
        await removeWorktree(worktree.path, true);
      }
      await completeSessionExit();
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setBusyAction(null);
    }
  };

  return createPortal(
    <div
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="worktree-exit-title"
        data-testid="worktree-exit-modal"
        style={{ boxShadow: "var(--shadow-popover)" }}
        className="eq-modal-enter w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
              <AlertTriangle className="h-4.5 w-4.5" />
            </span>
            <div>
              <h2
                id="worktree-exit-title"
                className="text-[14.5px] font-semibold text-[var(--text-primary)]"
              >
                {isZh
                  ? isDelete
                    ? "隔离 Worktree 存在未提交改动 · 删除前确认"
                    : "隔离 Worktree 存在未提交改动 · 归档前确认"
                  : isDelete
                    ? "Uncommitted Worktree Changes · Before Deleting"
                    : "Uncommitted Worktree Changes · Before Archiving"}
              </h2>
              <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                {isZh
                  ? `会话「${sessionTitle}」关联的独立工作树仍有未提交变更，请选择如何处理这些代码改动。`
                  : `Session "${sessionTitle}" is bound to an isolated worktree with uncommitted changes. Choose how to handle them.`}
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="worktree-exit-close-btn"
            disabled={isBusy}
            onClick={onClose}
            aria-label={isZh ? "关闭弹窗" : "Close modal"}
            className="rounded-lg p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Worktree Metadata Card */}
        <div className="space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-5 py-3.5 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
              <span
                data-testid="worktree-exit-branch"
                className="truncate font-mono text-[12px] font-semibold text-[var(--text-primary)]"
              >
                {worktree.branch}
              </span>
              <span className="text-[var(--text-muted)]">→</span>
              <span className="font-mono text-[11.5px] text-[var(--text-secondary)]">
                {targetMainBranch}
              </span>
            </div>

            <span
              data-testid="worktree-exit-changed-count"
              className="tabular-nums inline-flex items-center gap-1 rounded-full border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--status-warn)]"
            >
              {isZh
                ? `${changedCount} 个未提交变更`
                : `${changedCount} uncommitted change${changedCount === 1 ? "" : "s"}`}
            </span>
          </div>

          <div
            data-testid="worktree-exit-path"
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--text-secondary)]"
          >
            {worktree.path}
          </div>
        </div>

        {/* Error Feedback */}
        {errorMessage && (
          <div
            role="alert"
            className="mx-5 mt-3.5 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
          >
            {errorMessage}
          </div>
        )}

        {/* 4 Exit Action Options */}
        <div className="space-y-2 p-5">
          {/* 1. Merge into main branch */}
          <button
            type="button"
            data-testid="worktree-exit-merge-btn"
            disabled={isBusy}
            onClick={() => void handleAgentOption("merge")}
            className="flex w-full items-start gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 p-3 text-left transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              {busyAction === "merge" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <GitMerge className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {isZh
                  ? `合并回主分支 (${targetMainBranch})`
                  : `Merge into ${targetMainBranch}`}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {isZh
                  ? `切换至该会话并发送安全合并指令，由 Agent 提交并合入 ${targetMainBranch}。`
                  : `Switch to this session and instruct the agent to safely commit and merge into ${targetMainBranch}.`}
              </div>
            </div>
          </button>

          {/* 2. Create Pull Request */}
          <button
            type="button"
            data-testid="worktree-exit-pr-btn"
            disabled={isBusy}
            onClick={() => void handleAgentOption("pr")}
            className="flex w-full items-start gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 p-3 text-left transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              {busyAction === "pr" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <GitPullRequest className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {isZh ? "创建 PR" : "Create Pull Request"}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {isZh
                  ? `切换至该会话并发送指令，提交改动、推送分支并创建面向 ${targetMainBranch} 的 PR。`
                  : `Switch to this session and ask the agent to commit, push, and open a PR targeting ${targetMainBranch}.`}
              </div>
            </div>
          </button>

          {/* 3. Keep Worktree and only Archive/Delete Session */}
          <button
            type="button"
            data-testid="worktree-exit-keep-btn"
            disabled={isBusy}
            onClick={() => void handleKeepWorktree()}
            className="flex w-full items-start gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-elevated)] text-[var(--text-secondary)]">
              {busyAction === "keep" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isDelete ? (
                <FolderGit2 className="h-3.5 w-3.5" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {isZh
                  ? isDelete
                    ? "保留 Worktree 仅删除会话"
                    : "保留 Worktree 仅归档会话"
                  : isDelete
                    ? "Keep Worktree & Delete Session"
                    : "Keep Worktree & Archive Session"}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {isZh
                  ? "保留磁盘上的 Worktree 目录与未提交文件，仅结束/隐藏当前会话记录。"
                  : "Leave the worktree directory and uncommitted changes intact on disk."}
              </div>
            </div>
          </button>

          {/* 4. Force Discard Changes & Remove Worktree (with explicit warning & 2-step confirmation) */}
          {confirmDiscard ? (
            <div className="rounded-xl border border-[var(--status-danger)]/50 bg-[var(--status-danger-soft)] p-3">
              <div className="flex items-start gap-2 text-[12px] text-[var(--status-danger)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <div className="font-semibold">
                    {isZh
                      ? "高危不可逆操作：确认永久丢弃全部未提交改动？"
                      : "Destructive Action: Permanently discard all uncommitted changes?"}
                  </div>
                  <div className="mt-0.5 text-[11.5px] opacity-90">
                    {isZh
                      ? `即将强制删除 Worktree 目录并丢失 ${changedCount} 项未提交变更，随后${isDelete ? "永久删除" : "归档"}该会话，无法撤销。`
                      : `This will force-remove the worktree, permanently lose ${changedCount} uncommitted change(s), and ${isDelete ? "delete" : "archive"} the session.`}
                  </div>
                </div>
              </div>
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="worktree-exit-cancel-discard-btn"
                  disabled={isBusy}
                  onClick={() => setConfirmDiscard(false)}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  {isZh ? "取消" : "Cancel"}
                </button>
                <button
                  type="button"
                  data-testid="worktree-exit-confirm-discard-btn"
                  disabled={isBusy}
                  onClick={() => void handleConfirmDiscard()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--status-danger)] px-3 py-1.5 text-[11.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {busyAction === "discard" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {isZh
                      ? `确认丢弃并${isDelete ? "删除" : "归档"}`
                      : `Confirm Discard & ${isDelete ? "Delete" : "Archive"}`}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              data-testid="worktree-exit-discard-btn"
              disabled={isBusy}
              onClick={() => setConfirmDiscard(true)}
              className="flex w-full items-start gap-3 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)]/50 p-3 text-left transition-colors hover:border-[var(--status-danger)]/65 hover:bg-[var(--status-danger-soft)] disabled:opacity-50"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--status-danger)]/15 text-[var(--status-danger)]">
                <Trash2 className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-semibold text-[var(--status-danger)]">
                  {isZh
                    ? "强制丢弃改动并移除 Worktree"
                    : "Force Discard Changes & Remove Worktree"}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                  {isZh
                    ? `危险：将丢弃 ${changedCount} 项未提交变更并移除工作树，然后${isDelete ? "删除" : "归档"}会话（需二次确认）。`
                    : `Danger: Permanently discard ${changedCount} uncommitted change(s), remove the worktree, and ${isDelete ? "delete" : "archive"} the session.`}
                </div>
              </div>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
