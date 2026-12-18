/**
 * 基于 `@pierre/diffs` 的变更 Hunk 渲染组件与有界 Web Worker 池提供者。
 * - 客户端使用 `@pierre/diffs` 原生 Shadow DOM 渲染 + 词级差异高亮 + 纯 JS 正则 Shiki + 有界 1–2 Web Worker 池；
 * - 完整承接行号槽 `+` 新建批注、行内评论渲染、Unified/Split 与折行切换、三套品牌主题对齐；
 * - SSR 阶段安全渲染轻量静态视图，无 Worker / DOM 依赖且保持全部测试契约。
 */

import React, { useCallback, useMemo } from "react";
import { Plus } from "lucide-react";
import { FileDiff, WorkerPoolContextProvider } from "@pierre/diffs/react";
import type { BrandThemeId, GitDiffFile, InlineReviewComment } from "@shared/protocol";
import {
  buildSplitRows,
  type ActiveDraft,
  type DiffLayoutMode,
  type ProcessedDiffHunk
} from "./ChangesDiffHelpers";
import {
  buildPierreHunkMetadata,
  collectHunkAnnotations,
  findHunkLineContent,
  resolvePierreWorkerPoolSize,
  type PierreCommentAnnotationMeta
} from "./pierre-diff-adapter";
import { ensureEquaxisPierreThemesRegistered, resolveEquaxisPierreTheme } from "./pierre-theme";

const IS_BROWSER = typeof window !== "undefined";
const CAN_USE_WORKER = IS_BROWSER && typeof Worker !== "undefined";

const PierreDiffWorkerPoolInner: React.FC<{
  brandTheme: BrandThemeId;
  children: React.ReactNode;
}> = ({ brandTheme, children }) => {
  ensureEquaxisPierreThemesRegistered();
  const themeInfo = resolveEquaxisPierreTheme(brandTheme);
  const poolSize = resolvePierreWorkerPoolSize(
    typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 2
  );

  const poolOptions = useMemo(
    () => ({
      workerFactory: () =>
        new Worker(new URL("./pierre-diff.worker.ts", import.meta.url), {
          type: "module"
        }),
      poolSize,
      onWorkerError: (event: ErrorEvent | Event) => {
        event.preventDefault?.();
      }
    }),
    [poolSize]
  );

  const highlighterOptions = useMemo(
    () => ({
      theme: themeInfo.themeName,
      preferredHighlighter: "shiki-js" as const,
      lineDiffType: "word-alt" as const
    }),
    [themeInfo.themeName]
  );

  return (
    <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
      {children}
    </WorkerPoolContextProvider>
  );
};

/** 为 ChangesPane 提供有界 1–2 线程的 @pierre/diffs 高亮 Worker 池（纯 JS 正则引擎，零 WASM）。 */
export const PierreDiffPoolProvider: React.FC<{
  brandTheme: BrandThemeId;
  children: React.ReactNode;
}> = ({ brandTheme, children }) => {
  if (!CAN_USE_WORKER) {
    return <>{children}</>;
  }
  return <PierreDiffWorkerPoolInner brandTheme={brandTheme}>{children}</PierreDiffWorkerPoolInner>;
};

export interface PierreHunkDiffViewProps {
  filePath: string;
  fileStatus: GitDiffFile["status"];
  hunk: ProcessedDiffHunk;
  layoutMode: DiffLayoutMode;
  wordWrap: boolean;
  brandTheme: BrandThemeId;
  reviewComments: readonly InlineReviewComment[];
  draft: ActiveDraft | null;
  addCommentLabel: string;
  onOpenDraftForLine: (
    filePath: string,
    side: "old" | "new",
    line: number | null,
    codeSnippet: string
  ) => void;
  renderCommentBoxes: (filePath: string, side: "old" | "new", line: number | null) => React.ReactNode;
}

