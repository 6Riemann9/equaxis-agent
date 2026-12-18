/**
 * 基于 `@pierre/diffs` 的高性能变更 Hunk 渲染组件与有界 Web Worker 池提供者。
 *
 * 性能优化设计：
 * 1. 模块级稳定 Worker 池配置 + `React.memo`，防止父组件重渲染导致 Worker 池抖动；
 * 2. 视口懒挂载（`IntersectionObserver`, 320px 预加载缓冲带）：打开多文件大 Diff 时首帧仅挂载屏幕内 Hunk，
 *    视口外仅占预估高度，消除一次性创建数十个 Shadow DOM 引发的掉帧；
 * 3. `FileDiffMetadata` 内容签名有界 LRU 缓存 + `diffOptions` / `EMPTY_ANNOTATIONS` 引用稳定化 + `React.memo`，
 *    彻底杜绝无关交互触发全量 Shadow DOM 重建与 Worker 重复分词；
 * 4. 长行分词与词级 diff 上限保护（`tokenizeMaxLineLength: 300`, `maxLineDiffLength: 300`），防止 lockfile/压缩行卡顿；
 * 5. SSR 阶段安全渲染轻量静态视图，无 Worker / DOM 依赖。
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { FileDiff, WorkerPoolContextProvider } from "@pierre/diffs/react";
import type { DiffLineAnnotation, FileDiffMetadata } from "@pierre/diffs";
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
const MAX_LINE_HIGHLIGHT_LEN = 300;
const EMPTY_ANNOTATIONS: DiffLineAnnotation<PierreCommentAnnotationMeta>[] = [];

// 有界 LRU 缓存 FileDiffMetadata，避免每次父组件重渲染重复 parsePatchFiles
const MAX_META_CACHE = 256;
const metadataCache = new Map<string, FileDiffMetadata | null>();

function computeHunkContentSignature(
  filePath: string,
  fileStatus: GitDiffFile["status"],
  hunk: ProcessedDiffHunk
): string {
  const len = hunk.lines.length;
  const first = len > 0 ? hunk.lines[0].content.slice(0, 48) : "";
  const last = len > 1 ? hunk.lines[len - 1].content.slice(0, 48) : "";
  const mid = len > 2 ? hunk.lines[len >> 1].content.slice(0, 48) : "";
  return `${filePath}|${fileStatus}|${hunk.rawHunkIndex}|${hunk.oldStart}:${hunk.newStart}|${len}|${first}|${mid}|${last}`;
}

function getCachedPierreMetadata(
  filePath: string,
  fileStatus: GitDiffFile["status"],
  hunk: ProcessedDiffHunk
): FileDiffMetadata | null {
  const key = computeHunkContentSignature(filePath, fileStatus, hunk);
  if (metadataCache.has(key)) {
    return metadataCache.get(key) ?? null;
  }
  const meta = buildPierreHunkMetadata(filePath, hunk, fileStatus);
  if (metadataCache.size >= MAX_META_CACHE) {
    const oldestKey = metadataCache.keys().next().value;
    if (oldestKey !== undefined) metadataCache.delete(oldestKey);
  }
  metadataCache.set(key, meta);
  return meta;
}

let workerErrorLogged = false;
const SHARED_WORKER_POOL_OPTIONS = CAN_USE_WORKER
  ? {
      workerFactory: () =>
        new Worker(new URL("./pierre-diff.worker.ts", import.meta.url), {
          type: "module"
        }),
      poolSize: resolvePierreWorkerPoolSize(
        typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 2
      ),
      onWorkerError: (event: ErrorEvent | Event) => {
        event.preventDefault?.();
        if (!workerErrorLogged) {
          workerErrorLogged = true;
          console.warn("[PierreDiff] Worker failed to start; falling back to main thread", event);
        }
      }
    }
  : null;

const PierreDiffWorkerPoolInner: React.FC<{
  brandTheme: BrandThemeId;
  children: React.ReactNode;
}> = React.memo(({ brandTheme, children }) => {
  ensureEquaxisPierreThemesRegistered();
  const themeInfo = useMemo(() => resolveEquaxisPierreTheme(brandTheme), [brandTheme]);

  const highlighterOptions = useMemo(
    () => ({
      theme: themeInfo.themeName,
      preferredHighlighter: "shiki-js" as const,
      lineDiffType: "word-alt" as const,
      tokenizeMaxLineLength: MAX_LINE_HIGHLIGHT_LEN,
      maxLineDiffLength: MAX_LINE_HIGHLIGHT_LEN
    }),
    [themeInfo.themeName]
  );

  if (!SHARED_WORKER_POOL_OPTIONS) {
    return <>{children}</>;
  }

  return (
    <WorkerPoolContextProvider
      poolOptions={SHARED_WORKER_POOL_OPTIONS}
      highlighterOptions={highlighterOptions}
    >
      {children}
    </WorkerPoolContextProvider>
  );
});

/** 为 ChangesPane 提供有界 1–2 线程的 @pierre/diffs 高亮 Worker 池（纯 JS 正则引擎，零 WASM）。 */
export const PierreDiffPoolProvider: React.FC<{
  brandTheme: BrandThemeId;
  children: React.ReactNode;
}> = React.memo(({ brandTheme, children }) => {
  if (!CAN_USE_WORKER) {
    return <>{children}</>;
  }
  return <PierreDiffWorkerPoolInner brandTheme={brandTheme}>{children}</PierreDiffWorkerPoolInner>;
});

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

