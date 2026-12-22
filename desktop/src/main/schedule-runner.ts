import { execFile } from "node:child_process";
import { importRepoModule } from "./paths.js";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ScheduledTaskItem,
  ScheduledTaskRunRecord,
  ScheduledTaskRunStatus
} from "../shared/protocol.js";
import {
  defaultSchedulesPath,
  listScheduledTasks,
  type ScheduledTaskRunStatePatch,
  updateScheduledTaskRunState
} from "./desktop-extras.js";
import type { EquaxisServices } from "./equaxis-services.js";
import {
  appendScheduledRunRecord,
  DEFAULT_SCHEDULE_PATCH_MAX_BYTES,
  DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES,
  defaultScheduleRunsPath,
  truncateUtf8ByBytes
} from "./schedule-history.js";

import { acquireFileLease } from "#protocol/file-lease";
import { computeNextRunAt, isScheduleDue } from "#protocol/schedule-spec";
import { redactSecretText } from "#protocol/secrets";
export { computeNextRunAt, isScheduleDue, parseCronExpression, parseEveryIntervalMs } from "#protocol/schedule-spec";

type AcquireFileLeaseWithOptions = (
  file: string,
  options?: { staleTtlMs?: number }
) => (() => void) | null;
const acquireScheduleLease = acquireFileLease as unknown as AcquireFileLeaseWithOptions;
type ScheduleGuard = (task: ScheduledTaskItem, opts: {
  home: string; now: Date; tokens?: number; costUsd?: number; dispatch?: DesktopScheduleRunnerOptions["notifyPause"];
}) => Promise<{ limit?: number; pauseReason?: ScheduledTaskItem["pauseReason"]; enabled?: false; detail?: string }>;
const execFileAsync = promisify(execFile);
const DEFAULT_SCHEDULE_LEASE_STALE_TTL_MS = 30 * 60_000;

type ScheduledTaskWorktreeExt = ScheduledTaskItem & {
  persistentWorktree?: boolean;
  worktreeBranchStrategy?: string;
};

function isPersistentWorktreeBranchName(branch: string | undefined): boolean {
  const normalized = normalizeGitBranchRef(branch);
  return normalized.startsWith("sched/persistent-") || normalized.startsWith("schedule-persistent-");
}

function isPersistentWorktreeTask(
  task: ScheduledTaskItem,
  schedulesFile?: string,
  knownPersistentIds?: ReadonlySet<string>
): boolean {
  const ext = task as ScheduledTaskWorktreeExt;
  if (ext.worktreeBranchStrategy === "persistent" || ext.persistentWorktree === true) {
    return true;
  }
  if (ext.worktreeBranchStrategy === "ephemeral" || ext.persistentWorktree === false) {
    return false;
  }
  if (knownPersistentIds?.has(task.id)) {
    return true;
  }
  if (isPersistentWorktreeBranchName(task.lastWorktreeBranch)) {
    return true;
  }
  if (schedulesFile && fs.existsSync(schedulesFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(schedulesFile, "utf8")) as unknown;
      const rawTasks = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { tasks?: unknown }).tasks)
          ? (parsed as { tasks: unknown[] }).tasks
          : [];
      for (const row of rawTasks) {
        if (!row || typeof row !== "object") continue;
        const rec = row as Record<string, unknown>;
        if (String(rec.id ?? "").trim() !== task.id) continue;
        return rec.worktreeBranchStrategy === "persistent" || rec.persistentWorktree === true;
      }
    } catch {
      // catch-ok: 读取原始任务持久化策略失败时安全回落 ephemeral
    }
  }
  return false;
}

function normalizeGitBranchRef(raw: string | undefined): string {
  const trimmed = String(raw ?? "").trim();
  return trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
}

function parseGitWorktreeListPorcelain(output: string): Array<{ path: string; branch?: string }> {
  const entries: Array<{ path: string; branch?: string }> = [];
  let currentPath = "";
  let currentBranch: string | undefined;
  const flush = () => {
    if (currentPath) {
      entries.push({ path: currentPath, ...(currentBranch ? { branch: currentBranch } : {}) });
    }
    currentPath = "";
    currentBranch = undefined;
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (currentPath) flush();
      currentPath = line.slice("worktree ".length).trim();
    } else if (line.startsWith("branch ")) {
      currentBranch = normalizeGitBranchRef(line.slice("branch ".length));
    }
  }
  flush();
  return entries;
}

