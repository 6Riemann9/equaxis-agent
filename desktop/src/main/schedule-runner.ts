import { execFile } from "node:child_process";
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

const execFileAsync = promisify(execFile);

const EVERY_INTERVAL_RE =
  /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i;

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

/**
 * 解析 `every <N>s|m|h` 间隔表达式为毫秒数；不匹配时返回 null。
 */
export function parseEveryIntervalMs(schedule: string): number | null {
  const match = EVERY_INTERVAL_RE.exec(String(schedule ?? "").trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit.startsWith("h")) return amount * 3_600_000;
  if (unit.startsWith("m")) return amount * 60_000;
  return amount * 1000;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number
): { values: Set<number>; wildcard: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const wildcard = trimmed === "*";
  const values = new Set<number>();
  const parts = trimmed.split(",");

  for (const part of parts) {
    const token = part.trim();
    if (!token) return null;

    const slashParts = token.split("/");
    if (slashParts.length > 2) return null;

    const rangePart = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) return null;
      step = Number(slashParts[1]);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return null;
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/.test(rangePart)) return null;
      const single = Number(rangePart);
      if (single < min || single > max) return null;
      start = single;
      // Cron `n/step` 语义从 n 开始按步长持续到上限，单值 `n` 仅取自身
      end = slashParts.length === 2 ? max : single;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v);
    }
  }

  return values.size > 0 ? { values, wildcard } : null;
}

/**
 * 解析标准 5 段 Cron 表达式（分 时 日 月 周，支持 `*`、`*\/n`、`a-b`、`a,b` 与周日 `0`/`7` 等价）。
 */
export function parseCronExpression(expr: string): ParsedCron | null {
  const fields = String(expr ?? "").trim().split(/\s+/);
  if (fields.length !== 5) return null;

  const minuteField = parseCronField(fields[0], 0, 59);
  const hourField = parseCronField(fields[1], 0, 23);
  const domField = parseCronField(fields[2], 1, 31);
  const monthField = parseCronField(fields[3], 1, 12);
  const dowField = parseCronField(fields[4], 0, 7, (v) => (v === 7 ? 0 : v));

  if (!minuteField || !hourField || !domField || !monthField || !dowField) {
    return null;
  }

  return {
    minutes: minuteField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.wildcard,
    dowWildcard: dowField.wildcard
  };
}

function cronMatchesDay(cron: ParsedCron, date: Date): boolean {
  const month = date.getMonth() + 1;
  if (!cron.months.has(month)) return false;

  const domMatch = cron.daysOfMonth.has(date.getDate());
  const dowMatch = cron.daysOfWeek.has(date.getDay());

  if (cron.domWildcard && cron.dowWildcard) return true;
  if (cron.domWildcard) return dowMatch;
  if (cron.dowWildcard) return domMatch;
  // 标准 Vixie Cron：日与周均受限时满足其一即可触发
  return domMatch || dowMatch;
}

function cronMatchesDate(cron: ParsedCron, date: Date): boolean {
  return (
    cronMatchesDay(cron, date) &&
    cron.hours.has(date.getHours()) &&
    cron.minutes.has(date.getMinutes())
  );
}

function isSameLocalMinute(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate() &&
    left.getHours() === right.getHours() &&
    left.getMinutes() === right.getMinutes()
  );
}

/**
 * 判断定时任务在当前时刻是否到期（支持 5 段 Cron 与 `every <N>s|m|h`）。
 */
