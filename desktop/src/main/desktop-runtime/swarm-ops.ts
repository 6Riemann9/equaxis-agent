import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import type * as P from "../../shared/protocol.js";
import type { SwarmRpcSchema } from "../../shared/rpc/domains/swarm.js";
import type { NativeClient } from "../native-client.js";
import { importRepoModule } from "../paths.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

interface RawSwarmClient {
  listSwarms: () => Promise<{ swarms?: unknown[] }>;
  overview: (swarmId: string) => Promise<{ overview?: unknown }>;
  readBoard: (params: Record<string, unknown>) => Promise<{ messages?: unknown[]; headSeq?: number }>;
  post: (params: Record<string, unknown>) => Promise<{ message?: unknown; headSeq?: number }>;
  switchModel: (params: Record<string, unknown>) => Promise<{ overview?: unknown; model?: unknown }>;
  kill: (params: Record<string, unknown>) => Promise<{ overview?: unknown }>;
  worktreeDiff: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  worktreeMerge: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  dispose: () => Promise<void>;
}

interface SwarmClientModule {
  createSwarmClient: (opts: { projectRoot: string; preferExternal?: boolean; autoStartInProcess?: boolean }) => RawSwarmClient;
  isNoActiveHubError?: (err: unknown) => boolean;
  readSwarmListFromDisk?: (projectRoot: string) => { swarms?: unknown[] };
  readSwarmOverviewFromDisk?: (projectRoot: string, swarmId: string) => { overview?: unknown };
  readSwarmBoardFromDisk?: (projectRoot: string, params: Record<string, unknown>) => { messages?: unknown[]; headSeq?: number };
  readSwarmWorktreeDiffFromDisk?: (projectRoot: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

interface CheckpointManagerModule {
  createTurnCheckpoint: (
    params: { cwd: string; label?: string },
    runtimeOpts?: { nativeClient?: NativeClient; repoRoot?: string }
  ) => Promise<unknown>;
}

export interface SwarmOpsContext {
  repoRoot: string;
  defaultCwd: string;
  nativeClient: NativeClient;
  workspaceAuth: WorkspaceAuthManager;
  clientPool: Map<string, RawSwarmClient>;
}

function resolveProjectRoot(ctx: SwarmOpsContext, rawCwd?: string): string {
  const candidate = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : ctx.defaultCwd;
  return ctx.workspaceAuth.assertAuthorizedWorkspace(candidate, "cwd");
}

function poolKey(projectRoot: string): string {
  const norm = path.resolve(projectRoot);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

async function getSwarmClient(ctx: SwarmOpsContext, projectRoot: string): Promise<RawSwarmClient> {
  const key = poolKey(projectRoot);
  const existing = ctx.clientPool.get(key);
  if (existing) return existing;
  const mod = await importRepoModule<SwarmClientModule>("src/swarm/swarm-client.mjs", ctx.repoRoot);
  const client = mod.createSwarmClient({ projectRoot, autoStartInProcess: true });
  ctx.clientPool.set(key, client);
  return client;
}

function isMissingHubError(mod: SwarmClientModule | null, err: unknown): boolean {
  if (mod?.isNoActiveHubError?.(err)) return true;
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "ENO_ACTIVE_HUB" || e?.cause?.code === "ENO_ACTIVE_HUB";
}

/**
 * 只读查询 Swarm 状态：先复用到已有/同项目运行中 Hub，若无任何活跃 Hub 则直接回退只读磁盘文件，绝不拉起多余 `.hub-cli-*` 进程或写入伪造目录。
 */
async function runReadOnlySwarmQuery<T>(
  ctx: SwarmOpsContext,
  projectRoot: string,
  queryFn: (client: RawSwarmClient) => Promise<T>,
  diskFallbackFn: (mod: SwarmClientModule) => T | Promise<T>
): Promise<T> {
  const key = poolKey(projectRoot);
  const existing = ctx.clientPool.get(key);
  if (existing) {
    return await queryFn(existing);
  }

  const mod = await importRepoModule<SwarmClientModule>("src/swarm/swarm-client.mjs", ctx.repoRoot);
  const probe = mod.createSwarmClient({ projectRoot, autoStartInProcess: false });
  try {
    return await queryFn(probe);
  } catch (err) {
    if (isMissingHubError(mod, err)) {
      return await diskFallbackFn(mod);
    }
    throw err;
  } finally {
    try {
      await probe.dispose();
    } catch {
      // catch-ok: 无状态只读探测客户端退出清理失败时安全忽略
    }
  }
}

function normalizeOverview(raw: unknown, fallbackCwd: string): P.SwarmOverviewSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const workersRaw = Array.isArray(src.workers) ? src.workers : [];
  const boardRaw = Array.isArray(src.board)
    ? src.board
    : Array.isArray(src.recentBoard)
      ? src.recentBoard
      : undefined;
  return {
    swarmId: String(src.swarmId ?? "default"),
    cwd: typeof src.cwd === "string" ? src.cwd : fallbackCwd,
    ...(typeof src.sessionId === "string" && src.sessionId.trim()
      ? { sessionId: src.sessionId.trim() }
      : typeof src.coordinatorSessionId === "string" && src.coordinatorSessionId.trim()
        ? { sessionId: src.coordinatorSessionId.trim() }
        : {}),
    ...(typeof src.title === "string" ? { title: src.title } : {}),
    ...(typeof src.status === "string" ? { status: src.status } : {}),
    ...(src.plan && typeof src.plan === "object" ? { plan: src.plan as P.SwarmPlanDoc } : {}),
    workers: workersRaw.map((w) => {
      const card = w as Record<string, unknown>;
      return {
        ...(card as unknown as P.SwarmWorkerCard),
        ...(typeof card.costUsd === "number" && card.totalCostUsd === undefined
          ? { totalCostUsd: card.costUsd }
          : {})
      };
    }),
    ...(boardRaw ? { board: boardRaw as P.SwarmBoardMessage[] } : {}),
    headSeq: typeof src.headSeq === "number" ? src.headSeq : 0,
    ...(typeof src.totalCostUsd === "number" ? { totalCostUsd: src.totalCostUsd } : {}),
    ...(typeof src.maxCostUsd === "number"
      ? { budgetUsd: src.maxCostUsd }
      : typeof src.budgetUsd === "number"
        ? { budgetUsd: src.budgetUsd }
        : {}),
    ...(typeof src.costBrakeTriggered === "boolean"
      ? { costBrakeTriggered: src.costBrakeTriggered }
      : {}),
    updatedAt: typeof src.updatedAt === "string" ? src.updatedAt : new Date().toISOString()
  };
}

function normalizeDiffStatus(rawStatus: unknown): "modified" | "added" | "deleted" | "renamed" {
  const s = String(rawStatus ?? "").trim().toUpperCase();
  if (s === "A" || s === "ADDED" || s === "UNTRACKED" || s === "??") return "added";
  if (s === "D" || s === "DELETED") return "deleted";
  if (s.startsWith("R") || s === "RENAMED") return "renamed";
  return "modified";
}

function parsePatchHunksByFile(patch: string): Map<string, P.SwarmWorktreeDiffHunk[]> {
  const byFile = new Map<string, P.SwarmWorktreeDiffHunk[]>();
  let curFile = "";
  let curHunk: P.SwarmWorktreeDiffHunk | null = null;
  let oldLn = 0;
  let newLn = 0;
  for (const line of patch.split(/\r?\n/)) {
    const fileMatch = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (fileMatch) {
      curFile = fileMatch[1].trim();
      curHunk = null;
      if (!byFile.has(curFile)) byFile.set(curFile, []);
      continue;
    }
    const hdrMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hdrMatch && curFile) {
      oldLn = Number.parseInt(hdrMatch[1], 10);
      newLn = Number.parseInt(hdrMatch[3], 10);
      curHunk = {
        header: line,
        oldStart: oldLn,
        oldLines: hdrMatch[2] ? Number.parseInt(hdrMatch[2], 10) : 1,
        newStart: newLn,
        newLines: hdrMatch[4] ? Number.parseInt(hdrMatch[4], 10) : 1,
        lines: []
      };
      byFile.get(curFile)!.push(curHunk);
      continue;
    }
    if (!curHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      curHunk.lines.push({ type: "add", oldLine: null, newLine: newLn++, content: line.slice(1) });
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      curHunk.lines.push({ type: "del", oldLine: oldLn++, newLine: null, content: line.slice(1) });
    } else if (line.startsWith(" ")) {
      curHunk.lines.push({ type: "context", oldLine: oldLn++, newLine: newLn++, content: line.slice(1) });
    }
  }
  return byFile;
}

export async function swarmListOperation(
  ctx: SwarmOpsContext,
  params?: SwarmRpcSchema["swarmList"]["params"]
): Promise<SwarmRpcSchema["swarmList"]["result"]> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const res = await runReadOnlySwarmQuery(
    ctx,
    cwd,
    (client) => client.listSwarms(),
    (mod) => mod.readSwarmListFromDisk?.(cwd) ?? { swarms: [] }
  );
  const swarms = (Array.isArray(res?.swarms) ? res.swarms : [])
    .map((item) => normalizeOverview(item, cwd))
    .filter((item): item is P.SwarmOverviewSnapshot => Boolean(item));
  return { ok: true, swarms };
}

