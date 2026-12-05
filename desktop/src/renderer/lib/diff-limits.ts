import type { GitDiffFile, GitDiffHunk } from "@shared/protocol";

export const LARGE_DIFF_AUTO_COLLAPSE_LINES = 400;
export const DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT = 500;

export interface LimitedDiffHunksResult<THunk extends GitDiffHunk = GitDiffHunk> {
  hunks: THunk[];
  renderedLines: number;
  totalLines: number;
  truncated: boolean;
}

/**
 * 统计单个 Diff 文件的变更行数：取各 hunk 行数之和与 added+removed 统计的最大值，
 * 兼顾仅含摘要统计或含完整 hunk 上下文的场景。
 */
export function countDiffFileLines(
  file: Pick<GitDiffFile, "added" | "removed" | "hunks"> | null | undefined
): number {
  if (!file) return 0;
  const hunkLines = Array.isArray(file.hunks)
    ? file.hunks.reduce(
        (sum, hunk) => sum + (Array.isArray(hunk?.lines) ? hunk.lines.length : 0),
        0
      )
    : 0;
  const statLines =
    Math.max(0, Number.isFinite(file.added) ? Number(file.added) : 0) +
    Math.max(0, Number.isFinite(file.removed) ? Number(file.removed) : 0);
  return Math.max(hunkLines, statLines);
}

/**
 * 判断 Diff 文件是否超过自动折叠阈值（默认 > 400 行，二进制文件不计入）。
 */
export function shouldAutoCollapseDiffFile(
  file: Pick<GitDiffFile, "added" | "removed" | "hunks" | "binary"> | null | undefined,
  threshold = LARGE_DIFF_AUTO_COLLAPSE_LINES
): boolean {
  if (!file || file.binary) return false;
  return countDiffFileLines(file) > threshold;
}

/**
 * 对文件内的 Diff hunks 列表按最大渲染行数截断，保留完整 hunk 元数据（含扩展字段如 rawHunkIndex）。
 */
export function buildLimitedDiffHunks<THunk extends GitDiffHunk>(
  hunks: readonly THunk[] | null | undefined,
  maxLines = DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT
): LimitedDiffHunksResult<THunk> {
  if (!Array.isArray(hunks) || hunks.length === 0) {
    return {
      hunks: [],
      renderedLines: 0,
      totalLines: 0,
      truncated: false
    };
  }

  let totalLines = 0;
  for (const hunk of hunks) {
    totalLines += Array.isArray(hunk?.lines) ? hunk.lines.length : 0;
  }

  const limit = Number.isFinite(maxLines)
    ? Math.max(0, Math.floor(maxLines))
    : DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT;

  if (totalLines <= limit) {
    return {
      hunks: [...hunks],
      renderedLines: totalLines,
      totalLines,
      truncated: false
    };
  }

  const limited: THunk[] = [];
  let renderedLines = 0;

  for (const hunk of hunks) {
    const lines = Array.isArray(hunk?.lines) ? hunk.lines : [];
    const remaining = limit - renderedLines;
    if (remaining <= 0) {
      break;
    }
    if (lines.length <= remaining) {
      limited.push(hunk);
      renderedLines += lines.length;
    } else {
      limited.push({
        ...hunk,
        lines: lines.slice(0, remaining)
      });
      renderedLines += remaining;
      break;
    }
  }

  return {
    hunks: limited,
    renderedLines,
    totalLines,
    truncated: renderedLines < totalLines
  };
}