export interface ScheduleExecutionContext {
  task: ScheduledTaskItem;
  runCwd: string;
  now: Date;
}

export interface ScheduleExecutionResult {
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  patchPreview?: string;
  diffStat?: string;
  changedFilesCount?: number;
}

export interface CapturedWorktreePatch {
  changedFilesCount: number;
  diffStat?: string;
  patchPreview?: string;
}

export type CaptureWorktreePatchHook = (params: {
  task: ScheduledTaskItem;
  runCwd: string;
  taskCwd: string;
  branch?: string;
  maxPatchBytes: number;
}) => Promise<CapturedWorktreePatch | null | undefined>;

export interface DesktopScheduleRunnerOptions {
  services: EquaxisServices;
  schedulesFile?: string;
  historyFile?: string;
  maxHistoryEntries?: number;
  maxPatchBytes?: number;
  pollIntervalMs?: number;
  leaseStaleTtlMs?: number;
  nowMs?: () => number;
  getWorkspaces?: () => string[];
  listWorktrees?: (params: { cwd: string }) => Promise<Array<{ path: string; branch?: string }>>;
  createWorktree?: (params: {
    cwd: string;
    branch: string;
    includeSync?: boolean;
  }) => Promise<{ ok: boolean; path: string; branch: string }>;
  removeWorktree?: (params: {
    cwd: string;
    worktreePath: string;
    force?: boolean;
  }) => Promise<{ ok: boolean } | void>;
  captureWorktreePatch?: CaptureWorktreePatchHook;
  estimateRunCostUsd?: (context: ScheduleExecutionContext) => Promise<number | undefined> | number | undefined;
  executor: (context: ScheduleExecutionContext) => Promise<void | ScheduleExecutionResult>;
  notifyPause?: (notice: {title:string;body:string}) => Promise<void>;
  onTaskUpdated?: (cwd: string, tasks: ScheduledTaskItem[]) => void;
  onRunRecorded?: (record: ScheduledTaskRunRecord) => void;
}

class BudgetExceededError extends Error {
  readonly costUsd: number;
  readonly budgetUsdLimit: number;

  constructor(message: string, costUsd: number, budgetUsdLimit: number) {
    super(message);
    this.name = "BudgetExceededError";
    this.costUsd = costUsd;
    this.budgetUsdLimit = budgetUsdLimit;
  }
}

function canonicalComparePath(p: string): string {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 目标目录尚不存在时回落 path.resolve 结果参与路径比对
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function sameResolvedPath(left: string, right: string): boolean {
  return canonicalComparePath(left) === canonicalComparePath(right);
}

function deriveDefaultHistoryFile(schedulesFile?: string): string {
  if (!schedulesFile) return defaultScheduleRunsPath();
  const resolvedSchedules = path.resolve(schedulesFile);
  if (sameResolvedPath(resolvedSchedules, defaultSchedulesPath())) {
    return defaultScheduleRunsPath();
  }
  return path.join(path.dirname(resolvedSchedules), "desktop-schedule-runs.json");
}

function unquoteGitStatusPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

async function runGitText(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024
    });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * 基于 `git status --short` 与 `git diff` 安全采集隔离工作区变更统计与截断 Patch 预览。
 */