export async function swarmOverviewOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmOverview"]["params"]
): Promise<SwarmRpcSchema["swarmOverview"]["result"]> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const swarmId = params?.swarmId || "default";
  const res = await runReadOnlySwarmQuery(
    ctx,
    cwd,
    async (client) => {
      if (!ctx.clientPool.has(poolKey(cwd))) {
        const listRes = await client.listSwarms().catch(() => null);
        const listIds = Array.isArray(listRes?.swarms)
          ? listRes.swarms.map((item) => String((item as { swarmId?: unknown })?.swarmId ?? ""))
          : null;
        if (listIds && !listIds.includes(swarmId)) {
          return { overview: null };
        }
      }
      return await client.overview(swarmId);
    },
    (mod) => mod.readSwarmOverviewFromDisk?.(cwd, swarmId) ?? { overview: null }
  );
  return { ok: true, overview: normalizeOverview(res?.overview, cwd) };
}

export async function swarmBoardReadOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmBoardRead"]["params"]
): Promise<SwarmRpcSchema["swarmBoardRead"]["result"]> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const swarmId = params?.swarmId || "default";
  const readOpts = {
    swarmId,
    ...(params?.since !== undefined ? { since: params.since } : {}),
    ...(params?.limit !== undefined ? { limit: params.limit } : {}),
    ...(params?.seqs ? { seqs: params.seqs } : {})
  };
  const res = await runReadOnlySwarmQuery(
    ctx,
    cwd,
    (client) => client.readBoard(readOpts),
    (mod) => mod.readSwarmBoardFromDisk?.(cwd, readOpts) ?? { messages: [], headSeq: 0 }
  );
  const rawHead = (res as { headSeq?: unknown; head?: unknown } | undefined)?.headSeq ?? (res as { head?: unknown } | undefined)?.head;
  return {
    ok: true,
    messages: (Array.isArray(res?.messages) ? res.messages : []) as P.SwarmBoardMessage[],
    headSeq: typeof rawHead === "number" ? rawHead : 0
  };
}

