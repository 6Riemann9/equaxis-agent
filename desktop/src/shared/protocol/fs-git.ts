/**
 * 文件系统遍历/读写/搜索与 Git 状态/Diff/Worktree 协议类型。
 */

export interface FileTreeNode {
  name: string;
  relPath: string;
  kind: "file" | "dir";
  size?: number;
  children?: FileTreeNode[];
}

export interface FileSearchMatch {
  relPath: string;
  score: number;
}

export interface FileSearchResult {
  root: string;
  query: string;
  matches: FileSearchMatch[];
  totalScanned: number;
  elapsedMs: number;
  engine: "rust";
}

export interface FileReadResult {
  relPath: string;
  content: string;
  bytes: number;
  lines: number;
  truncated: boolean;
  binary?: boolean;
  mediaKind?: "image" | "pdf" | "audio" | "video";
  mimeType?: string;
  dataUrl?: string;
  resolvedRoot?: string;
  absPath?: string;
  readOnlyExternal?: boolean;
  /** 未截断文本文件的原始字节 SHA-256（小写 64 位 hex），用于 fsWrite 乐观锁防覆盖 */
  contentHash?: string;
}

export interface FileWriteResult {
  ok: boolean;
  relPath: string;
  bytes: number;
  /** 写入完成后文件内容的 SHA-256（小写 64 位 hex） */
  contentHash?: string;
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  added: number;
  removed: number;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch: string;
  head?: string;
  ahead: number;
  behind: number;
  added: number;
  removed: number;
  dirty: boolean;
  files: GitFileChange[];
  elapsedMs: number;
}

export interface GitDiffLine {
  type: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface GitDiffFile {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed";
  added: number;
  removed: number;
  binary: boolean;
  hunks: GitDiffHunk[];
}

export interface GitDiffResult {
  cwd: string;
  files: GitDiffFile[];
  added: number;
  removed: number;
  elapsedMs: number;
  truncated?: boolean;
}

export interface GitImageDiffSide {
  dataUri: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  tooLarge?: boolean;
}

export interface GitImageDiffResult {
  filePath: string;
  oldPath?: string;
  supported: boolean;
  tooLarge?: boolean;
  before: GitImageDiffSide | null;
  after: GitImageDiffSide | null;
  error?: string;
}

export interface GitWorktreeInfo {
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  dirty: boolean;
  changedCount: number;
}

export interface GitWorktreeCreateResult {
  ok: boolean;
  path: string;
  branch: string;
  copiedIncludes: string[];
  skippedIncludes: string[];
}