export async function captureGitWorktreePatch(
  runCwd: string,
  maxPatchBytes: number = DEFAULT_SCHEDULE_PATCH_MAX_BYTES
): Promise<CapturedWorktreePatch | null> {
  const statusRaw = await runGitText(runCwd, ["status", "--short", "--untracked-files=all"]);
  if (statusRaw === null) return null;

  const statusLines = statusRaw
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim().length > 0);
  const changedFilesCount = statusLines.length;
  if (changedFilesCount === 0) {
    return { changedFilesCount: 0 };
  }

  const statOut =
    (await runGitText(runCwd, ["diff", "--stat", "--no-color", "HEAD"])) ??
    (await runGitText(runCwd, ["diff", "--stat", "--no-color"])) ??
    "";
  const diffOut =
    (await runGitText(runCwd, ["diff", "--no-color", "HEAD"])) ??
    (await runGitText(runCwd, ["diff", "--no-color"])) ??
    "";

  const untrackedPaths: string[] = [];
  for (const line of statusLines) {
    if (line.startsWith("?? ")) {
      const rel = unquoteGitStatusPath(line.slice(3));
      if (rel) untrackedPaths.push(rel);
    }
  }

  const statParts: string[] = [];
  if (statOut.trim()) statParts.push(statOut.trimEnd());
  if (untrackedPaths.length > 0) {
    statParts.push(
      ...untrackedPaths.slice(0, 20).map((rel) => ` ?? ${rel} (untracked)`)
    );
    if (untrackedPaths.length > 20) {
      statParts.push(` ... and ${untrackedPaths.length - 20} more untracked file(s)`);
    }
  }
  const diffStat = statParts.join("\n").trimEnd();

  let combinedPatch = diffOut;
  const resolvedRoot = path.resolve(runCwd);
  for (const rel of untrackedPaths.slice(0, 12)) {
    const currentBytes = Buffer.byteLength(combinedPatch, "utf8");
    if (currentBytes >= maxPatchBytes) break;

    const absFile = path.resolve(resolvedRoot, rel);
    const relativeCheck = path.relative(resolvedRoot, absFile);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) continue;

    try {
      const st = fs.statSync(absFile);
      if (!st.isFile()) continue;
      const budgetLeft = Math.max(0, maxPatchBytes - currentBytes);
      const readLen = Math.min(st.size, Math.max(256, budgetLeft));
      const fd = fs.openSync(absFile, "r");
      let buf: Buffer;
      try {
        buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        buf = buf.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
      const normRel = rel.replace(/\\/g, "/");
      if (buf.includes(0)) {
        combinedPatch += `\ndiff --git a/${normRel} b/${normRel}\nBinary file ${normRel} created (${st.size} bytes)\n`;
        continue;
      }
      const text = buf.toString("utf8");
      const textLines = text.split(/\r?\n/);
      const formattedLines = textLines.map((l) => `+${l}`).join("\n");
      combinedPatch += `\ndiff --git a/${normRel} b/${normRel}\nnew file mode 100644\n--- /dev/null\n+++ b/${normRel}\n@@ -0,0 +1,${textLines.length} @@\n${formattedLines}\n`;
    } catch {
      // catch-ok: 采集 patch 预览时安全跳过无法读取的未追踪文件
    }
  }

  const patchPreview = combinedPatch.trim()
    ? truncateUtf8ByBytes(combinedPatch, maxPatchBytes)
    : undefined;

  return {
    changedFilesCount,
    ...(diffStat ? { diffStat } : {}),
    ...(patchPreview ? { patchPreview } : {})
  };
}

/**
 * 桌面定时任务真实执行器：
 * 周期扫描授权工作区内的定时任务与例程，按 Cron / `every Nm` 触发真实执行，
 * 并维护并发防重入锁、强制 Worktree 隔离、单次 USD 预算熔断、Patch 采集与历史账本回写。
 */
export class DesktopScheduleRunner {
  private readonly services: EquaxisServices;
  private readonly schedulesFile: string;
  private readonly historyFile: string;
  private readonly maxHistoryEntries: number;
  private readonly maxPatchBytes: number;
  private readonly pollIntervalMs: number;
  private readonly leaseStaleTtlMs: number;
  private readonly nowMs: () => number;
  private readonly getWorkspaces: () => string[];
  private readonly listWorktrees?: DesktopScheduleRunnerOptions["listWorktrees"];
  private readonly createWorktree?: DesktopScheduleRunnerOptions["createWorktree"];
  private readonly removeWorktree?: DesktopScheduleRunnerOptions["removeWorktree"];
  private readonly captureWorktreePatch?: CaptureWorktreePatchHook;
  private readonly estimateRunCostUsd?: DesktopScheduleRunnerOptions["estimateRunCostUsd"];
  private readonly executor: DesktopScheduleRunnerOptions["executor"];
  private readonly notifyPause: DesktopScheduleRunnerOptions["notifyPause"];
  private readonly onTaskUpdated?: DesktopScheduleRunnerOptions["onTaskUpdated"];
  private readonly onRunRecorded?: DesktopScheduleRunnerOptions["onRunRecorded"];

  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly runningIds = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly persistentTaskIds = new Set<string>();