export function isScheduleDue(
  schedule: string,
  now: Date = new Date(),
  lastRunAt?: string
): boolean {
  const intervalMs = parseEveryIntervalMs(schedule);
  if (intervalMs !== null) {
    if (!lastRunAt) return true;
    const lastMs = Date.parse(lastRunAt);
    if (!Number.isFinite(lastMs)) return true;
    return now.getTime() - lastMs >= intervalMs;
  }

  const cron = parseCronExpression(schedule);
  if (!cron) return false;
  if (!cronMatchesDate(cron, now)) return false;

  if (lastRunAt) {
    const lastMs = Date.parse(lastRunAt);
    if (Number.isFinite(lastMs)) {
      const lastDate = new Date(lastMs);
      if (isSameLocalMinute(lastDate, now) || lastMs > now.getTime()) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 计算定时任务下一次预计触发时间的 ISO 字符串。
 */
export function computeNextRunAt(
  schedule: string,
  now: Date = new Date(),
  lastRunAt?: string
): string | null {
  const intervalMs = parseEveryIntervalMs(schedule);
  if (intervalMs !== null) {
    const baseMs =
      lastRunAt && Number.isFinite(Date.parse(lastRunAt))
        ? Math.max(now.getTime(), Date.parse(lastRunAt) + intervalMs)
        : now.getTime() + intervalMs;
    return new Date(baseMs).toISOString();
  }

  const cron = parseCronExpression(schedule);
  if (!cron) return null;

  // 从下一整分钟开始向前搜索最多 4 年（覆盖闰年 2 月 29 日）
  const cursor = new Date(now.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxLimitMs = now.getTime() + 4 * 366 * 86_400_000;
  while (cursor.getTime() <= maxLimitMs) {
    if (!cronMatchesDay(cron, cursor)) {
      cursor.setHours(0, 0, 0, 0);
      cursor.setDate(cursor.getDate() + 1);
      continue;
    }
    if (!cron.hours.has(cursor.getHours())) {
      cursor.setMinutes(0, 0, 0);
      cursor.setHours(cursor.getHours() + 1);
      continue;
    }
    if (!cron.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1);
      continue;
    }
    return cursor.toISOString();
  }

  return null;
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
  getWorkspaces?: () => string[];
  createWorktree?: (params: {
    cwd: string;
    branch: string;
    includeSync?: boolean;
  }) => Promise<{ ok: boolean; path: string; branch: string }>;
  captureWorktreePatch?: CaptureWorktreePatchHook;
  estimateRunCostUsd?: (context: ScheduleExecutionContext) => Promise<number | undefined> | number | undefined;
  executor: (context: ScheduleExecutionContext) => Promise<void | ScheduleExecutionResult>;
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

function sameResolvedPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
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
      // 无法读取的未追踪文件安全跳过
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
  private readonly getWorkspaces: () => string[];
  private readonly createWorktree?: DesktopScheduleRunnerOptions["createWorktree"];
  private readonly captureWorktreePatch?: CaptureWorktreePatchHook;
  private readonly estimateRunCostUsd?: DesktopScheduleRunnerOptions["estimateRunCostUsd"];
  private readonly executor: DesktopScheduleRunnerOptions["executor"];
  private readonly onTaskUpdated?: DesktopScheduleRunnerOptions["onTaskUpdated"];
  private readonly onRunRecorded?: DesktopScheduleRunnerOptions["onRunRecorded"];

  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly runningIds = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(options: DesktopScheduleRunnerOptions) {
    this.services = options.services;
    this.schedulesFile = options.schedulesFile ?? defaultSchedulesPath();
    this.historyFile = options.historyFile ?? deriveDefaultHistoryFile(options.schedulesFile);
    this.maxHistoryEntries = options.maxHistoryEntries ?? DEFAULT_SCHEDULE_RUNS_MAX_ENTRIES;
    this.maxPatchBytes = options.maxPatchBytes ?? DEFAULT_SCHEDULE_PATCH_MAX_BYTES;
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 30_000);
    this.getWorkspaces = options.getWorkspaces ?? (() => [this.services.getRepoRoot()]);
    this.createWorktree = options.createWorktree;
    this.captureWorktreePatch = options.captureWorktreePatch;
    this.estimateRunCostUsd = options.estimateRunCostUsd;
    this.executor = options.executor;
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

  private async executeTask(task: ScheduledTaskItem, now: Date): Promise<ScheduledTaskItem> {
    this.runningIds.add(task.id);
    const taskCwd = path.resolve(task.cwd);
    const startedWallMs = Date.now();
    const startedIso = now.toISOString();
    const initialNext = computeNextRunAt(task.schedule, now, task.lastRunAt) ?? undefined;
    const budgetLimit =
      typeof task.maxBudgetUsd === "number" && Number.isFinite(task.maxBudgetUsd)
        ? Number(task.maxBudgetUsd.toFixed(6))
        : undefined;
    const enforceIsolated = Boolean(task.enforceIsolatedWorktree);
    const requireIsolated = Boolean(task.isolatedWorktree || enforceIsolated);

    await this.persistRunPatch(taskCwd, task.id, {
      lastStatus: "running",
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

    try {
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

        // 2. 隔离 Worktree 创建与 Fail-Closed 校验（绝不回退主工作区）
        if (requireIsolated) {
          if (!this.createWorktree) {
            throw new Error(
              enforceIsolated
                ? "任务已开启强制独立 Worktree 隔离（enforceIsolatedWorktree），但未配置 Worktree 创建器，已拒绝在主工作区执行"
                : "未配置隔离 Worktree 创建器，无法在 isolatedWorktree 模式下执行"
            );
          }
          const safeId = task.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 20) || "task";
          const branch = `sched/${safeId}-${now.getTime().toString(36)}`;
          const wt = await this.createWorktree({ cwd: taskCwd, branch, includeSync: true });
          if (!wt?.ok || !wt.path || !String(wt.path).trim()) {
            throw new Error(
              `创建隔离 Git Worktree 失败（分支 ${branch}）${
                enforceIsolated ? "，已拒绝回退至主工作区执行" : ""
              }`
            );
          }
          const resolvedWt = path.resolve(wt.path);
          if (sameResolvedPath(resolvedWt, taskCwd)) {
            throw new Error(
              `隔离 Worktree 路径异常（与主工作区相同：${resolvedWt}），已拒绝在主工作区执行`
            );
          }
          runCwd = resolvedWt;
          worktreePath = resolvedWt;
          worktreeBranch =
            typeof wt.branch === "string" && wt.branch.trim() ? wt.branch.trim() : branch;
        }

        // 3. 执行任务并提取可选度量与产物
        executorInvoked = true;
        const execRes = await this.executor({ task, runCwd, now });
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
        if (budgetLimit !== undefined && costUsd > budgetLimit) {
          runStatus = "budget_exceeded";
          runError = `单次运行费用 $${costUsd.toFixed(4)} 超出预算上限 $${budgetLimit.toFixed(4)}（budget_exceeded）`;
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
      }

      const durationMs = Math.max(0, Date.now() - startedWallMs);
      const finishedIso = new Date(now.getTime() + durationMs).toISOString();
      const nextRunAt = computeNextRunAt(task.schedule, now, startedIso) ?? null;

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
      } catch {
        // 历史账本写入异常不阻断主状态回写
      }

      latestTasks = await this.persistRunPatch(taskCwd, task.id, {
        lastRunAt: startedIso,
        lastStatus: runStatus === "ok" ? "ok" : "error",
        lastError: runError ? runError.slice(0, 500) : null,
        nextRunAt,
        costUsd,
        runCountDelta: 1,
        ...(worktreeBranch ? { lastWorktreeBranch: worktreeBranch } : {})
      });
    } finally {
      this.runningIds.delete(task.id);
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

    const workspaceSet = new Set<string>();
    for (const ws of this.getWorkspaces()) {
      if (ws && ws.trim()) {
        workspaceSet.add(path.resolve(ws));
      }
    }

    const seenTaskIds = new Set<string>();
    const dueTasks: ScheduledTaskItem[] = [];

    for (const cwd of workspaceSet) {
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
      ok: finalTask.lastStatus !== "error",
      task: finalTask,
      tasks: latestTasks
    };
  }
}
