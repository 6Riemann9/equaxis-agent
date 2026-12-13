import React, { useCallback, useEffect, useRef, useState } from "react";
import { GitCommitHorizontal, History, RefreshCw, RotateCcw, Undo2, X } from "lucide-react";
import type { CheckpointBackend, ShadowCheckpointDiffResult, ShadowCheckpointMeta } from "@shared/rpc/domains/git";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import {
  executeCheckpointRestore, formatCheckpointTime, previewCheckpointRestoreImpact, refreshPreviewFileAfterRestore,
  type CheckpointCapableApi, type CheckpointRestoreMode, type CheckpointRestorePreview
} from "./changes/ChangesDiffHelpers";
import { CheckpointRestoreDialog } from "./changes/CheckpointRestoreDialog";

export { executeCheckpointRestore, previewCheckpointRestoreImpact, type CheckpointCapableApi, type CheckpointRestorePreview };

export interface CheckpointTimelineBarProps {
  compact?: boolean;
  initialCheckpoints?: ShadowCheckpointMeta[];
  initialBackend?: CheckpointBackend | null;
  initialSelectedId?: string | null;
  initialDiff?: ShadowCheckpointDiffResult | null;
  initialPendingPreview?: CheckpointRestorePreview | null;
  onRestoreWithConversation?: (checkpoint: ShadowCheckpointMeta) => Promise<void> | void;
  onAfterRestore?: () => Promise<void> | void;
}