  constructor(options: DesktopScheduleRunnerOptions) {
    this.services = options.services;
    this.schedulesFile = options.schedulesFile ?? defaultSchedulesPath();
    this.historyFile = options.historyFile ?? deriveDefaultHistoryFile(options.schedulesFile);
    this.maxHistoryEntries = options.maxHistoryEntries ?? DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES;
    this.maxPatchBytes = options.maxPatchBytes ?? DEFAULT_SCHEDULE_PATCH_MAX_BYTES;
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 30_000);
    this.leaseStaleTtlMs =
      typeof options.leaseStaleTtlMs === "number" &&
      Number.isFinite(options.leaseStaleTtlMs) &&
      options.leaseStaleTtlMs > 0
        ? Math.floor(options.leaseStaleTtlMs)
        : DEFAULT_SCHEDULE_LEASE_STALE_TTL_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.getWorkspaces = options.getWorkspaces ?? (() => [this.services.getRepoRoot()]);
    this.listWorktrees = options.listWorktrees;
    this.createWorktree = options.createWorktree;
    this.removeWorktree = options.removeWorktree;
    this.captureWorktreePatch = options.captureWorktreePatch;
    this.estimateRunCostUsd = options.estimateRunCostUsd;
    this.executor = options.executor;
    this.notifyPause = options.notifyPause;
    this.onTaskUpdated = options.onTaskUpdated;
    this.onRunRecorded = options.onRunRecorded;
  }

  isRunning(taskId?: string): boolean {
    if (taskId) return this.runningIds.has(taskId);
    return this.runningIds.size > 0;
  }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private async runTracked(fn: () => Promise<void>): Promise<void> {
    const p = fn();
    this.inFlight.add(p);
    try {
      await p;
    } finally {
      this.inFlight.delete(p);
    }
  }

  private async capturePatchSafe(
    task: ScheduledTaskItem,
    runCwd: string,
    taskCwd: string,
    worktreeBranch: string | undefined,
    isIsolatedRun: boolean
  ): Promise<CapturedWorktreePatch | null> {
    try {
      if (this.captureWorktreePatch) {
        return (
          (await this.captureWorktreePatch({
            task,
            runCwd,
            taskCwd,
            branch: worktreeBranch,
            maxPatchBytes: this.maxPatchBytes
          })) ?? null
        );
      }
      if (isIsolatedRun) {
        return await captureGitWorktreePatch(runCwd, this.maxPatchBytes);
      }
      return null;
    } catch {
      return null;
    }
  }

  private async findExistingWorktreeForBranch(
    taskCwd: string,
    branch: string
  ): Promise<{ path: string; branch: string } | null> {
    const targetBranch = normalizeGitBranchRef(branch);
    if (!targetBranch) return null;
    let entries: Array<{ path: string; branch?: string }> = [];
    if (this.listWorktrees) {
      try {
        entries = (await this.listWorktrees({ cwd: taskCwd })) ?? [];
      } catch {
        entries = [];
      }
    }
    if (entries.length === 0) {
      const porcelain = await runGitText(taskCwd, ["worktree", "list", "--porcelain"]);
      if (porcelain) {
        entries = parseGitWorktreeListPorcelain(porcelain);
      }
    }
    for (const item of entries) {
      if (!item?.path) continue;
      const itemBranch = normalizeGitBranchRef(item.branch);
      if (itemBranch !== targetBranch) continue;
      const resolved = path.resolve(item.path);
      if (sameResolvedPath(resolved, taskCwd)) continue;
      if (!fs.existsSync(resolved)) continue;
      return { path: resolved, branch: itemBranch };
    }
    return null;
  }

  private async cleanupEphemeralWorktree(taskCwd: string, worktreePath: string): Promise<void> {
    if (!worktreePath || sameResolvedPath(worktreePath, taskCwd)) return;
    if (this.removeWorktree) {
      await this.removeWorktree({ cwd: taskCwd, worktreePath, force: true }).catch(() => undefined);
      return;
    }
    if (!fs.existsSync(worktreePath)) return;
    await runGitText(taskCwd, ["worktree", "remove", "--force", worktreePath]);
    await runGitText(taskCwd, ["worktree", "prune"]);
  }

  private async executeTask(task: ScheduledTaskItem, now: Date): Promise<ScheduledTaskItem> {
    const opts = { home: path.dirname(this.schedulesFile), dispatch: this.notifyPause, now };
    const guard = task.goalId || task.maxTotalBudgetUsd !== undefined
      ? (await importRepoModule<{ scheduleGuard: ScheduleGuard }>(
          "src/scheduled-tasks-store.mjs", this.services.getRepoRoot()
        )).scheduleGuard
      : undefined;
    let before: Awaited<ReturnType<ScheduleGuard>> | undefined;
    if (guard) {
      try {
        before = await guard(task, opts);
      } catch (err) {
        // guard 瞬态异常时跳过本次执行并记录错误，绝不写死 enabled: false 永久禁用任务
        const detail = err instanceof Error ? err.message : String(err);
        const tasks = await this.persistRunPatch(task.cwd, task.id, {
          pauseReason: "gate_open",
          lastError: `scheduleGuard 瞬态异常（已保留启用状态等待下次重试）：${detail}`.slice(0, 500)
        });
        return tasks.find((row) => row.id === task.id) ?? task;
      }
    }
    if (before?.pauseReason) {
      const tasks = await this.persistRunPatch(task.cwd, task.id, {
        pauseReason: before.pauseReason,
        ...(before.enabled === false ? { enabled: false } : {}),
        lastError: before.detail || before.pauseReason
      });
      return tasks.find(row => row.id === task.id) ?? task;
    }
    this.runningIds.add(task.id);
    try {
      return await this.executeGuarded(task, now, guard, before?.limit);
    } finally {
      this.runningIds.delete(task.id);
    }
  }

  private async executeGuarded(task: ScheduledTaskItem, now: Date, guard?: ScheduleGuard, remaining?: number): Promise<ScheduledTaskItem> {
    const taskCwd = path.resolve(task.cwd);
    const startedWallMs = this.nowMs();
    const startedIso = now.toISOString();
    const initialNext = computeNextRunAt(task.schedule, now, task.lastRunAt) ?? undefined;
    const budgetLimit = remaining !== undefined && Number.isFinite(remaining) ? remaining :
      typeof task.maxBudgetUsd === "number" && Number.isFinite(task.maxBudgetUsd)
        ? Number(task.maxBudgetUsd.toFixed(6))
        : undefined;
    const enforceIsolated = Boolean(task.enforceIsolatedWorktree);
    const requireIsolated = Boolean(task.isolatedWorktree || enforceIsolated);
    const persistentWorktree = isPersistentWorktreeTask(task, this.schedulesFile, this.persistentTaskIds);
    if (persistentWorktree) {
      this.persistentTaskIds.add(task.id);
    }

    await this.persistRunPatch(taskCwd, task.id, {
      lastStatus: "running", lastRunAt: startedIso, pauseReason: null,
      lastError: null,
      nextRunAt: initialNext ?? null
    });

    let latestTasks: ScheduledTaskItem[] = [];
    let runCwd = taskCwd;
    let worktreePath: string | undefined;
    let worktreeBranch: string | undefined;
    let executorInvoked = false;
    let costUsd = 0;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let changedFilesCount: number | undefined;
    let diffStat: string | undefined;
    let patchPreview: string | undefined;
    let runStatus: ScheduledTaskRunStatus = "ok";
    let runError: string | undefined;

    {
      try {
        // 1. 执行前单次预算上限门禁检查
        if (budgetLimit !== undefined && budgetLimit <= 0) {
          throw new BudgetExceededError(
            `任务「${task.name}」单次预算上限为 $${budgetLimit.toFixed(4)}（<= $0），已阻止执行（budget_exceeded）`,
            0,
            budgetLimit
          );
        }
        if (budgetLimit !== undefined && this.estimateRunCostUsd) {
          const estimated = await this.estimateRunCostUsd({ task, runCwd: taskCwd, now });
          if (typeof estimated === "number" && Number.isFinite(estimated) && estimated > budgetLimit) {
            throw new BudgetExceededError(
              `预估执行费用 $${estimated.toFixed(4)} 超出单次预算上限 $${budgetLimit.toFixed(4)}，已阻止执行（budget_exceeded）`,
              0,
              budgetLimit
            );
          }
        }

        // 2. 隔离 Worktree 创建/复用与 Fail-Closed 校验（绝不回退主工作区）
        if (requireIsolated) {
          const safeId = task.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 20) || "task";
          const branch = persistentWorktree
            ? normalizeGitBranchRef(task.lastWorktreeBranch) || `sched/persistent-${safeId}`
            : `sched/${safeId}-${now.getTime().toString(36)}`;

          let resolvedWt: string | undefined;
          let resolvedBranch = branch;

          if (persistentWorktree) {
            const existing = await this.findExistingWorktreeForBranch(taskCwd, branch);
            if (existing) {
              resolvedWt = existing.path;
              resolvedBranch = existing.branch;
            }
          }

          if (!resolvedWt) {
            if (!this.createWorktree) {
              throw new Error(
                enforceIsolated
                  ? "任务已开启强制独立 Worktree 隔离（enforceIsolatedWorktree），但未配置 Worktree 创建器，已拒绝在主工作区执行"
                  : "未配置隔离 Worktree 创建器，无法在 isolatedWorktree 模式下执行"
              );
            }
            try {
              const wt = await this.createWorktree({ cwd: taskCwd, branch, includeSync: true });
              if (!wt?.ok || !wt.path || !String(wt.path).trim()) {
                throw new Error(
                  `创建隔离 Git Worktree 失败（分支 ${branch}）${
                    enforceIsolated ? "，已拒绝回退至主工作区执行" : ""
                  }`
                );
              }
              resolvedWt = path.resolve(wt.path);
              resolvedBranch =
                typeof wt.branch === "string" && wt.branch.trim() ? wt.branch.trim() : branch;
            } catch (createErr) {
              if (persistentWorktree) {
                const retryExisting = await this.findExistingWorktreeForBranch(taskCwd, branch);
                if (retryExisting) {
                  resolvedWt = retryExisting.path;
                  resolvedBranch = retryExisting.branch;
                } else {
                  throw createErr;
                }
              } else {
                throw createErr;
              }
            }
          }

          if (sameResolvedPath(resolvedWt, taskCwd)) {
            throw new Error(
              `隔离 Worktree 路径异常（与主工作区相同：${resolvedWt}），已拒绝在主工作区执行`
            );
          }
          runCwd = resolvedWt;
          worktreePath = resolvedWt;
          worktreeBranch = resolvedBranch;
        }

        // 3. 执行任务并提取可选度量与产物
        executorInvoked = true;
        const execRes = await this.executor({ task: budgetLimit===undefined ? task : {...task,maxBudgetUsd:budgetLimit}, runCwd, now });
        if (execRes && typeof execRes === "object") {
          if (
            typeof execRes.costUsd === "number" &&
            Number.isFinite(execRes.costUsd) &&
            execRes.costUsd >= 0
          ) {
            costUsd = Number(execRes.costUsd.toFixed(6));
          }
          if (
            typeof execRes.inputTokens === "number" &&
            Number.isFinite(execRes.inputTokens) &&
            execRes.inputTokens >= 0
          ) {
            inputTokens = Math.floor(execRes.inputTokens);
          }
          if (
            typeof execRes.outputTokens === "number" &&
            Number.isFinite(execRes.outputTokens) &&
            execRes.outputTokens >= 0
          ) {
            outputTokens = Math.floor(execRes.outputTokens);
          }
          if (
            typeof execRes.changedFilesCount === "number" &&
            Number.isFinite(execRes.changedFilesCount) &&
            execRes.changedFilesCount >= 0
          ) {
            changedFilesCount = Math.floor(execRes.changedFilesCount);
          }
          if (typeof execRes.diffStat === "string" && execRes.diffStat.trim()) {
            diffStat = execRes.diffStat.trimEnd();
          }
          if (typeof execRes.patchPreview === "string" && execRes.patchPreview.length > 0) {
            patchPreview = truncateUtf8ByBytes(execRes.patchPreview, this.maxPatchBytes);
          }
        }

        // 4. 补采隔离 Worktree 变更文件与截断 Patch
        if (changedFilesCount === undefined || !diffStat || !patchPreview) {
          const captured = await this.capturePatchSafe(
            task,
            runCwd,
            taskCwd,
            worktreeBranch,
            Boolean(worktreePath)
          );
          if (captured) {
            if (changedFilesCount === undefined) changedFilesCount = captured.changedFilesCount;
            if (!diffStat && captured.diffStat) diffStat = captured.diffStat;
            if (!patchPreview && captured.patchPreview) {
              patchPreview = truncateUtf8ByBytes(captured.patchPreview, this.maxPatchBytes);
            }
          }
        }

        // 5. 执行后单次预算上限校验
        if (budgetLimit !== undefined && costUsd >= budgetLimit) {
          runStatus = "budget_exceeded";
          runError = `单次运行费用 $${costUsd.toFixed(4)} 达到或超出预算上限 $${budgetLimit.toFixed(4)}（budget_exceeded）`;
        }
      } catch (err) {
        if (executorInvoked && (changedFilesCount === undefined || !diffStat || !patchPreview)) {
          const captured = await this.capturePatchSafe(
            task,
            runCwd,
            taskCwd,
            worktreeBranch,
            Boolean(worktreePath)
          );
          if (captured) {
            if (changedFilesCount === undefined) changedFilesCount = captured.changedFilesCount;
            if (!diffStat && captured.diffStat) diffStat = captured.diffStat;
            if (!patchPreview && captured.patchPreview) {
              patchPreview = truncateUtf8ByBytes(captured.patchPreview, this.maxPatchBytes);
            }
          }
        }

        if (err instanceof BudgetExceededError) {
          runStatus = "budget_exceeded";
          costUsd = err.costUsd;
          runError = err.message;
        } else {
          runStatus = "error";
          runError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        // 非持久隔离任务在补丁采集结束后清理临时 worktree，避免长期堆积泄漏
        if (worktreePath && !persistentWorktree) {
          await this.cleanupEphemeralWorktree(taskCwd, worktreePath).catch(() => undefined);
        }
      }

      const durationMs = Math.max(0, this.nowMs() - startedWallMs);
      const finishedAt = new Date(now.getTime() + durationMs);
      const finishedIso = finishedAt.toISOString();
      // 基于实际结束时间计算下次触发时间，避免长任务刚结束即触发背靠背连发
      const nextRunAt = computeNextRunAt(task.schedule, finishedAt, finishedIso) ?? null;

      try {
        const recorded = await appendScheduledRunRecord(
          {
            taskId: task.id,
            taskName: task.name,
            cwd: taskCwd,
            startedAt: startedIso,
            finishedAt: finishedIso,
            durationMs,
            status: runStatus,
            isolatedWorktree: Boolean(worktreePath),
            ...(worktreePath ? { worktreePath } : {}),
            ...(worktreeBranch ? { worktreeBranch } : {}),
            costUsd,
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(budgetLimit !== undefined ? { budgetUsdLimit: budgetLimit } : {}),
            ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
            ...(diffStat ? { diffStat } : {}),
            ...(patchPreview ? { patchPreview } : {}),
            ...(runError ? { error: runError } : {})
          },
          {
            historyFile: this.historyFile,
            maxEntries: this.maxHistoryEntries,
            maxPatchBytes: this.maxPatchBytes
          }
        );
        this.onRunRecorded?.(recorded);
      } catch (err) {
        // 历史账本写入异常不阻断主状态回写，记录脱敏告警便于排查
        console.warn(
          `[Equaxis ScheduleRunner] failed to record schedule run (${task.id}): ${redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })}`
        );
      }

      const after: Awaited<ReturnType<ScheduleGuard>> | undefined = await guard
        ?.(task, {
          home: path.dirname(this.schedulesFile),
          dispatch: this.notifyPause,
          now: finishedAt,
          costUsd,
          tokens: (inputTokens ?? 0) + (outputTokens ?? 0)
        })
        .catch((guardErr) => ({
          pauseReason: "gate_open" as const,
          detail: `scheduleGuard 瞬态异常（保留启用状态）：${guardErr instanceof Error ? guardErr.message : String(guardErr)}`
        }));
      const effectiveRunError = runError ?? (after?.pauseReason === "gate_open" ? after.detail : undefined);
      latestTasks = await this.persistRunPatch(taskCwd, task.id, {
        ...(after?.pauseReason
          ? {
              pauseReason: after.pauseReason,
              ...(after.enabled === false ? { enabled: false } : {})
            }
          : {}),
        lastRunAt: startedIso,
        lastStatus: runStatus === "ok" ? "ok" : "error",
        lastError: effectiveRunError ? effectiveRunError.slice(0, 500) : null,
        nextRunAt,
        costUsd,
        runCountDelta: 1,
        ...(worktreeBranch ? { lastWorktreeBranch: worktreeBranch } : {})
      });
    }

    const updated =
      latestTasks.find((t) => t.id === task.id) ?? {
        ...task,
        lastRunAt: startedIso
      };
    return updated;
  }

  private async persistRunPatch(
    cwd: string,
    id: string,
    patch: ScheduledTaskRunStatePatch
  ): Promise<ScheduledTaskItem[]> {
    const tasks = await updateScheduledTaskRunState(
      { cwd, id, patch },
      this.services,
      this.schedulesFile
    );
    this.onTaskUpdated?.(cwd, tasks);
    return tasks;
  }

  /**
   * 扫描激活工作区并执行所有到期任务（并发安全：已在运行中的任务自动跳过）。
   */
  async tick(now: Date = new Date()): Promise<ScheduledTaskItem[]> {
    if (this.stopped) return [];
    const release = acquireScheduleLease(path.join(path.dirname(this.schedulesFile), "schedule-runner.lock"), {
      staleTtlMs: this.leaseStaleTtlMs
    });
    if (!release) return [];
    try {
      return await this.tickLocked(now);
    } finally {
      release();
    }
  }

  private async tickLocked(now: Date): Promise<ScheduledTaskItem[]> {
    const workspaceByCanonical = new Map<string, string>();
    for (const ws of this.getWorkspaces()) {
      if (ws && ws.trim()) {
        const key = canonicalComparePath(ws);
        if (!workspaceByCanonical.has(key)) {
          workspaceByCanonical.set(key, path.resolve(ws));
        }
      }
    }

    const seenTaskIds = new Set<string>();
    const dueTasks: ScheduledTaskItem[] = [];

    for (const cwd of workspaceByCanonical.values()) {
      let tasks: ScheduledTaskItem[] = [];
      try {
        tasks = await listScheduledTasks({ cwd }, this.services, this.schedulesFile);
      } catch {
        continue;
      }

      for (const task of tasks) {
        if (seenTaskIds.has(task.id)) continue;
        seenTaskIds.add(task.id);
        if (!task.enabled) continue;
        if (this.runningIds.has(task.id)) continue;
        const scheduledNextMs = task.nextRunAt ? Date.parse(task.nextRunAt) : Number.NaN;
        if (task.lastRunAt && Number.isFinite(scheduledNextMs) && now.getTime() < scheduledNextMs) {
          continue;
        }
        if (isScheduleDue(task.schedule, now, task.lastRunAt)) {
          dueTasks.push(task);
        }
      }
    }

    const executed: ScheduledTaskItem[] = [];
    await Promise.all(
      dueTasks.map((task) =>
        this.runTracked(async () => {
          if (this.stopped || this.runningIds.has(task.id)) return;
          const result = await this.executeTask(task, now);
          executed.push(result);
        })
      )
    );

    return executed;
  }

  /**
   * 立即手动执行指定定时任务，返回最新任务快照与工作区完整任务列表。
   */
  async runTaskNow(
    cwd: string,
    id: string,
    now: Date = new Date()
  ): Promise<{ ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] }> {
    const resolvedCwd = path.resolve(cwd);
    const trimmedId = String(id ?? "").trim();
    if (!trimmedId) {
      throw new Error("定时任务 ID 不能为空");
    }

    const release = acquireScheduleLease(path.join(path.dirname(this.schedulesFile), "schedule-runner.lock"), {
      staleTtlMs: this.leaseStaleTtlMs
    });
    if (!release) throw new Error("定时任务正在执行中，请勿重复触发");
    try {
      return await this.runNowLocked(resolvedCwd, trimmedId, now);
    } finally {
      release();
    }
  }

  private async runNowLocked(resolvedCwd: string, trimmedId: string, now: Date) {
    const tasks = await listScheduledTasks({ cwd: resolvedCwd }, this.services, this.schedulesFile);
    const target = tasks.find((t) => t.id === trimmedId);
    if (!target) {
      throw new Error(`未找到定时任务：${trimmedId}`);
    }
    if (this.runningIds.has(target.id)) {
      throw new Error(`定时任务正在执行中，请勿重复触发：${target.name}`);
    }

    let executed: ScheduledTaskItem | null = null;
    await this.runTracked(async () => {
      executed = await this.executeTask(target, now);
    });

    const latestTasks = await listScheduledTasks(
      { cwd: resolvedCwd },
      this.services,
      this.schedulesFile
    );
    const finalTask =
      latestTasks.find((t) => t.id === trimmedId) ??
      executed ?? {
        ...target,
        lastRunAt: now.toISOString(),
        lastStatus: "error" as const,
        lastError: "执行状态未落盘"
      };

    return {
      ok: finalTask.lastStatus !== "error" && !finalTask.pauseReason,
      task: finalTask,
      tasks: latestTasks
    };
  }
}
