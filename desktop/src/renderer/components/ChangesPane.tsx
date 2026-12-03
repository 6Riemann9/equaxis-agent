import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  Columns2,
  FilePenLine,
  GitCompare,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
  Send,
  Sparkles,
  Trash2,
  X,
  Zap
} from "lucide-react";
import type { GitDiffFile, GitDiffLine } from "@shared/protocol";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

type DiffLayoutMode = "unified" | "split";

interface SplitRow {
  left: GitDiffLine | null;
  right: GitDiffLine | null;
}

function buildSplitRows(lines: GitDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    const dels: GitDiffLine[] = [];
    const adds: GitDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null
      });
    }
  }
  return rows;
}

interface ActiveDraft {
  filePath: string;
  side: "old" | "new";
  line: number;
  codeSnippet: string;
}

export const ChangesPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const reviewComments = useDesktopStore((s) => s.reviewComments);
  const addReviewComment = useDesktopStore((s) => s.addReviewComment);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const discardGitFile = useDesktopStore((s) => s.discardGitFile);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);

  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>("unified");
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [draft, setDraft] = useState<ActiveDraft | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const files = useMemo(() => gitDiff?.files ?? [], [gitDiff]);
  const activeFile: GitDiffFile | null = useMemo(() => {
    if (files.length === 0) return null;
    if (selectedFilePath) {
      const found = files.find((f) => f.path === selectedFilePath);
      if (found) return found;
    }
    return files[0];
  }, [files, selectedFilePath]);

  const openDraftForLine = (
    filePath: string,
    side: "old" | "new",
    lineNum: number | null,
    content: string
  ) => {
    if (lineNum === null) return;
    setDraft({
      filePath,
      side,
      line: lineNum,
      codeSnippet: content
    });
    setCommentBody("");
  };

  const submitDraft = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || !commentBody.trim()) return;
    addReviewComment({
      filePath: draft.filePath,
      side: draft.side,
      line: draft.line,
      body: commentBody.trim(),
      codeSnippet: draft.codeSnippet
    });
    setDraft(null);
    setCommentBody("");
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshGit();
    } finally {
      setRefreshing(false);
    }
  };

  const renderCommentBoxes = (filePath: string, side: "old" | "new", lineNum: number | null) => {
    if (lineNum === null) return null;
    const matchingComments = reviewComments.filter(
      (c) => c.filePath === filePath && c.side === side && c.line === lineNum
    );
    const isDrafting =
      draft && draft.filePath === filePath && draft.side === side && draft.line === lineNum;

    if (matchingComments.length === 0 && !isDrafting) return null;

    return (
      <div className="border-y border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-2 font-sans">
        {matchingComments.map((c) => (
          <div
            key={c.id}
            className="mb-1.5 flex items-start justify-between gap-2 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11.5px]"
          >
            <div className="min-w-0">
              <div className="font-mono text-[10px] text-[var(--accent-primary)]">
                L{c.line} ({c.side})
              </div>
              <div className="mt-0.5 text-[var(--text-primary)]">{c.body}</div>
            </div>
            <button
              type="button"
              onClick={() => removeReviewComment(c.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        ))}

        {isDrafting && draft && (
          <form
            onSubmit={submitDraft}
            className="rounded-lg border border-[var(--accent-primary)]/50 bg-[var(--bg-surface)] p-2"
          >
            <textarea
              autoFocus
              rows={2}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDraft(null);
                } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  submitDraft(e);
                }
              }}
              placeholder={translate(locale, "diffCommentPlaceholder", { line: draft.line })}
              className="w-full resize-none bg-transparent font-sans text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="rounded px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {translate(locale, "diffCommentCancel")}
              </button>
              <button
                type="submit"
                disabled={!commentBody.trim()}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-40"
              >
                <MessageSquarePlus className="h-3 w-3" />
                {translate(locale, "diffCommentSave")}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  };

  if (gitDiff === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-canvas)] p-6 text-center">
        <RefreshCw className="mb-2.5 h-6 w-6 animate-spin text-[var(--accent-primary)]/85" />
        <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
          {locale === "zh" ? "正在扫描 Git 变更..." : "Scanning Git changes..."}
        </p>
      </div>
    );
  }

  if (files.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-canvas)] p-6 text-center">
        <CheckCircle2 className="mb-2.5 h-8 w-8 text-[var(--status-ok)]/85" />
        <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
          {translate(locale, "diffNoChanges")}
        </p>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
          <span>{locale === "zh" ? "刷新变更" : "Refresh"}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="tabular-nums text-[11.5px] font-medium text-[var(--text-secondary)]">
            {files.length} {translate(locale, "diffFilesCount")}
          </span>
          <span className="tabular-nums font-mono text-[11px] font-medium text-[var(--diff-add-text)]">
            +{gitDiff?.added ?? 0}
          </span>
          <span className="tabular-nums font-mono text-[11px] font-medium text-[var(--diff-del-text)]">
            -{gitDiff?.removed ?? 0}
          </span>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            title={locale === "zh" ? "刷新 Git Diff" : "Refresh Git Diff"}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Unified / Side-by-Side Toggle */}
          <div className="flex overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <button
              type="button"
              onClick={() => setLayoutMode("unified")}
              className={`inline-flex items-center gap-1 px-2 py-1 text-[10.5px] font-medium transition-colors ${
                layoutMode === "unified"
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Rows2 className="h-3 w-3" />
              <span>{translate(locale, "diffUnified")}</span>
            </button>
            <button
              type="button"
              onClick={() => setLayoutMode("split")}
              className={`inline-flex items-center gap-1 border-l border-[var(--border-subtle)] px-2 py-1 text-[10.5px] font-medium transition-colors ${
                layoutMode === "split"
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Columns2 className="h-3 w-3" />
              <span>{translate(locale, "diffSplit")}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() =>
              void sendPrompt(
                locale === "zh"
                  ? "/code-review 请审查当前工作区全部 Git Diff 变更，重点排查逻辑缺陷、边界与安全问题。"
                  : "/code-review Please review all current Git diff changes for bugs, edge cases, and security issues."
              )
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]"
          >
            <Sparkles className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>/code-review</span>
          </button>

          <button
            type="button"
            onClick={() =>
              void sendPrompt(
                locale === "zh"
                  ? "/ultrareview 请对当前工作区 Git Diff 执行深度多维度审查（并发安全、边界条件、性能瓶颈与架构一致性）。"
                  : "/ultrareview Perform a deep multi-angle code review of the current Git diff covering concurrency, edge cases, performance, and architecture."
              )
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-elevated)]"
          >
            <Zap className="h-3 w-3 text-[var(--status-warn)]" />
            <span>/ultrareview</span>
          </button>
        </div>
      </div>

      {/* Queued Inline Comments Immediate Send Bar */}
      {reviewComments.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--accent-primary)]/25 bg-[var(--accent-soft)] px-3 py-1.5">
          <span className="text-[11px] font-medium text-[var(--text-primary)]">
            {reviewComments.length} {translate(locale, "queuedReviewComments")}
          </span>
          <button
            type="button"
            onClick={() =>
              void sendPrompt(
                locale === "zh"
                  ? "请根据以下精确到代码行的评审意见定向修改代码："
                  : "Please update the code according to these line-level review comments:"
              )
            }
            className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[10.5px] font-medium text-white hover:bg-[var(--accent-hover)]"
          >
            <Send className="h-3 w-3" />
            {translate(locale, "diffSendCommentsNow", { count: reviewComments.length })}
          </button>
        </div>
      )}

      {/* Changed File Strip */}
      <div className="max-h-36 space-y-0.5 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/30 p-1.5">
        {files.map((file) => {
          const active = activeFile?.path === file.path;
          return (
            <div
              key={file.path}
              className={`group flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11.5px] transition-colors ${
                active
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <button
                type="button"
                onClick={() => setSelectedFilePath(file.path)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <GitCompare className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                <span className="truncate font-mono text-[11px]">{file.path}</span>
              </button>

              <div className="flex shrink-0 items-center gap-1.5">
                <span className="tabular-nums font-mono text-[10.5px]">
                  <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                  <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                </span>
                {file.status !== "deleted" && (
                  <button
                    type="button"
                    onClick={() => void openFileEditor(file.path)}
                    title={locale === "zh" ? "在编辑器中打开" : "Open in editor"}
                    className="rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:opacity-100"
                  >
                    <FilePenLine className="h-3 w-3" />
                  </button>
                )}
                {confirmDiscardPath === file.path ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDiscardPath(null);
                        void discardGitFile(file.path);
                      }}
                      className="rounded bg-[var(--status-danger)] px-1.5 py-0.5 text-[10px] font-medium text-white"
                    >
                      {translate(locale, "diffDiscard")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDiscardPath(null)}
                      className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDiscardPath(file.path)}
                    title={translate(locale, "diffDiscard")}
                    className="rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] group-hover:opacity-100"
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Diff Hunks Area */}
      <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-input)]/40 font-mono text-[11.5px] leading-[1.58]">
        {activeFile && activeFile.binary ? (
          <div className="p-4 text-[12px] text-[var(--text-muted)]">
            {translate(locale, "diffBinary")}
          </div>
        ) : activeFile ? (
          activeFile.hunks.map((hunk, hIdx) => (
            <div key={`${activeFile.path}-hunk-${hIdx}`} className="border-b border-[var(--border-subtle)]">
              <div className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1 text-[10.5px] text-[var(--accent-primary)]">
                {hunk.header}
              </div>

              {layoutMode === "unified" ? (
                <div>
                  {hunk.lines.map((line, lIdx) => {
                    const side: "old" | "new" = line.type === "del" ? "old" : "new";
                    const targetLine = side === "old" ? line.oldLine : line.newLine;
                    const rowBg =
                      line.type === "add"
                        ? "bg-[var(--diff-add-bg)]"
                        : line.type === "del"
                          ? "bg-[var(--diff-del-bg)]"
                          : "";
                    const sign =
                      line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                    const signColor =
                      line.type === "add"
                        ? "text-[var(--diff-add-text)]"
                        : line.type === "del"
                          ? "text-[var(--diff-del-text)]"
                          : "text-[var(--text-muted)]";

                    return (
                      <React.Fragment key={`${hIdx}-${lIdx}`}>
                        <div className={`group flex items-stretch hover:brightness-105 ${rowBg}`}>
                          <span className="tabular-nums w-10 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                            {line.oldLine ?? ""}
                          </span>
                          <span className="tabular-nums w-10 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                            {line.newLine ?? ""}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              openDraftForLine(activeFile.path, side, targetLine, line.content)
                            }
                            title={translate(locale, "diffAddComment")}
                            className="flex w-6 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 transition-opacity hover:bg-[var(--accent-soft)] group-hover:opacity-100"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                          <span className={`w-4 shrink-0 select-none text-center ${signColor}`}>
                            {sign}
                          </span>
                          <pre className="m-0 flex-1 overflow-x-auto whitespace-pre pr-3 text-[var(--text-primary)]">
                            {line.content}
                          </pre>
                        </div>
                        {renderCommentBoxes(activeFile.path, side, targetLine)}
                      </React.Fragment>
                    );
                  })}
                </div>
              ) : (
                <div>
                  {buildSplitRows(hunk.lines).map((row, rIdx) => (
                    <React.Fragment key={`${hIdx}-split-${rIdx}`}>
                      <div className="grid grid-cols-2 divide-x divide-[var(--border-subtle)]">
                        {/* Left (old) */}
                        <div
                          className={`group flex min-w-0 items-stretch ${
                            row.left?.type === "del" ? "bg-[var(--diff-del-bg)]" : ""
                          }`}
                        >
                          <span className="tabular-nums w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                            {row.left?.oldLine ?? ""}
                          </span>
                          {row.left ? (
                            <button
                              type="button"
                              onClick={() =>
                                openDraftForLine(
                                  activeFile.path,
                                  "old",
                                  row.left?.oldLine ?? null,
                                  row.left?.content ?? ""
                                )
                              }
                              title={translate(locale, "diffAddComment")}
                              className="flex w-5 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 group-hover:opacity-100"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          ) : (
                            <span className="w-5 shrink-0" />
                          )}
                          <pre className="m-0 min-w-0 flex-1 overflow-x-auto whitespace-pre pr-2 text-[var(--text-primary)]">
                            {row.left?.content ?? ""}
                          </pre>
                        </div>

                        {/* Right (new) */}
                        <div
                          className={`group flex min-w-0 items-stretch ${
                            row.right?.type === "add" ? "bg-[var(--diff-add-bg)]" : ""
                          }`}
                        >
                          <span className="tabular-nums w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                            {row.right?.newLine ?? ""}
                          </span>
                          {row.right ? (
                            <button
                              type="button"
                              onClick={() =>
                                openDraftForLine(
                                  activeFile.path,
                                  "new",
                                  row.right?.newLine ?? null,
                                  row.right?.content ?? ""
                                )
                              }
                              title={translate(locale, "diffAddComment")}
                              className="flex w-5 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 group-hover:opacity-100"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          ) : (
                            <span className="w-5 shrink-0" />
                          )}
                          <pre className="m-0 min-w-0 flex-1 overflow-x-auto whitespace-pre pr-2 text-[var(--text-primary)]">
                            {row.right?.content ?? ""}
                          </pre>
                        </div>
                      </div>
                      {row.left && renderCommentBoxes(activeFile.path, "old", row.left.oldLine)}
                      {row.right &&
                        row.right.type !== "context" &&
                        renderCommentBoxes(activeFile.path, "new", row.right.newLine)}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          ))
        ) : null}
      </div>
    </div>
  );
};
