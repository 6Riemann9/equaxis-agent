import React from "react";
import { CheckCircle2, Loader2, Minus, Plus, Quote, RotateCcw, X } from "lucide-react";
import { EqIcon } from "../EquaxisIcons";
import type { GitDiffFile, GitDiffHunk } from "@shared/protocol";
import { type Locale, useT } from "../../lib/i18n";
import type { DiffScopeMode, ProcessedDiffHunk } from "./ChangesDiffHelpers";

const MAX_DIFF_QUOTE_LINES = 120;
const MAX_DIFF_QUOTE_CHARS = 12_000;

export interface DiffHunkQuotePayload {
  startLine: number | null;
  endLine: number | null;
  lineRangeLabel: string | null;
  locationLabel: string;
  quoteText: string;
}

/**
 * 基于单个 Diff Hunk 构造带精确 `path:L<start>-L<end>` 行号定位与统一 diff 片段的引用载荷。
 */
export function buildDiffHunkQuote(params: {
  filePath: string;
  hunk: Pick<GitDiffHunk, "header" | "oldStart" | "oldLines" | "newStart" | "newLines" | "lines">;
  staged?: boolean;
}): DiffHunkQuotePayload | null {
  const cleanFilePath = String(params.filePath ?? "").trim().replace(/\\/g, "/") || "file";
  const hunk = params.hunk;
  const header = String(hunk.header ?? "").trim();
  const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
  if (!header && lines.length === 0) return null;

  let startLine: number | null = null;
  let endLine: number | null = null;
  const newNums = lines
    .map((l) => l.newLine)
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
  if (newNums.length > 0) {
    startLine = Math.min(...newNums);
    endLine = Math.max(...newNums);
  } else if (hunk.newStart > 0 && hunk.newLines > 0) {
    startLine = hunk.newStart;
    endLine = hunk.newStart + hunk.newLines - 1;
  } else {
    const oldNums = lines
      .map((l) => l.oldLine)
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
    if (oldNums.length > 0) {
      startLine = Math.min(...oldNums);
      endLine = Math.max(...oldNums);
    } else if (hunk.oldStart > 0 && hunk.oldLines > 0) {
      startLine = hunk.oldStart;
      endLine = hunk.oldStart + hunk.oldLines - 1;
    }
  }

  const lineRangeLabel =
    startLine !== null && endLine !== null
      ? startLine === endLine
        ? `L${startLine}`
        : `L${startLine}-L${endLine}`
      : null;
  const locationLabel = lineRangeLabel ? `${cleanFilePath}:${lineRangeLabel}` : cleanFilePath;

  const formattedLines: string[] = [];
  if (header) {
    formattedLines.push(header);
  }
  const capped = lines.slice(0, MAX_DIFF_QUOTE_LINES);
  for (const line of capped) {
    const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
    formattedLines.push(`${prefix}${line.content}`);
  }
  if (lines.length > capped.length) {
    formattedLines.push(`... (+${lines.length - capped.length} more lines omitted)`);
  }

  let body = formattedLines.join("\n");
  if (body.length > MAX_DIFF_QUOTE_CHARS) {
    body = `${body.slice(0, MAX_DIFF_QUOTE_CHARS).trimEnd()}\n... (truncated)`;
  }

  const fence = body.includes("```") ? "````" : "```";
  return {
    startLine,
    endLine,
    lineRangeLabel,
    locationLabel,
    quoteText: `${locationLabel}\n${fence}diff\n${body}\n${fence}`
  };
}

