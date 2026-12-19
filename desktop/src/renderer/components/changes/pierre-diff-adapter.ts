/**
 * Equaxis `GitDiffFile` / `ProcessedDiffHunk` 到 `@pierre/diffs` `FileDiffMetadata` 与批注的纯函数适配层。
 */

import { parsePatchFiles, type DiffLineAnnotation, type FileDiffMetadata } from "@pierre/diffs";
import type { GitDiffFile, InlineReviewComment } from "@shared/protocol";
import type { ActiveDraft, ProcessedDiffHunk } from "./ChangesDiffHelpers";

export interface PierreCommentAnnotationMeta {
  side: "old" | "new";
  line: number;
}

/** 计算有界 Worker 池大小：始终严格限制在 1..2 之间，避免 Electron 渲染进程线程膨胀。 */
export function resolvePierreWorkerPoolSize(hardwareConcurrency?: number): 1 | 2 {
  const cores = typeof hardwareConcurrency === "number" && Number.isFinite(hardwareConcurrency)
    ? hardwareConcurrency
    : 2;
  return cores >= 4 ? 2 : 1;
}

/**
 * 将单个已过滤/截断的 `ProcessedDiffHunk` 拼装为标准 unified diff patch 字符串，
 * 供 `@pierre/diffs` `parsePatchFiles` 精确解析并保留 Hunk 原始起止行号。
 */
export function buildHunkPatchText(
  filePath: string,
  hunk: ProcessedDiffHunk,
  status: GitDiffFile["status"]
): string {
  const cleanPath = filePath.replace(/\\/g, "/");
  let oldCount = 0;
  let newCount = 0;
  const bodyLines: string[] = [];

  for (const line of hunk.lines) {
    if (line.type === "del") {
      oldCount += 1;
      bodyLines.push(`-${line.content}`);
    } else if (line.type === "add") {
      newCount += 1;
      bodyLines.push(`+${line.content}`);
    } else {
      oldCount += 1;
      newCount += 1;
      bodyLines.push(` ${line.content}`);
    }
  }

  const oldStart =
    status === "added" && oldCount === 0
      ? 0
      : Math.max(oldCount === 0 ? 0 : 1, hunk.oldStart || 1);
  const newStart =
    status === "deleted" && newCount === 0
      ? 0
      : Math.max(newCount === 0 ? 0 : 1, hunk.newStart || 1);

  const oldHeader = status === "added" ? "--- /dev/null" : `--- a/${cleanPath}`;
  const newHeader = status === "deleted" ? "+++ /dev/null" : `+++ b/${cleanPath}`;
  const hunkHeader = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

  return [
    `diff --git a/${cleanPath} b/${cleanPath}`,
    oldHeader,
    newHeader,
    hunkHeader,
    ...bodyLines,
    ""
  ].join("\n");
}

/** 对整个 Hunk 的全部行内容与行号计算双 32 位 FNV-1a 哈希，彻底消除抽样碰撞导致的 Diff 陈旧缓存。 */
export function computeHunkContentHash(hunk: ProcessedDiffHunk): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const feed = (str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= (code ^ (i & 0xff));
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  };
  for (const line of hunk.lines) {
    feed(line.type);
    feed(":");
    feed(String(line.oldLine ?? ""));
    feed(":");
    feed(String(line.newLine ?? ""));
    feed(":");
    feed(line.content);
    feed("\n");
  }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

/** 将单个 `ProcessedDiffHunk` 解析为带稳定 cacheKey 的 `@pierre/diffs` `FileDiffMetadata`。 */
export function buildPierreHunkMetadata(
  filePath: string,
  hunk: ProcessedDiffHunk,
  status: GitDiffFile["status"]
): FileDiffMetadata | null {
  if (!hunk.lines || hunk.lines.length === 0) return null;
  const patchText = buildHunkPatchText(filePath, hunk, status);
  const parsed = parsePatchFiles(patchText);
  const meta = parsed[0]?.files?.[0];
  if (!meta) return null;
  const contentHash = computeHunkContentHash(hunk);
  meta.cacheKey = `${filePath}::${status}::${hunk.rawHunkIndex}::${hunk.oldStart}:${hunk.newStart}:${hunk.lines.length}:${patchText.length}:${contentHash}`;
  return meta;
}

/** 将 Equaxis 行内评论与当前激活草稿转换为去重后的 `@pierre/diffs` `DiffLineAnnotation` 列表。 */
export function collectHunkAnnotations(
  filePath: string,
  hunk: ProcessedDiffHunk,
  reviewComments: readonly InlineReviewComment[],
  draft: ActiveDraft | null
): DiffLineAnnotation<PierreCommentAnnotationMeta>[] {
  const validOldLines = new Set<number>();
  const validNewLines = new Set<number>();
  for (const line of hunk.lines) {
    if (line.oldLine !== null) validOldLines.add(line.oldLine);
    if (line.newLine !== null) validNewLines.add(line.newLine);
  }

  const seen = new Set<string>();
  const result: DiffLineAnnotation<PierreCommentAnnotationMeta>[] = [];

  const pushIfInHunk = (side: "old" | "new", line: number) => {
    const allowed = side === "old" ? validOldLines : validNewLines;
    if (!allowed.has(line)) return;
    const key = `${side}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({
      side: side === "old" ? "deletions" : "additions",
      lineNumber: line,
      metadata: { side, line }
    });
  };

  for (const c of reviewComments) {
    if (c.filePath === filePath) {
      pushIfInHunk(c.side, c.line);
    }
  }
  if (draft && draft.filePath === filePath) {
    pushIfInHunk(draft.side, draft.line);
  }

  return result;
}

/** 按指定 side 与行号在 hunk 内查找该行代码原文，用于行号点击新建批注时的代码摘录。 */
export function findHunkLineContent(
  hunk: ProcessedDiffHunk,
  side: "old" | "new",
  lineNumber: number
): string {
  const matched = hunk.lines.find((line) =>
    side === "old" ? line.oldLine === lineNumber : line.newLine === lineNumber
  );
  return matched?.content ?? "";
}
