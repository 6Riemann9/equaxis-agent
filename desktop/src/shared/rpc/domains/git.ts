import type {
  GitDiffResult,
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
  "gitWorktrees",
  "gitWorktreeCreate",
  "gitWorktreeRemove",
  "gitDiscard",
  "gitDiscardHunk",
  "prStatus",
  "prAutofix",
  "prAutoMerge"
] as const;

/** Git 领域 RPC 参数与返回类型契约 */
export interface GitRpcSchema {
  gitStatus: {
    params: { cwd: string };
    result: GitStatusResult;
  };
  gitDiff: {
    params: { cwd: string; filePath?: string; staged?: boolean };
    result: GitDiffResult;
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
