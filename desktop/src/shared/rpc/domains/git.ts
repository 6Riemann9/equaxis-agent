import type {
  GitDiffResult,
  GitImageDiffResult,
  GitStatusResult,
  GitWorktreeCreateResult,
  GitWorktreeInfo,
  PrAutoMergeInput,
  PrAutoMergeResult,
  PrAutofixInput,
  PrAutofixResult,
  PrStatusSnapshot
} from "../../protocol.js";

/** Git 状态、Diff、Worktree、变更撤销与 PR 生命周期领域 RPC 方法列表 */
export const GIT_RPC_METHODS = [
  "gitStatus",
  "gitDiff",
  "gitImageDiff",
  "gitWorktrees",
  "gitWorktreeCreate",
  "gitWorktreeRemove",
  "gitDiscard",
  "gitDiscardHunk",
  "gitStageHunk",
  "prStatus",
  "prAutofix",
  "prAutoMerge",
  "checkpointList",
  "checkpointDiff",
  "checkpointRestore"
] as const;

/** Git 领域 RPC 参数与返回类型契约 */
export interface GitRpcSchema extends CheckpointRpcSchema {
  gitStatus: {
    params: { cwd: string };
    result: GitStatusResult;
  };
  gitDiff: {
    params: { cwd: string; filePath?: string; staged?: boolean };
    result: GitDiffResult;
  };
  gitImageDiff: {
    params: { cwd: string; filePath: string; oldPath?: string };
    result: GitImageDiffResult;
  };
  gitWorktrees: {
    params: { cwd: string };
    result: GitWorktreeInfo[];
  };
  gitWorktreeCreate: {
    params: {
      cwd: string;
      branch: string;
      dirName?: string;
      includeSync?: boolean;
    };
    result: GitWorktreeCreateResult;
  };
  gitWorktreeRemove: {
    params: {
      cwd: string;
      worktreePath: string;
      force?: boolean;
    };
    result: { ok: boolean };
  };
  gitDiscard: {
    params: { cwd: string; filePath: string };
    result: { ok: boolean };
  };
  gitDiscardHunk: {
    params: {
      cwd: string;
      filePath: string;
      hunkIndex: number;
      oldStart?: number;
      newStart?: number;
      staged?: boolean;
    };
    result: { ok: boolean };
  };
  gitStageHunk: {
    params: {
      cwd: string;
      filePath: string;
      hunkIndex: number;
      oldStart?: number;
      newStart?: number;
      staged?: boolean;
    };
    result: { ok: boolean };
  };
  prStatus: {
    params: { cwd: string };
    result: PrStatusSnapshot;
  };
  prAutofix: {
    params: PrAutofixInput;
    result: PrAutofixResult;
  };
  prAutoMerge: {
    params: PrAutoMergeInput;
    result: PrAutoMergeResult;
  };
}

/** 影子快照后端类型（优先 Rust Shadow Git，不可用时自动降级为 workspace-guard） */
export type CheckpointBackend = "shadow-git" | "workspace-guard";

/** 单个 Shadow Checkpoint 元数据 */
export interface ShadowCheckpointMeta {
  id: string;
  commit: string;
  label: string;
  createdAt: string;
  fileCount: number;
  changedCount: number;
  skippedLargeFiles: number;
}

/** `checkpoint.snapshot` 返回结构 */
export interface ShadowCheckpointSnapshotResult extends ShadowCheckpointMeta {
  backend?: CheckpointBackend;
  shadowDir: string | null;
  elapsedMs: number;
}

/** `checkpointList` 返回结构 */
export interface ShadowCheckpointListResult {
  backend?: CheckpointBackend;
  checkpoints: ShadowCheckpointMeta[];
  shadowDir: string | null;
  elapsedMs: number;
}

/** `checkpointDiff` 单个变更文件摘要 */
export interface ShadowCheckpointDiffFile {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed" | string;
  added: number;
  removed: number;
  binary: boolean;
}

/** `checkpointDiff` 返回结构 */
export interface ShadowCheckpointDiffResult {
  backend?: CheckpointBackend;
  from: string;
  to?: string | null;
  files: ShadowCheckpointDiffFile[];
  added: number;
  removed: number;
  unifiedDiff: string;
  truncated: boolean;
  shadowDir: string | null;
  elapsedMs: number;
}

/** `checkpointRestore` 返回结构 */
export interface ShadowCheckpointRestoreResult {
  ok: boolean;
  backend?: CheckpointBackend;
  id: string;
  commit: string;
  dryRun: boolean;
  restoredFiles: string[];
  deletedFiles: string[];
  /** 兼容模式保留的文件，已被修改或无法验证来源。 */
  retainedFiles?: string[];
  /** 预览与执行之间校验文件清单及内容。 */
  previewHash?: string;
  restoredCount: number;
  deletedCount: number;
  skippedLargeFiles: number;
  shadowDir: string | null;
  elapsedMs: number;
}

/**
 * Shadow Checkpoint 领域 RPC 方法与契约。
 * TODO(coordinator): 合入 desktop-runtime.ts 与 rpc-handlers.ts 后，
 * 将 ...CHECKPOINT_RPC_METHODS 并入 GIT_RPC_METHODS 并让 GitRpcSchema extends CheckpointRpcSchema。
 */
export const CHECKPOINT_RPC_METHODS = [
  "checkpointList",
  "checkpointDiff",
  "checkpointRestore"
] as const;

/** Shadow Checkpoint RPC 参数与返回类型契约 */
export interface CheckpointRpcSchema {
  checkpointList: {
    params: { cwd: string; shadowDir?: string; limit?: number };
    result: ShadowCheckpointListResult;
  };
  checkpointDiff: {
    params: {
      cwd: string;
      from: string;
      to?: string;
      shadowDir?: string;
      maxDiffBytes?: number;
      maxFileBytes?: number;
    };
    result: ShadowCheckpointDiffResult;
  };
  checkpointRestore: {
    params: {
      cwd: string;
      id: string;
      dryRun?: boolean;
      previewHash?: string;
      shadowDir?: string;
      maxFileBytes?: number;
    };
    result: ShadowCheckpointRestoreResult;
  };
}
