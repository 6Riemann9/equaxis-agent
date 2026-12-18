import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EqIcon } from "./EquaxisIcons";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import {
  AlertTriangle,
  FolderGit2,
  Loader2
} from "lucide-react";
import type { DesktopSessionInfo, GitWorktreeInfo } from "@shared/protocol";
import {
  buildWorktreeExitAgentPrompt,
  resolveMainBranch,
  type WorktreeExitAction
} from "../lib/worktree-exit";
import { useT } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";
import { useDesktopStore } from "../store/useDesktopStore";

export interface WorktreeExitModalProps {
  open: boolean;
  action: WorktreeExitAction;
  session: DesktopSessionInfo | null;
  worktree: GitWorktreeInfo | null;
  worktrees?: GitWorktreeInfo[];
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
  worktrees,
  mainBranch,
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
  const dialogRef = useRef<HTMLDivElement>(null);

  const t = useT(locale);
  const resolvedMainBranch = mainBranch ?? (worktrees ? resolveMainBranch(worktrees) : "main");
  const targetMainBranch = resolvedMainBranch.trim() || "main";
  const canRender = open && Boolean(session) && Boolean(worktree) && typeof document !== "undefined";

  useEffect(() => {
    setConfirmDiscard(false);
    setBusyAction(null);
    setErrorMessage(null);
  }, [open, action, session?.id, worktree?.path]);

  useFocusTrap(dialogRef, {
    active: canRender,
    onEscape: () => {
      if (busyAction === null) {
        onClose();
      }
    }
  });

  if (!canRender || !session || !worktree) {
    return null;
  }

  const isDelete = action === "delete";
  const isBusy = busyAction !== null;
  const sessionTitle = resolveSessionDisplayTitle(session);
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
      const ok = await sendPrompt(prompt);
      if (ok === false) {
        setErrorMessage(t("ccs.composer.sendFailed"));
        setBusyAction(null);
        return;
      }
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
      role="presentation"
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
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
                {isDelete
                  ? t("vm.worktreeExit.titleDelete")
                  : t("vm.worktreeExit.titleArchive")}
              </h2>
              <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                {t("vm.worktreeExit.subtitle", { session: sessionTitle })}
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="worktree-exit-close-btn"
            disabled={isBusy}
            onClick={onClose}
            aria-label={t("vm.worktreeExit.closeAria")}
            className="rounded-lg p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <EqIcon name="x" size={16} className="h-4 w-4" />
          </button>
        </div>

        {/* Worktree Metadata Card */}
        <div className="space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-5 py-3.5 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <EqIcon name="git-branch" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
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
              {changedCount === 1
                ? t("vm.worktreeExit.changedCountOne", { count: changedCount })
                : t("vm.worktreeExit.changedCountMany", { count: changedCount })}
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
                <EqIcon name="git-merge" size={14} className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {t("vm.worktreeExit.mergeTitle", { branch: targetMainBranch })}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {t("vm.worktreeExit.mergeDesc", { branch: targetMainBranch })}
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
                <EqIcon name="git-pull-request" size={14} className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {t("vm.worktreeExit.prTitle")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {t("vm.worktreeExit.prDesc", { branch: targetMainBranch })}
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
                <EqIcon name="archive" size={14} className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {isDelete
                  ? t("vm.worktreeExit.keepDeleteTitle")
                  : t("vm.worktreeExit.keepArchiveTitle")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {t("vm.worktreeExit.keepDesc")}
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
                    {t("vm.worktreeExit.discardWarnTitle")}
                  </div>
                  <div className="mt-0.5 text-[11.5px] opacity-90">
                    {isDelete
                      ? t("vm.worktreeExit.discardWarnDescDelete", { count: changedCount })
                      : t("vm.worktreeExit.discardWarnDescArchive", { count: changedCount })}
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
                  {t("vm.worktreeExit.cancel")}
                </button>
                <button
                  type="button"
                  data-testid="worktree-exit-confirm-discard-btn"
                  disabled={isBusy}
                  onClick={() => void handleConfirmDiscard()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--status-danger)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--status-danger-ink)] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {busyAction === "discard" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <EqIcon name="trash" size={14} className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {isDelete
                      ? t("vm.worktreeExit.confirmDiscardDelete")
                      : t("vm.worktreeExit.confirmDiscardArchive")}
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
                <EqIcon name="trash" size={14} className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-semibold text-[var(--status-danger)]">
                  {t("vm.worktreeExit.forceDiscardTitle")}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                  {isDelete
                    ? t("vm.worktreeExit.forceDiscardDescDelete", { count: changedCount })
                    : t("vm.worktreeExit.forceDiscardDescArchive", { count: changedCount })}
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
