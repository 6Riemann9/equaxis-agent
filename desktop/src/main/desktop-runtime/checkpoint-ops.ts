import type {
  CheckpointRpcSchema,
  ShadowCheckpointDiffResult,
  ShadowCheckpointListResult,
  ShadowCheckpointRestoreResult
} from "../../shared/rpc/domains/git.js";
import type { NativeClient } from "../native-client.js";
import { importRepoModule } from "../paths.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

interface CheckpointManagerModule {
  listTurnCheckpoints: (
    params: CheckpointRpcSchema["checkpointList"]["params"],
    runtimeOpts?: { nativeClient?: NativeClient; repoRoot?: string }
  ) => Promise<ShadowCheckpointListResult>;
  diffTurnCheckpoint: (
    params: CheckpointRpcSchema["checkpointDiff"]["params"],
    runtimeOpts?: { nativeClient?: NativeClient; repoRoot?: string }
  ) => Promise<ShadowCheckpointDiffResult>;
  restoreTurnCheckpoint: (
    params: CheckpointRpcSchema["checkpointRestore"]["params"],
    runtimeOpts?: { nativeClient?: NativeClient; repoRoot?: string }
  ) => Promise<ShadowCheckpointRestoreResult>;
}

/** Shadow Checkpoint 操作上下文 */
export interface CheckpointOpsContext {
  repoRoot: string;
  nativeClient: NativeClient;
  workspaceAuth: WorkspaceAuthManager;
}

function assertNonEmptyParam(raw: unknown, name: string): string {
  const val = typeof raw === "string" ? raw.trim() : "";
  if (!val || val.includes("\0")) {
    throw new Error(`Invalid "${name}": non-empty string is required`);
  }
  return val;
}

/** 列出当前授权工作区的影子快照时间线（优先走 Rust Shadow Git，不可用时降级） */
export async function checkpointListOperation(
  ctx: CheckpointOpsContext,
  params: CheckpointRpcSchema["checkpointList"]["params"]
): Promise<ShadowCheckpointListResult> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params?.cwd);
  const mod = await importRepoModule<CheckpointManagerModule>("src/checkpoint-manager.mjs", ctx.repoRoot);
  return await mod.listTurnCheckpoints(
    {
      cwd,
      ...(params?.shadowDir !== undefined ? { shadowDir: params.shadowDir } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {})
    },
    { nativeClient: ctx.nativeClient, repoRoot: ctx.repoRoot }
  );
}

/** 获取指定影子快照与工作区（或目标快照）之间的文件变更和统一 Diff */
export async function checkpointDiffOperation(
  ctx: CheckpointOpsContext,
  params: CheckpointRpcSchema["checkpointDiff"]["params"]
): Promise<ShadowCheckpointDiffResult> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params?.cwd);
  const from = assertNonEmptyParam(params?.from, "from");
  const mod = await importRepoModule<CheckpointManagerModule>("src/checkpoint-manager.mjs", ctx.repoRoot);
  return await mod.diffTurnCheckpoint(
    {
      cwd,
      from,
      ...(params?.to !== undefined ? { to: params.to } : {}),
      ...(params?.shadowDir !== undefined ? { shadowDir: params.shadowDir } : {}),
      ...(params?.maxDiffBytes !== undefined ? { maxDiffBytes: params.maxDiffBytes } : {}),
      ...(params?.maxFileBytes !== undefined ? { maxFileBytes: params.maxFileBytes } : {})
    },
    { nativeClient: ctx.nativeClient, repoRoot: ctx.repoRoot }
  );
}

/** 原子恢复工作区至指定影子快照（支持 dryRun 预览） */
export async function checkpointRestoreOperation(
  ctx: CheckpointOpsContext,
  params: CheckpointRpcSchema["checkpointRestore"]["params"]
): Promise<ShadowCheckpointRestoreResult> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params?.cwd);
  const id = assertNonEmptyParam(params?.id, "id");
  const mod = await importRepoModule<CheckpointManagerModule>("src/checkpoint-manager.mjs", ctx.repoRoot);
  return await mod.restoreTurnCheckpoint(
    {
      cwd,
      id,
      ...(params?.dryRun !== undefined ? { dryRun: Boolean(params.dryRun) } : {}),
      ...(params?.previewHash !== undefined ? { previewHash: params.previewHash } : {}),
      ...(params?.shadowDir !== undefined ? { shadowDir: params.shadowDir } : {}),
      ...(params?.maxFileBytes !== undefined ? { maxFileBytes: params.maxFileBytes } : {})
    },
    { nativeClient: ctx.nativeClient, repoRoot: ctx.repoRoot }
  );
}
