import path from "node:path";
import type { ScheduledTaskItem } from "../shared/protocol.js";
import {
  defaultSchedulesPath,
  listScheduledTasks,
  updateScheduledTaskRunState
} from "./desktop-extras.js";
import type { EquaxisServices } from "./equaxis-services.js";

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

export interface DesktopScheduleRunnerOptions {
  services: EquaxisServices;
  schedulesFile?: string;
  pollIntervalMs?: number;
  getWorkspaces?: () => string[];
  createWorktree?: (params: {
    cwd: string;
    branch: string;
    includeSync?: boolean;
  }) => Promise<{ ok: boolean; path: string; branch: string }>;
  executor: (context: ScheduleExecutionContext) => Promise<void>;
  onTaskUpdated?: (cwd: string, tasks: ScheduledTaskItem[]) => void;
}

/**
 * 桌面定时任务真实执行器：
 * 周期扫描授权工作区内的定时任务与例程，按 Cron / `every Nm` 触发真实执行，
 * 并维护并发防重入锁、Worktree 隔离创建以及运行状态回写持久化。
 */
export class DesktopScheduleRunner {
  private readonly services: EquaxisServices;
  private readonly schedulesFile: string;
  private readonly pollIntervalMs: number;
  private readonly getWorkspaces: () => string[];
  private readonly createWorktree?: DesktopScheduleRunnerOptions["createWorktree"];
  private readonly executor: DesktopScheduleRunnerOptions["executor"];
  private readonly onTaskUpdated?: DesktopScheduleRunnerOptions["onTaskUpdated"];

  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly runningIds = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(options: DesktopScheduleRunnerOptions) {
    this.services = options.services;
    this.schedulesFile = options.schedulesFile ?? defaultSchedulesPath();
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 30_000);
    this.getWorkspaces = options.getWorkspaces ?? (() => [this.services.getRepoRoot()]);
    this.createWorktree = options.createWorktree;
    this.executor = options.executor;
    this.onTaskUpdated = options.onTaskUpdated;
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

  private async executeTask(task: ScheduledTaskItem, now: Date): Promise<ScheduledTaskItem> {
    this.runningIds.add(task.id);
    const taskCwd = path.resolve(task.cwd);
    const initialNext = computeNextRunAt(task.schedule, now, task.lastRunAt) ?? undefined;

    await this.persistRunPatch(taskCwd, task.id, {
      lastStatus: "running",
      lastError: null,
      nextRunAt: initialNext ?? null
    });

    let latestTasks: ScheduledTaskItem[] = [];
    try {
      let runCwd = taskCwd;
      if (task.isolatedWorktree) {
        if (!this.createWorktree) {
          throw new Error("未配置隔离 Worktree 创建器，无法在 isolatedWorktree 模式下执行");
        }
        const safeId = task.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 20) || "task";
        const branch = `sched/${safeId}-${now.getTime().toString(36)}`;
        const wt = await this.createWorktree({ cwd: taskCwd, branch, includeSync: true });
        if (!wt?.ok || !wt.path) {
          throw new Error(`创建隔离 Git Worktree 失败（分支 ${branch}）`);
        }
        runCwd = wt.path;
      }

      await this.executor({ task, runCwd, now });

      const finishedIso = now.toISOString();
      const nextRunAt = computeNextRunAt(task.schedule, now, finishedIso) ?? null;
      latestTasks = await this.persistRunPatch(taskCwd, task.id, {
        lastRunAt: finishedIso,
        lastStatus: "ok",
        lastError: null,
        nextRunAt
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const finishedIso = now.toISOString();
      const nextRunAt = computeNextRunAt(task.schedule, now, finishedIso) ?? null;
      latestTasks = await this.persistRunPatch(taskCwd, task.id, {
        lastRunAt: finishedIso,
        lastStatus: "error",
        lastError: errorMessage.slice(0, 500),
        nextRunAt
      });
    } finally {
      this.runningIds.delete(task.id);
    }

    const updated =
      latestTasks.find((t) => t.id === task.id) ?? {
        ...task,
        lastRunAt: now.toISOString()
      };
    return updated;
  }

  private async persistRunPatch(
    cwd: string,
    id: string,
    patch: {
      lastRunAt?: string;
      lastStatus?: "ok" | "error" | "running";
      lastError?: string | null;
      nextRunAt?: string | null;
    }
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
