import React, { useState } from "react";
import {
  AlertOctagon,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitMerge,
  Loader2,
  RefreshCw,
  X
} from "lucide-react";
import type { SwarmWorktreeDiffResult, SwarmWorktreeMergeResult } from "@shared/protocol";
import type { Locale } from "../../lib/i18n";

export interface SwarmWorktreeDrawerProps {
  diff: SwarmWorktreeDiffResult | null;
  loading?: boolean;
  merging?: boolean;
  mergeResult?: SwarmWorktreeMergeResult | null;
  locale: Locale;
  onClose: () => void;
  onRefreshDiff: (workerName: string) => void;
  onMergeWorktree: (workerName: string, dryRun?: boolean) => void;
}

/** Swarm Worker Worktree Diff 审查、冲突预检与安全合入主分支抽屉 */
export const SwarmWorktreeDrawer: React.FC<SwarmWorktreeDrawerProps> = ({
  diff,
  loading = false,
  merging = false,
  mergeResult = null,
  locale,
  onClose,
  onRefreshDiff,
  onMergeWorktree
}) => {
  const isZh = locale === "zh";
  const [collapsedPaths, setCollapsedPaths] = useState<Record<string, boolean>>({});

  if (!diff && !loading) return null;

  const hasConflicts = Boolean(diff?.hasConflicts || (diff?.conflictFiles && diff.conflictFiles.length > 0));
  const conflictFiles = diff?.conflictFiles ?? [];

  return (
    <section
      data-testid="swarm-worktree-drawer"
      className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[12px]"
    >
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <GitBranch className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          <span className="font-mono font-semibold text-[var(--text-primary)]">
            @{diff?.workerName ?? "..."}
          </span>
          {diff?.worktreeBranch && (
            <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              {diff.worktreeBranch}
              {diff.baseBranch ? ` → ${diff.baseBranch}` : ""}
            </span>
          )}
          {diff && (
            <span className="font-mono text-[11px] tabular-nums">
              <span className="text-[var(--diff-add-text)]">+{diff.added}</span>{" "}
              <span className="text-[var(--diff-del-text)]">-{diff.removed}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {diff?.workerName && (
            <button
              type="button"
              disabled={loading}
              onClick={() => onRefreshDiff(diff.workerName)}
              title={isZh ? "重新检查 Diff 与冲突" : "Refresh diff & conflicts"}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              <span>{isZh ? "刷新预检" : "Recheck"}</span>
            </button>
          )}
          {diff?.workerName && (
            <button
              type="button"
              data-testid="swarm-merge-worktree-btn"
              disabled={loading || merging || hasConflicts || !diff.ok}
              onClick={() => onMergeWorktree(diff.workerName, false)}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 text-[11px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {merging ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitMerge className="h-3.5 w-3.5" />}
              <span>{isZh ? "安全合入主分支" : "Safe Merge to Main"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={isZh ? "关闭 Diff 抽屉" : "Close diff drawer"}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 冲突预检态与合入反馈 */}
      {loading ? (
        <div className="flex items-center gap-2 py-6 text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-primary)]" />
          <span>{isZh ? "正在计算 Worktree Diff 与 merge-tree 冲突预检..." : "Inspecting worktree diff..."}</span>
        </div>
      ) : diff ? (
        <div className="mt-2.5 space-y-2.5">
          {diff.error && (
            <div className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--status-danger)]">
              {diff.error}
            </div>
          )}

          <div
            data-testid="swarm-worktree-conflict-banner"
            className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px] ${
              hasConflicts
                ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                : "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
            }`}
          >
            <span className="flex items-center gap-1.5 font-medium">
              {hasConflicts ? (
                <>
                  <AlertOctagon className="h-4 w-4 shrink-0" />
                  <span>
                    {isZh
                      ? `冲突预检发现 ${conflictFiles.length} 个冲突文件，已禁止直接合入`
                      : `Pre-merge check detected ${conflictFiles.length} conflict(s)`}
                  </span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>
                    {isZh
                      ? "merge-tree 无副作用冲突预检通过，可安全合入主分支"
                      : "Conflict preflight passed — ready for safe merge"}
                  </span>
                </>
              )}
            </span>
            {diff.dirty && (
              <span className="rounded bg-[var(--bg-canvas)]/70 px-1.5 py-0.5 text-[10px] font-medium">
                {isZh ? "含工作树未提交改动" : "Has uncommitted changes"}
              </span>
            )}
          </div>

          {conflictFiles.length > 0 && (
            <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--status-danger)]">
              {conflictFiles.map((file) => (
                <div key={file}>! {file}</div>
              ))}
            </div>
          )}

          {mergeResult && (
            <div
              data-testid="swarm-merge-result-banner"
              className={`rounded-lg border px-2.5 py-1.5 text-[11.5px] ${
                mergeResult.merged
                  ? "border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
              }`}
            >
              {mergeResult.merged
                ? `${isZh ? "合入成功" : "Merged"}${mergeResult.commitSha ? ` (${mergeResult.commitSha.slice(0, 8)})` : ""}`
                : mergeResult.error || mergeResult.message || (isZh ? "未执行合入" : "Merge skipped")}
            </div>
          )}

          {/* 文件 Diff 预览列表 */}
          {diff.files.length === 0 ? (
            diff.patch ? (
              <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                {diff.patch}
              </pre>
            ) : (
              <div className="py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                {isZh ? "Worktree 相对基准分支暂无代码差异" : "No changes compared to base branch"}
              </div>
            )
          ) : (
            <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
              {diff.files.map((file) => {
                const isCollapsed = Boolean(collapsedPaths[file.path]);
                return (
                  <div
                    key={file.path}
                    className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                  >
                    <button
                      type="button"
                      onClick={() => setCollapsedPaths((prev) => ({ ...prev, [file.path]: !isCollapsed }))}
                      className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-medium text-[var(--text-primary)]">
                        {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        <span className="truncate">{file.path}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                        <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                        <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                      </span>
                    </button>
                    {!isCollapsed && (
                      <div className="border-t border-[var(--border-subtle)] font-mono text-[10.5px] leading-[1.45]">
                        {file.binary ? (
                          <div className="px-2.5 py-1.5 text-[var(--text-muted)]">
                            {isZh ? "二进制文件变更" : "Binary file"}
                          </div>
                        ) : file.hunks.length > 0 ? (
                          file.hunks.map((hunk, hIdx) => (
                            <div key={hIdx}>
                              <div className="bg-[var(--bg-elevated)]/60 px-2.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {hunk.header}
                              </div>
                              {hunk.lines.slice(0, 80).map((line, lIdx) => {
                                const rowCls =
                                  line.type === "add"
                                    ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]"
                                    : line.type === "del"
                                      ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]"
                                      : "text-[var(--text-secondary)]";
                                return (
                                  <div key={lIdx} className={`flex whitespace-pre-wrap break-all px-2.5 ${rowCls}`}>
                                    <span className="mr-2 w-8 shrink-0 select-none text-right opacity-60">
                                      {line.newLine ?? line.oldLine ?? ""}
                                    </span>
                                    <span className="mr-1.5 select-none">
                                      {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                                    </span>
                                    <span className="min-w-0 flex-1">{line.content}</span>
                                  </div>
                                );
                              })}
                            </div>
                          ))
                        ) : file.patch ? (
                          <pre className="whitespace-pre-wrap p-2 text-[var(--text-secondary)]">{file.patch}</pre>
                        ) : null}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
};