export async function swarmPostOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmPost"]["params"]
): Promise<SwarmRpcSchema["swarmPost"]["result"]> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const client = await getSwarmClient(ctx, cwd);
  const res = await client.post({
    swarmId: params?.swarmId || "default",
    agent: params?.agent?.trim() || "user",
    text: String(params?.text ?? ""),
    ...(params?.msgKind ? { kind: params.msgKind } : {})
  });
  return {
    ok: true,
    ...(res?.message ? { message: res.message as P.SwarmBoardMessage } : {}),
    ...(typeof res?.headSeq === "number" ? { headSeq: res.headSeq } : {})
  };
}

export async function swarmSwitchModelOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmSwitchModel"]["params"]
): Promise<SwarmRpcSchema["swarmSwitchModel"]["result"]> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const client = await getSwarmClient(ctx, cwd);
  const name = params?.name?.trim() || params?.workerName?.trim();
  const res = await client.switchModel({
    swarmId: params?.swarmId || "default",
    callerAgent: "coordinator",
    ...(name ? { name } : {}),
    model: params?.model
  });
  return { ok: true, overview: normalizeOverview(res?.overview, cwd) };
}

export async function swarmKillWorkerOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmKillWorker"]["params"]
): Promise<SwarmRpcSchema["swarmKillWorker"]["result"]> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const client = await getSwarmClient(ctx, cwd);
  const name = params?.name?.trim() || params?.workerName?.trim() || "";
  try {
    const res = await client.kill({
      swarmId: params?.swarmId || "default",
      callerAgent: "coordinator",
      name,
      force: Boolean(params?.force)
    });
    return { ok: true, overview: normalizeOverview(res?.overview, cwd) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const e = err as { code?: string; statusCode?: number };
    const blockedByDirty = e?.code === "EDIRTYWORKTREE" || e?.statusCode === 409 || /dirty|unmerged|uncommitted/i.test(msg);
    return { ok: false, ...(blockedByDirty ? { blockedByDirty: true } : {}), error: msg };
  }
}