/** 渲染单个 Diff Hunk：客户端使用 `@pierre/diffs` `<FileDiff>`，SSR 阶段使用语义静态回退。 */
export const PierreHunkDiffView: React.FC<PierreHunkDiffViewProps> = ({
  filePath,
  fileStatus,
  hunk,
  layoutMode,
  wordWrap,
  brandTheme,
  reviewComments,
  draft,
  addCommentLabel,
  onOpenDraftForLine,
  renderCommentBoxes
}) => {
  const fileDiff = useMemo(
    () => buildPierreHunkMetadata(filePath, hunk, fileStatus),
    [filePath, hunk, fileStatus]
  );

  const annotations = useMemo(
    () => collectHunkAnnotations(filePath, hunk, reviewComments, draft),
    [filePath, hunk, reviewComments, draft]
  );

  const handleOpenBySideAndLine = useCallback(
    (annotationSide: "deletions" | "additions", lineNumber: number) => {
      const side: "old" | "new" = annotationSide === "deletions" ? "old" : "new";
      const snippet = findHunkLineContent(hunk, side, lineNumber);
      onOpenDraftForLine(filePath, side, lineNumber, snippet);
    },
    [filePath, hunk, onOpenDraftForLine]
  );

  const themeInfo = useMemo(() => resolveEquaxisPierreTheme(brandTheme), [brandTheme]);

  const diffOptions = useMemo(
    () => ({
      diffStyle: layoutMode,
      overflow: (wordWrap ? "wrap" : "scroll") as "wrap" | "scroll",
      theme: themeInfo.themeName,
      themeType: themeInfo.themeType,
      unsafeCSS: themeInfo.unsafeCSS,
      disableFileHeader: true,
      hunkSeparators: "simple" as const,
      lineDiffType: "word-alt" as const,
      preferredHighlighter: "shiki-js" as const,
      enableGutterUtility: true,
      onGutterUtilityClick: (range: { start: number; side?: "deletions" | "additions" }) => {
        handleOpenBySideAndLine(range.side ?? "additions", range.start);
      },
      onLineNumberClick: (props: { lineNumber: number; annotationSide: "deletions" | "additions" }) => {
        handleOpenBySideAndLine(props.annotationSide, props.lineNumber);
      }
    }),
    [layoutMode, wordWrap, themeInfo, handleOpenBySideAndLine]
  );

  if (!IS_BROWSER || !fileDiff) {
    // SSR / 无 DOM 环境下安全渲染轻量静态 Diff 与内联批注，保持与客户端一致的测试契约
    if (layoutMode === "unified") {
      return (
        <div
          data-testid="pierre-diff-ssr-hunk"
          className={!wordWrap ? "overflow-x-auto" : ""}
        >
          <div className={!wordWrap ? "w-max min-w-full" : ""}>
            {hunk.lines.map((line, lIdx) => {
              const side: "old" | "new" = line.type === "del" ? "old" : "new";
              const targetLine = side === "old" ? line.oldLine : line.newLine;
              const rowBg =
                line.type === "add"
                  ? "bg-[var(--diff-add-bg)]"
                  : line.type === "del"
                    ? "bg-[var(--diff-del-bg)]"
                    : "";
              const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
              return (
                <React.Fragment key={`ssr-${hunk.rawHunkIndex}-${lIdx}`}>
                  <div className={`group flex items-stretch ${rowBg}`}>
                    <span className="tabular-nums w-10 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                      {line.oldLine ?? ""}
                    </span>
                    <span className="tabular-nums w-10 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                      {line.newLine ?? ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenDraftForLine(filePath, side, targetLine, line.content)}
                      aria-label={addCommentLabel}
                      title={addCommentLabel}
                      className="flex w-6 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 group-hover:opacity-100"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                    <span className="w-4 shrink-0 select-none text-center text-[var(--text-muted)]">
                      {sign}
                    </span>
                    <pre className={`m-0 min-w-0 flex-1 pr-3 text-[var(--text-primary)] ${wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}`}>
                      {line.content}
                    </pre>
                  </div>
                  <div className="sticky left-0 max-w-full">
                    {renderCommentBoxes(filePath, side, targetLine)}
                  </div>
                </React.Fragment>
              );
            })}
          </div>
        </div>
      );
    }

    return (
      <div data-testid="pierre-diff-ssr-hunk">
        {buildSplitRows(hunk.lines).map((row, rIdx) => (
          <React.Fragment key={`ssr-split-${hunk.rawHunkIndex}-${rIdx}`}>
            <div className="grid grid-cols-2 divide-x divide-[var(--border-subtle)]">
              <div className={`flex min-w-0 items-stretch ${row.left?.type === "del" ? "bg-[var(--diff-del-bg)]" : ""}`}>
                <span className="tabular-nums w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                  {row.left?.oldLine ?? ""}
                </span>
                <pre className={`m-0 min-w-0 flex-1 px-2 text-[var(--text-primary)] ${wordWrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto whitespace-pre"}`}>
                  {row.left?.content ?? ""}
                </pre>
              </div>
              <div className={`flex min-w-0 items-stretch ${row.right?.type === "add" ? "bg-[var(--diff-add-bg)]" : ""}`}>
                <span className="tabular-nums w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                  {row.right?.newLine ?? ""}
                </span>
                <pre className={`m-0 min-w-0 flex-1 px-2 text-[var(--text-primary)] ${wordWrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto whitespace-pre"}`}>
                  {row.right?.content ?? ""}
                </pre>
              </div>
            </div>
            {row.left && renderCommentBoxes(filePath, "old", row.left.oldLine)}
            {row.right && renderCommentBoxes(filePath, "new", row.right.newLine)}
          </React.Fragment>
        ))}
      </div>
    );
  }

  ensureEquaxisPierreThemesRegistered();

  return (
    <div data-testid="pierre-diff-hunk" className="w-full overflow-hidden">
      <FileDiff<PierreCommentAnnotationMeta>
        fileDiff={fileDiff}
        options={diffOptions}
        lineAnnotations={annotations}
        renderAnnotation={(ann) => {
          const meta = ann.metadata;
          if (!meta) return null;
          return (
            <div className="font-sans">
              {renderCommentBoxes(filePath, meta.side, meta.line)}
            </div>
          );
        }}
      />
    </div>
  );
};