export const CheckpointTimelineBar: React.FC<CheckpointTimelineBarProps> = ({
  compact = false,
  initialCheckpoints,
  initialBackend = null,
  initialSelectedId = null,
  initialDiff = null,
  initialPendingPreview = null,
  onRestoreWithConversation,
  onAfterRestore
}) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.locale);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const streamingCount = useDesktopStore((s) => (s.streamingSessionIds ?? []).length);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const refreshFileTree = useDesktopStore((s) => s.refreshFileTree);
  const t = useT(locale);
  const restoreError = (message: string) => message.includes("CHECKPOINT_PREVIEW_UNSUPPORTED") ? t("checkpoint.upgradeNative") : message;

  const [checkpoints, setCheckpoints] = useState<ShadowCheckpointMeta[]>(() => initialCheckpoints ?? []);
  const [backend, setBackend] = useState<CheckpointBackend | null>(initialBackend);
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId);
  const [diffResult, setDiffResult] = useState<ShadowCheckpointDiffResult | null>(initialDiff);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [pendingPreview, setPendingPreview] = useState<CheckpointRestorePreview | null>(initialPendingPreview);
  const [restoring, setRestoring] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const cwdEpochRef = useRef(0);
  const selectSeqRef = useRef(0);
  const prevCwdRef = useRef(cwd);
  const prevStreamingRef = useRef(streamingCount);
  const prevGitDiffRef = useRef(gitDiff);

  const loadCheckpoints = useCallback(async () => {
    const reqCwd = cwd;
    const reqEpoch = cwdEpochRef.current;
    if (!reqCwd || typeof window === "undefined") return;
    const api = getDesktopClient() as CheckpointCapableApi;
    if (typeof api.checkpointList !== "function") return;
    setLoadingList(true); setErrorMsg(null);
    try {
      const res = await api.checkpointList({ cwd: reqCwd, limit: 20 });
      if (cwdEpochRef.current !== reqEpoch) return;
      setCheckpoints(Array.isArray(res?.checkpoints) ? res.checkpoints : []);
      setBackend(res?.backend ?? "shadow-git");
    } catch (err) {
      if (cwdEpochRef.current === reqEpoch) setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (cwdEpochRef.current === reqEpoch) setLoadingList(false);
    }
  }, [cwd]);

  useEffect(() => {
    if (prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      cwdEpochRef.current += 1; selectSeqRef.current += 1;
      setCheckpoints(initialCheckpoints ?? []); setBackend(initialBackend);
      setSelectedId(null); setDiffResult(null); setPendingPreview(null);
      setStatusNote(null); setErrorMsg(null); setLoadingDiff(false); setPreviewing(false); setRestoring(false);
    }
    if (!initialCheckpoints) void loadCheckpoints();
  }, [cwd, initialBackend, initialCheckpoints, loadCheckpoints]);

  useEffect(() => {
    const turnEnded = prevStreamingRef.current > 0 && streamingCount === 0;
    const diffChanged = prevGitDiffRef.current !== gitDiff;
    prevStreamingRef.current = streamingCount;
    prevGitDiffRef.current = gitDiff;
    if (!initialCheckpoints && (turnEnded || diffChanged)) void loadCheckpoints();
  }, [streamingCount, gitDiff, initialCheckpoints, loadCheckpoints]);

  const selectedCheckpoint = checkpoints.find((item) => item.id === selectedId) ?? null;
  const handleSelectCheckpoint = async (cp: ShadowCheckpointMeta, refresh = false) => {
    if (!refresh && selectedId === cp.id) { setSelectedId(null); setDiffResult(null); return; }
    const reqEpoch = cwdEpochRef.current;
    const seq = ++selectSeqRef.current;
    if (!refresh) { setSelectedId(cp.id); setStatusNote(null); setErrorMsg(null); }
    setDiffResult(null);
    const api = getDesktopClient() as CheckpointCapableApi;
    if (!cwd || typeof api.checkpointDiff !== "function") return;
    setLoadingDiff(true);
    try {
      const diff = await api.checkpointDiff({ cwd, from: cp.id, maxDiffBytes: 256 * 1024 });
      if (cwdEpochRef.current === reqEpoch && selectSeqRef.current === seq) setDiffResult(diff);
    } catch (err) {
      if (cwdEpochRef.current === reqEpoch && selectSeqRef.current === seq) {
        setDiffResult(null); setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (cwdEpochRef.current === reqEpoch && selectSeqRef.current === seq) setLoadingDiff(false);
    }
  };

  const handleRequestRestore = async (mode: CheckpointRestoreMode) => {
    if (!cwd || !selectedCheckpoint || previewing || restoring) return;
    const reqEpoch = cwdEpochRef.current;
    setPreviewing(true); setErrorMsg(null);
    try {
      const { messagesBySession } = useDesktopStore.getState();
      const preview = await previewCheckpointRestoreImpact({
        mode, cwd, checkpoint: selectedCheckpoint, api: getDesktopClient() as CheckpointCapableApi,
        sessionMessages: activeSessionId ? messagesBySession[activeSessionId] : undefined
      });
      if (cwdEpochRef.current === reqEpoch) setPendingPreview(preview);
    } catch (err) {
      if (cwdEpochRef.current === reqEpoch) setErrorMsg(restoreError(err instanceof Error ? err.message : String(err)));
    } finally {
      if (cwdEpochRef.current === reqEpoch) setPreviewing(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!cwd || !pendingPreview || restoring) return;
    const reqEpoch = cwdEpochRef.current;
    const { mode, checkpoint, dryRunResult: { previewHash } } = pendingPreview;
    setPendingPreview(null); setRestoring(true); setErrorMsg(null);
    try {
      const { activeSessionPath } = useDesktopStore.getState();
      const res = await executeCheckpointRestore({
        mode, cwd, checkpoint, previewHash, api: getDesktopClient() as CheckpointCapableApi,
        activeSessionId, activeSessionPath, refreshGit, refreshFileTree, onRestoreWithConversation
      });
      if (cwdEpochRef.current !== reqEpoch) return;
      setStatusNote(t("vm.checkpointBar.restoredBanner", { label: checkpoint.label || checkpoint.id, restored: res.restoredCount, deleted: res.deletedCount }));
      await Promise.all([loadCheckpoints(), handleSelectCheckpoint(checkpoint, true)]);
      if (cwdEpochRef.current === reqEpoch && onAfterRestore) await onAfterRestore();
    } catch (err) {
      if (cwdEpochRef.current !== reqEpoch) return;
      const message = err instanceof Error ? err.message : String(err);
      const stale = message.includes("CHECKPOINT_PREVIEW_CHANGED");
      if (stale) await Promise.allSettled([handleSelectCheckpoint(checkpoint, true), refreshGit(cwd), refreshFileTree(cwd), refreshPreviewFileAfterRestore(cwd)]);
      if (cwdEpochRef.current === reqEpoch) setErrorMsg(stale ? t("checkpoint.previewExpired") : restoreError(message));
    } finally {
      if (cwdEpochRef.current === reqEpoch) setRestoring(false);
    }
  };

  return (
    <section data-testid="checkpoint-timeline-bar" className="border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/45 px-2.5 py-1.5 font-sans">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
          <History className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span className="truncate">{t("vm.checkpointBar.title")}</span>
          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">{checkpoints.length}</span>
          {backend && (
            <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
              {backend === "shadow-git" ? "Shadow Git" : t("vm.pane.limited")}
            </span>
          )}
        </div>
        <button
          type="button" data-testid="checkpoint-refresh-btn" disabled={loadingList} onClick={() => void loadCheckpoints()}
          aria-label={t("a11y.refreshCheckpoints")} title={t("a11y.refreshCheckpoints")}
          className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        ><RefreshCw className={`h-3 w-3 ${loadingList ? "animate-spin" : ""}`} /></button>
      </div>

      {checkpoints.length > 0 ? (
        <div className="mt-1.5 flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {checkpoints.map((cp) => (
            <button
              key={cp.id} type="button" disabled={restoring || previewing} data-testid={`checkpoint-item-${cp.id}`} onClick={() => void handleSelectCheckpoint(cp)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[10.5px] transition-colors ${
                cp.id === selectedId
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              <GitCommitHorizontal className="h-3 w-3 text-[var(--accent-primary)]" />
              <span className="max-w-[140px] truncate font-medium">{cp.label || cp.id}</span>
              <span className="font-mono text-[9.5px] text-[var(--text-muted)]">{formatCheckpointTime(cp.createdAt)}</span>
            </button>
          ))}
        </div>
      ) : (
        !compact && <p className="mt-1 text-[10.5px] text-[var(--text-muted)]">{t("vm.checkpointBar.empty")}</p>
      )}

      {selectedCheckpoint && (
        <div data-testid="checkpoint-detail-drawer" className="mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 text-[11px] font-medium text-[var(--text-primary)]">
              <span className="truncate">{selectedCheckpoint.label || selectedCheckpoint.id}</span>
              <span className="ml-2 font-mono text-[10px] text-[var(--text-muted)]">{t("vm.checkpointBar.filesCount", { count: selectedCheckpoint.fileCount })}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button" data-testid="checkpoint-restore-code-btn" disabled={restoring || previewing} onClick={() => void handleRequestRestore("code_only")}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:brightness-95 disabled:opacity-50"
              ><RotateCcw className="h-3 w-3 text-[var(--status-warn)]" /><span>{t("vm.checkpointBar.restoreCodeOnly")}</span></button>
              <button
                type="button" data-testid="checkpoint-restore-sync-btn" disabled={restoring || previewing} onClick={() => void handleRequestRestore("code_and_chat")}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              ><Undo2 className="h-3 w-3" /><span>{t("vm.checkpointBar.restoreSync")}</span></button>
              <button
                type="button" onClick={() => { setSelectedId(null); setDiffResult(null); }} aria-label={t("a11y.closeCheckpointDetail")}
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              ><X className="h-3 w-3" /></button>
            </div>
          </div>
          {loadingDiff ? (
            <div className="mt-1.5 text-[10.5px] text-[var(--text-muted)]">{t("vm.checkpointBar.computingDiff")}</div>
          ) : diffResult ? (
            <div className="mt-1.5 space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                <span className="font-mono text-[var(--diff-add-text)]">+{diffResult.added}</span>
                <span className="font-mono text-[var(--diff-del-text)]">-{diffResult.removed}</span>
                {diffResult.files.slice(0, 6).map((f) => (
                  <span key={f.path} className="rounded bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    [{f.status[0]?.toUpperCase() ?? "M"}] {f.path}
                  </span>
                ))}
              </div>
              {diffResult.unifiedDiff && (
                <pre data-testid="checkpoint-diff-preview" className="max-h-36 overflow-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2 font-mono text-[10.5px] text-[var(--text-primary)]">
                  {diffResult.unifiedDiff}
                </pre>
              )}
            </div>
          ) : null}
        </div>
      )}
      {statusNote && <div data-testid="checkpoint-status-banner" className="mt-1.5 rounded bg-[var(--status-ok-soft)] px-2 py-1 text-[10.5px] text-[var(--status-ok)]">{statusNote}</div>}
      {errorMsg && <div role="alert" className="mt-1.5 rounded bg-[var(--status-danger-soft)] px-2 py-1 text-[10.5px] text-[var(--status-danger)]">{errorMsg}</div>}
      <CheckpointRestoreDialog preview={pendingPreview} locale={locale} restoring={restoring} onCancel={() => setPendingPreview(null)} onConfirm={() => void handleConfirmRestore()} />
    </section>
  );
};