export async function swarmWorktreeDiffOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmWorktreeDiff"]["params"]
): Promise<P.SwarmWorktreeDiffResult> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const swarmId = params?.swarmId || "default";
  const name = params?.name?.trim() || params?.workerName?.trim() || "";
  const raw = await runReadOnlySwarmQuery(
    ctx,
    cwd,
    (client) => client.worktreeDiff({ swarmId, name }),
    async (mod) => {
      if (typeof mod.readSwarmWorktreeDiffFromDisk === "function") {
        return await mod.readSwarmWorktreeDiffFromDisk(cwd, { swarmId, name });
      }
      throw new Error(`Unknown swarm worker: "${name}"`);
    }
  );
  const patch = typeof raw.patch === "string" ? raw.patch : "";
  const hunksByFile = patch ? parsePatchHunksByFile(patch) : new Map();
  const filesRaw = Array.isArray(raw.files) ? (raw.files as Array<Record<string, unknown>>) : [];
  let added = 0;
  let removed = 0;
  const files: P.SwarmWorktreeDiffFile[] = filesRaw.map((f) => {
    const ins = typeof f.insertions === "number" ? f.insertions : 0;
    const del = typeof f.deletions === "number" ? f.deletions : 0;
    added += ins;
    removed += del;
    const p = String(f.path ?? "");
    return {
      path: p,
      status: normalizeDiffStatus(f.status),
      added: ins,
      removed: del,
      binary: false,
      hunks: hunksByFile.get(p) ?? []
    };
  });
  return {
    ok: raw.ok !== false,
    swarmId: String(raw.swarmId ?? params?.swarmId ?? "default"),
    workerName: String(raw.workerName ?? name),
    ...(typeof raw.worktreePath === "string" ? { worktreePath: raw.worktreePath } : {}),
    ...(typeof raw.branch === "string" ? { worktreeBranch: raw.branch } : {}),
    ...(typeof raw.baseRef === "string" ? { baseBranch: raw.baseRef } : {}),
    dirty: Boolean(raw.dirty),
    files,
    added,
    removed,
    ...(typeof raw.stat === "string" ? { statText: raw.stat } : {}),
    ...(patch ? { patch } : {})
  };
}

export async function swarmWorktreeMergeOperation(
  ctx: SwarmOpsContext,
  params: SwarmRpcSchema["swarmWorktreeMerge"]["params"]
): Promise<P.SwarmWorktreeMergeResult> {
  const cwd = resolveProjectRoot(ctx, params?.cwd);
  const client = await getSwarmClient(ctx, cwd);
  const name = params?.name?.trim() || params?.workerName?.trim() || "";
  const dryRun = Boolean(params?.dryRun);
  if (!dryRun) {
    try {
      const cp = await importRepoModule<CheckpointManagerModule>("src/checkpoint-manager.mjs", ctx.repoRoot);
      await cp.createTurnCheckpoint({ cwd, label: `pre-swarm-merge:${name}` }, { nativeClient: ctx.nativeClient, repoRoot: ctx.repoRoot });
    } catch (err) {
      // 合并前置影子快照失败时记录脱敏告警，但不阻断显式合并指令
      console.warn("[Equaxis Swarm] pre-merge checkpoint failed:", {
        worker: name || "default",
        error: redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })
      });
    }
  }
  const raw = await client.worktreeMerge({
    swarmId: params?.swarmId || "default",
    name,
    ...(params?.targetBranch ? { targetBranch: params.targetBranch } : {}),
    dryRun,
    autoCommit: true
  });
  return {
    ok: Boolean(raw.ok),
    merged: Boolean(raw.merged),
    swarmId: String(raw.swarmId ?? params?.swarmId ?? "default"),
    workerName: String(raw.workerName ?? name),
    ...(typeof raw.sourceBranch === "string" ? { worktreeBranch: raw.sourceBranch } : {}),
    ...(typeof raw.targetBranch === "string" ? { targetBranch: raw.targetBranch } : {}),
    ...(typeof raw.conflicted === "boolean" ? { hasConflicts: raw.conflicted } : {}),
    ...(Array.isArray(raw.conflictedFiles) ? { conflictFiles: raw.conflictedFiles as string[] } : {}),
    ...(typeof raw.mergeCommitSha === "string" ? { commitSha: raw.mergeCommitSha } : {}),
    ...(typeof raw.summary === "string" ? { message: raw.summary } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {})
  };
}

export async function disposeSwarmClients(pool: Map<string, RawSwarmClient>): Promise<void> {
  const all = [...pool.values()];
  pool.clear();
  await Promise.allSettled(all.map((client) => client.dispose()));
}