export const DiffScopeSwitch: React.FC<{
  diffScope: DiffScopeMode;
  stagedFileCount: number;
  locale: Locale;
  onChange: (scope: DiffScopeMode) => void;
}> = ({ diffScope, stagedFileCount, locale, onChange }) => {
  const t = useT(locale);
  return (
    <div
      role="tablist"
      aria-label={t("ccs.changes.scopeSwitchAria")}
      className="inline-flex h-5 shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] p-0.5 text-[10.5px]"
    >
      <button
        type="button"
        role="tab"
        aria-selected={diffScope === "unstaged"}
        data-testid="changes-scope-unstaged-btn"
        onClick={() => onChange("unstaged")}
        className={`inline-flex h-4 items-center whitespace-nowrap rounded px-1.5 font-medium transition-colors ${
          diffScope === "unstaged"
            ? "bg-[var(--bg-elevated)] text-[var(--accent-primary)]"
            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        }`}
      >
        {t("ccs.changes.scopeUnstaged")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={diffScope === "staged"}
        data-testid="changes-scope-staged-btn"
        onClick={() => onChange("staged")}
        className={`inline-flex h-4 items-center gap-1 whitespace-nowrap rounded px-1.5 font-medium transition-colors ${
          diffScope === "staged"
            ? "bg-[var(--bg-elevated)] text-[var(--accent-primary)]"
            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        }`}
      >
        <span>{t("ccs.changes.scopeStaged")}</span>
        {stagedFileCount > 0 && (
          <span className="tabular-nums font-mono text-[9.5px] opacity-85">{stagedFileCount}</span>
        )}
      </button>
    </div>
  );
};

export const DiffScopeEmptyState: React.FC<{
  diffScope: DiffScopeMode;
  stagedFileCount: number;
  refreshing: boolean;
  locale: Locale;
  onSwitchScope: (scope: DiffScopeMode) => void;
  onRefresh: () => void;
}> = ({ diffScope, stagedFileCount, refreshing, locale, onSwitchScope, onRefresh }) => {
  const t = useT(locale);
  return (
    <div className="flex h-full flex-col items-center justify-center p-6 text-center font-sans">
      <CheckCircle2 className="mb-2.5 h-8 w-8 text-[var(--status-ok)]/85" />
      <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
        {diffScope === "staged"
          ? t("ccs.changes.noStagedChanges")
          : stagedFileCount > 0
            ? t("ccs.changes.noUnstagedChanges")
            : t("diffNoChanges")}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
        {diffScope === "unstaged" && stagedFileCount > 0 && (
          <button
            type="button"
            data-testid="changes-empty-switch-staged-btn"
            onClick={() => onSwitchScope("staged")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20"
          >
            <span>{t("ccs.changes.viewStagedChanges", { count: stagedFileCount })}</span>
          </button>
        )}
        {diffScope === "staged" && (
          <button
            type="button"
            data-testid="changes-empty-switch-unstaged-btn"
            onClick={() => onSwitchScope("unstaged")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <span>{t("ccs.changes.viewUnstagedChanges")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <EqIcon name="refresh-cw" size={12} className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
          <span>{t("ccs.changes.refreshChanges")}</span>
        </button>
      </div>
    </div>
  );
};

export interface DiffHunkHeaderBarProps {
  filePath: string;
  fileStatus: GitDiffFile["status"];
  hunk: ProcessedDiffHunk;
  locale: Locale;
  staged: boolean;
  canStageHunk: boolean;
  isStaging: boolean;
  stageDisabled?: boolean;
  isConfirmingDiscard: boolean;
  isDiscarding: boolean;
  onStageHunk: () => void;
  onQuoteHunk: () => void;
  onRequestDiscard: () => void;
  onConfirmDiscard: () => void;
  onCancelDiscard: () => void;
}

/**
 * 单个 Diff Hunk 顶栏操作条：提供局部暂存/取消暂存、一键引用到对话与二次确认丢弃。
 */
export const DiffHunkHeaderBar: React.FC<DiffHunkHeaderBarProps> = ({
  fileStatus,
  hunk,
  locale,
  staged,
  canStageHunk,
  isStaging,
  stageDisabled = false,
  isConfirmingDiscard,
  isDiscarding,
  onStageHunk,
  onQuoteHunk,
  onRequestDiscard,
  onConfirmDiscard,
  onCancelDiscard
}) => {
  const t = useT(locale);
  const busy = isStaging || isDiscarding;
  const stageLabel = isStaging
    ? staged
      ? t("ccs.changes.unstagingHunk")
      : t("ccs.changes.stagingHunk")
    : staged
      ? t("ccs.changes.unstageHunk")
      : t("ccs.changes.stageHunk");
  const stageAriaLabel = staged ? t("ccs.changes.unstageHunk") : t("ccs.changes.stageHunk");

  return (
    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/45 px-3 py-0.5 text-[10.5px] text-[var(--accent-primary)]">
      <span className="min-w-0 truncate">{hunk.header}</span>
      <div className="flex shrink-0 items-center gap-1 font-sans">
        <button
          type="button"
          data-testid="diff-hunk-quote-btn"
          data-hunk-index={hunk.rawHunkIndex}
          onClick={onQuoteHunk}
          title={t("ccs.changes.quoteHunkTitle")}
          aria-label={t("ccs.changes.quoteHunk")}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent-primary)]"
        >
          <Quote className="h-2.5 w-2.5" />
          <span>{t("ccs.changes.quoteHunk")}</span>
        </button>

        {canStageHunk && fileStatus === "modified" && (
          <button
            type="button"
            data-testid="diff-hunk-stage-btn"
            data-hunk-index={hunk.rawHunkIndex}
            data-stage-mode={staged ? "unstage" : "stage"}
            disabled={busy || stageDisabled}
            aria-busy={isStaging || undefined}
            aria-label={stageAriaLabel}
            title={stageAriaLabel}
            onClick={onStageHunk}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              staged
                ? "text-[var(--status-warn)] hover:bg-[var(--status-warn-soft)]"
                : "text-[var(--status-ok)] hover:bg-[var(--status-ok)]/15"
            }`}
          >
            {isStaging ? (
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
            ) : staged ? (
              <Minus className="h-2.5 w-2.5" />
            ) : (
              <Plus className="h-2.5 w-2.5" />
            )}
            <span>{stageLabel}</span>
          </button>
        )}

        {!staged && fileStatus === "modified" && (
          isConfirmingDiscard ? (
            <>
              <button
                type="button"
                data-testid={`diff-hunk-confirm-btn-${hunk.rawHunkIndex}`}
                disabled={busy}
                onClick={onConfirmDiscard}
                className="rounded-md border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20 disabled:opacity-50"
              >
                {t("diffDiscardHunkConfirm")}
              </button>
              <button
                type="button"
                onClick={onCancelDiscard}
                aria-label={t("diffCommentCancel")}
                className="rounded-md p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid={`diff-hunk-discard-btn-${hunk.rawHunkIndex}`}
              disabled={busy}
              onClick={onRequestDiscard}
              title={t("diffDiscardHunk")}
              aria-label={t("diffDiscardHunk")}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-50"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              <span>{t("diffDiscardHunk")}</span>
            </button>
          )
        )}
      </div>
    </div>
  );
};