const PierreHunkDiffViewImpl: React.FC<PierreHunkDiffViewProps> = ({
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
  const containerRef = useRef<HTMLDivElement>(null);
  const [enteredViewport, setEnteredViewport] = useState(!IS_BROWSER);

  // 视口懒挂载：仅当 Hunk 进入可视区域上下 320px 缓冲带时才创建 Shadow DOM 与提交高亮任务
  useEffect(() => {
    if (!IS_BROWSER || enteredViewport) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setEnteredViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setEnteredViewport(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: "320px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [enteredViewport]);

  const latestRef = useRef({ filePath, hunk, onOpenDraftForLine, renderCommentBoxes });
  latestRef.current = { filePath, hunk, onOpenDraftForLine, renderCommentBoxes };

  const hunkSig = computeHunkContentSignature(filePath, fileStatus, hunk);
  const fileDiff = useMemo(
    () => (enteredViewport ? getCachedPierreMetadata(filePath, fileStatus, hunk) : null),
    // hunkSig 精确代表内容，避免父组件重建 hunk 对象导致重复 parsePatchFiles
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enteredViewport, hunkSig]
  );

  const annotations = useMemo(() => {
    const collected = collectHunkAnnotations(filePath, hunk, reviewComments, draft);
    return collected.length === 0 ? EMPTY_ANNOTATIONS : collected;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hunkSig, reviewComments, draft]);

  const themeInfo = useMemo(() => resolveEquaxisPierreTheme(brandTheme), [brandTheme]);

  // diffOptions 引用严格稳定：仅在布局模式、折行或品牌主题切换时变更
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
      tokenizeMaxLineLength: MAX_LINE_HIGHLIGHT_LEN,
      maxLineDiffLength: MAX_LINE_HIGHLIGHT_LEN,
      enableGutterUtility: true,
      onGutterUtilityClick: (range: { start: number; side?: "deletions" | "additions" }) => {
        const cur = latestRef.current;
        const side: "old" | "new" = range.side === "deletions" ? "old" : "new";
        const snippet = findHunkLineContent(cur.hunk, side, range.start);
        cur.onOpenDraftForLine(cur.filePath, side, range.start, snippet);
      },
      onLineNumberClick: (props: { lineNumber: number; annotationSide: "deletions" | "additions" }) => {
        const cur = latestRef.current;
        const side: "old" | "new" = props.annotationSide === "deletions" ? "old" : "new";
        const snippet = findHunkLineContent(cur.hunk, side, props.lineNumber);
        cur.onOpenDraftForLine(cur.filePath, side, props.lineNumber, snippet);
      }
    }),
    [layoutMode, wordWrap, themeInfo]
  );

  if (!IS_BROWSER) {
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

  if (!enteredViewport || !fileDiff) {
    const estHeightPx = Math.max(24, hunk.lines.length * 20);
    return (
      <div
        ref={containerRef}
        data-testid="pierre-diff-placeholder"
        style={{ minHeight: `${estHeightPx}px`, contain: "layout style" }}
        className="w-full bg-[var(--bg-canvas)]"
      />
    );
  }

  ensureEquaxisPierreThemesRegistered();

  return (
    <div
      ref={containerRef}
      data-testid="pierre-diff-hunk"
      style={{ contain: "layout style" }}
      className="w-full overflow-hidden"
    >
      <FileDiff<PierreCommentAnnotationMeta>
        fileDiff={fileDiff}
        options={diffOptions}
        lineAnnotations={annotations}
        renderAnnotation={(ann) => {
          const meta = ann.metadata;
          if (!meta) return null;
          return (
            <div className="font-sans">
              {latestRef.current.renderCommentBoxes(latestRef.current.filePath, meta.side, meta.line)}
            </div>
          );
        }}
      />
    </div>
  );
};

function hasMatchingFileComment(
  comments: readonly InlineReviewComment[],
  filePath: string
): boolean {
  for (const c of comments) {
    if (c.filePath === filePath) return true;
  }
  return false;
}

/** 渲染单个 Diff Hunk：通过精确 memo 比较隔离无关状态重渲染，保证大 Diff 滚动不掉帧。 */
export const PierreHunkDiffView = React.memo(PierreHunkDiffViewImpl, (prev, next) => {
  if (
    prev.filePath !== next.filePath ||
    prev.fileStatus !== next.fileStatus ||
    prev.layoutMode !== next.layoutMode ||
    prev.wordWrap !== next.wordWrap ||
    prev.brandTheme !== next.brandTheme
  ) {
    return false;
  }
  if (
    computeHunkContentSignature(prev.filePath, prev.fileStatus, prev.hunk) !==
    computeHunkContentSignature(next.filePath, next.fileStatus, next.hunk)
  ) {
    return false;
  }
  const prevDraftHits = prev.draft?.filePath === prev.filePath;
  const nextDraftHits = next.draft?.filePath === next.filePath;
  if (prevDraftHits || nextDraftHits) {
    return false;
  }
  if (prev.reviewComments !== next.reviewComments) {
    if (
      hasMatchingFileComment(prev.reviewComments, prev.filePath) ||
      hasMatchingFileComment(next.reviewComments, next.filePath)
    ) {
      return false;
    }
  }
  return true;
});
