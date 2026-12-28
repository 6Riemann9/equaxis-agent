import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import path from "node:path";
import type { ScheduledTaskItem } from "../../shared/protocol.js";
import { validateScheduleExpression } from "../../shared/schedule-validation.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { atomicWriteJsonFile, readFileSyncWithRetry, readJsonObjectSafe } from "./shared.js";
import {
  listDesktopProjectCompanionCandidateDirs,
  resolveDesktopProjectRuntimeDir
} from "../settings/shared.js";

const scheduleWriteLocks = new Map<string, Promise<unknown>>();

function withScheduleWriteLock<T>(schedulesFile: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(schedulesFile);
  const prev = scheduleWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => withFileLease(path.join(path.dirname(key), ".desktop-schedules.lock"), fn));
  scheduleWriteLocks.set(key, next);
  const cleanup = () => {
    if (scheduleWriteLocks.get(key) === next) {
      scheduleWriteLocks.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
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

export interface ScheduleOverrideEntry {
  pauseReason?: ScheduledTaskItem["pauseReason"];
  enabled?: boolean;
  hidden?: boolean;
  isolatedWorktree?: boolean;
  enforceIsolatedWorktree?: boolean;
  maxBudgetUsd?: number | null;
  lastRunAt?: string;
  lastStatus?: "ok" | "error" | "running";
  lastError?: string;
  nextRunAt?: string;
  totalCostUsd?: number;
  runCount?: number;
  lastCostUsd?: number;
  lastWorktreeBranch?: string;
}

export interface PersistedSchedulesDoc {
  version: number;
  tasks: ScheduledTaskItem[];
  overrides: Record<string, ScheduleOverrideEntry>;
}

export interface ScheduledTaskRunStatePatch {
  enabled?: boolean;
  pauseReason?: ScheduledTaskItem["pauseReason"] | null;
  lastRunAt?: string;
  lastStatus?: "ok" | "error" | "running";
  lastError?: string | null;
  nextRunAt?: string | null;
  costUsd?: number;
  totalCostUsd?: number;
  runCount?: number;
  runCountDelta?: number;
  lastCostUsd?: number;
  lastWorktreeBranch?: string | null;
  maxBudgetUsd?: number | null;
  enforceIsolatedWorktree?: boolean;
}

export function defaultSchedulesPath(): string {
  return path.join(resolveEquaxisHomeDir(), "desktop-schedules.json");
}

function formatIntervalMs(ms: unknown): string {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "every 30m";
  if (num % 3_600_000 === 0) return `every ${num / 3_600_000}h`;
  if (num % 60_000 === 0) return `every ${num / 60_000}m`;
  return `every ${Math.max(1, Math.round(num / 1000))}s`;
}

function parseValidatedMaxBudgetUsd(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean" || typeof raw === "object") {
    throw new Error("maxBudgetUsd 非法：必须为非负有限数字（USD）");
  }
  let num: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    num = Number(trimmed);
  } else if (typeof raw === "number") {
    num = raw;
  } else {
    throw new Error("maxBudgetUsd 非法：必须为非负有限数字（USD）");
  }
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`maxBudgetUsd 非法：必须为非负有限数字（收到 "${String(raw)}"）`);
  }
  return Number(num.toFixed(6));
}

function parseValidatedEnforceIsolated(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new Error("enforceIsolatedWorktree 非法：必须为布尔值");
  }
  return raw;
}

function parseValidatedNonNegNumber(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${label} 非法：必须为非负有限数字`);
  }
  return Number(raw.toFixed(6));
}

function parseValidatedNonNegInt(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${label} 非法：必须为非负整数`);
  }
  return Math.floor(raw);
}

function sanitizeOptionalNonNegNumber(raw: unknown, decimals = 6): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Number(raw.toFixed(decimals));
}

function sanitizeOptionalNonNegInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

function trimmedNonEmpty(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function pickRunMetadataFields(fields: {
  lastRunAt?: unknown;
  lastStatus?: unknown;
  lastError?: unknown;
  nextRunAt?: unknown;
  maxBudgetUsd?: number;
  enforceIsolatedWorktree?: boolean;
  totalCostUsd?: number;
  runCount?: number;
  lastCostUsd?: number;
  lastWorktreeBranch?: unknown;
}): Partial<ScheduledTaskItem> {
  const lastRunAt = trimmedNonEmpty(fields.lastRunAt);
  const lastError = trimmedNonEmpty(fields.lastError);
  const nextRunAt = trimmedNonEmpty(fields.nextRunAt);
  const lastWorktreeBranch = trimmedNonEmpty(fields.lastWorktreeBranch);
  const lastStatus =
    fields.lastStatus === "ok" || fields.lastStatus === "error" || fields.lastStatus === "running"
      ? fields.lastStatus
      : undefined;

  return {
    ...(lastRunAt ? { lastRunAt } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    ...(lastError ? { lastError } : {}),
    ...(nextRunAt ? { nextRunAt } : {}),
    ...(fields.maxBudgetUsd !== undefined ? { maxBudgetUsd: fields.maxBudgetUsd } : {}),
    ...(fields.enforceIsolatedWorktree !== undefined
      ? { enforceIsolatedWorktree: fields.enforceIsolatedWorktree }
      : {}),
    ...(fields.totalCostUsd !== undefined ? { totalCostUsd: fields.totalCostUsd } : {}),
    ...(fields.runCount !== undefined ? { runCount: fields.runCount } : {}),
    ...(fields.lastCostUsd !== undefined ? { lastCostUsd: fields.lastCostUsd } : {}),
    ...(lastWorktreeBranch ? { lastWorktreeBranch } : {})
  };
}

function sanitizePersistedTask(raw: unknown, fallbackCwd: string): ScheduledTaskItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = String(rec.id ?? "").trim();
  const name = String(rec.name ?? "").trim();
  const schedule = String(rec.schedule ?? "").trim();
  const prompt = String(rec.prompt ?? "").trim();
  if (!id || !name || !schedule || !prompt) return null;

  const cwdRaw = trimmedNonEmpty(rec.cwd) ?? fallbackCwd;
  const source =
    rec.source === "goal" || rec.source === "routine" || rec.source === "desktop"
      ? rec.source
      : "desktop";

  return {
    id,
    name,
    schedule,
    prompt,
    cwd: path.resolve(cwdRaw),
    ...(rec.createdBy === "agent" || rec.createdBy==="user" ? {createdBy:rec.createdBy} : {}),
    ...(typeof rec.goalId === "string" && rec.goalId ? {goalId: rec.goalId} : {}),
    ...(typeof rec.maxTotalBudgetUsd === "number" ? {maxTotalBudgetUsd: rec.maxTotalBudgetUsd} : {}),
    ...(typeof rec.pauseReason === "string" ? {pauseReason: rec.pauseReason as ScheduledTaskItem["pauseReason"]} : {}),
    isolatedWorktree: Boolean(rec.isolatedWorktree),
    ...(typeof rec.persistentWorktree === "boolean"
      ? { persistentWorktree: rec.persistentWorktree }
      : {}),
    ...(rec.worktreeBranchStrategy === "ephemeral" || rec.worktreeBranchStrategy === "persistent"
      ? { worktreeBranchStrategy: rec.worktreeBranchStrategy }
      : {}),
    enabled: rec.enabled !== false,
    source,
    ...pickRunMetadataFields({
      lastRunAt: rec.lastRunAt,
      lastStatus: rec.lastStatus,
      lastError: rec.lastError,
      nextRunAt: rec.nextRunAt,
      maxBudgetUsd: sanitizeOptionalNonNegNumber(rec.maxBudgetUsd),
      enforceIsolatedWorktree:
        typeof rec.enforceIsolatedWorktree === "boolean" ? rec.enforceIsolatedWorktree : undefined,
      totalCostUsd: sanitizeOptionalNonNegNumber(rec.totalCostUsd),
      runCount: sanitizeOptionalNonNegInt(rec.runCount),
      lastCostUsd: sanitizeOptionalNonNegNumber(rec.lastCostUsd),
      lastWorktreeBranch: rec.lastWorktreeBranch
    })
  };
}

function sanitizeScheduleOverrideEntry(raw: unknown): ScheduleOverrideEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const ov = raw as Record<string, unknown>;
  const ovBudget =
    ov.maxBudgetUsd === null ? null : sanitizeOptionalNonNegNumber(ov.maxBudgetUsd);
  const meta = pickRunMetadataFields({
    lastRunAt: ov.lastRunAt,
    lastStatus: ov.lastStatus,
    lastError: ov.lastError,
    nextRunAt: ov.nextRunAt,
    enforceIsolatedWorktree:
      typeof ov.enforceIsolatedWorktree === "boolean" ? ov.enforceIsolatedWorktree : undefined,
    totalCostUsd: sanitizeOptionalNonNegNumber(ov.totalCostUsd),
    runCount: sanitizeOptionalNonNegInt(ov.runCount),
    lastCostUsd: sanitizeOptionalNonNegNumber(ov.lastCostUsd),
    lastWorktreeBranch: ov.lastWorktreeBranch
  });
  return {
    ...(typeof ov.pauseReason==="string" ? {pauseReason:ov.pauseReason as ScheduledTaskItem["pauseReason"]} : {}),
    ...(typeof ov.enabled === "boolean" ? { enabled: ov.enabled } : {}),
    ...(typeof ov.hidden === "boolean" ? { hidden: ov.hidden } : {}),
    ...(typeof ov.isolatedWorktree === "boolean"
      ? { isolatedWorktree: ov.isolatedWorktree }
      : {}),
    ...(ovBudget !== undefined ? { maxBudgetUsd: ovBudget } : {}),
    ...meta
  };
}

function readSchedulesDoc(
  filePath: string,
  fallbackCwd: string,
  options?: { throwOnIoError?: boolean }
): PersistedSchedulesDoc {
  let raw: string;
  try {
    raw = readFileSyncWithRetry(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { version: 1, tasks: [], overrides: {} };
    }
    if (options?.throwOnIoError) {
      throw err;
    }
    // catch-ok: 只读列出定时任务时若文件不可读则安全回退空列表；写前读取已通过 throwOnIoError 显式抛错
    return { version: 1, tasks: [], overrides: {} };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return {
        version: 1,
        tasks: parsed
          .map((item) => sanitizePersistedTask(item, fallbackCwd))
          .filter((item): item is ScheduledTaskItem => item !== null),
        overrides: {}
      };
    }
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      const rawTasks = Array.isArray(rec.tasks) ? rec.tasks : [];
      const tasks = rawTasks
        .map((item) => sanitizePersistedTask(item, fallbackCwd))
        .filter((item): item is ScheduledTaskItem => item !== null);

      const overrides: Record<string, ScheduleOverrideEntry> = {};
      if (rec.overrides && typeof rec.overrides === "object" && !Array.isArray(rec.overrides)) {
        for (const [id, entry] of Object.entries(rec.overrides as Record<string, unknown>)) {
          if (!id.trim()) continue;
          const sanitized = sanitizeScheduleOverrideEntry(entry);
          if (sanitized) overrides[id.trim()] = sanitized;
        }
      }
      return { version: 1, tasks, overrides };
    }
  } catch {
    // catch-ok: 定时任务持久化文件 JSON 语法损坏时安全回退空列表
  }
  return { version: 1, tasks: [], overrides: {} };
}

function parseRoutineTask(
  item: unknown,
  resolvedCwd: string,
  seenIds: Set<string>,
  options: { fromRoutineFile: boolean }
): ScheduledTaskItem | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const id = String(rec.id ?? "").trim();
  const prompt = String(rec.instruction ?? rec.prompt ?? "").trim();
  if (!id || !prompt || seenIds.has(id)) return null;

  const teammate = options.fromRoutineFile && typeof rec.teammate === "string" ? rec.teammate.trim() : "";
  const name = options.fromRoutineFile
    ? trimmedNonEmpty(rec.name) ?? (teammate ? `@${teammate} routine` : `Routine ${id.slice(0, 8)}`)
    : String(rec.name ?? `Routine ${id.slice(0, 8)}`).trim();
  const schedule =
    trimmedNonEmpty(rec.schedule) ??
    (options.fromRoutineFile ? trimmedNonEmpty(rec.cron) : undefined) ??
    formatIntervalMs(rec.everyMs);
  const taskCwd =
    options.fromRoutineFile && trimmedNonEmpty(rec.cwd)
      ? path.resolve(resolvedCwd, trimmedNonEmpty(rec.cwd)!)
      : resolvedCwd;

  const lastRunAt = trimmedNonEmpty(rec.lastRunAt);
  const maxBudgetUsd = sanitizeOptionalNonNegNumber(rec.maxBudgetUsd);
  seenIds.add(id);
  return {
    id,
    name,
    schedule,
    prompt,
    cwd: taskCwd,
    isolatedWorktree: Boolean(rec.isolatedWorktree),
    enabled: rec.enabled !== false,
    source: "routine",
    ...(lastRunAt ? { lastRunAt } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(typeof rec.enforceIsolatedWorktree === "boolean"
      ? { enforceIsolatedWorktree: rec.enforceIsolatedWorktree }
      : {})
  };
}

async function discoverEquaxisWorkspaceSchedules(
  cwd: string,
  services: EquaxisServices
): Promise<ScheduledTaskItem[]> {
  const resolvedCwd = path.resolve(cwd);
  const discovered: ScheduledTaskItem[] = [];
  const seenIds = new Set<string>();
  const config = await services.loadConfigSafe(resolvedCwd);

  // 1. Companion 例程（优先用户隔离目录，兼容历史工作区 .equaxis/companion 与 .pi/companion）
  const routineFiles = [
    ...listDesktopProjectCompanionCandidateDirs(resolvedCwd).map((dir) => path.join(dir, "routines.json")),
    path.join(resolvedCwd, ".pi", "runtime", "companion", "routines.json")
  ];
  for (const routineFile of routineFiles) {
    try {
      if (!fs.existsSync(routineFile)) continue;
      const parsed = JSON.parse(fs.readFileSync(routineFile, "utf8")) as unknown;
      const rawRoutines = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { routines?: unknown }).routines)
          ? (parsed as { routines: unknown[] }).routines
          : [];
      for (const item of rawRoutines) {
        const task = parseRoutineTask(item, resolvedCwd, seenIds, { fromRoutineFile: true });
        if (task) discovered.push(task);
      }
    } catch {
      // catch-ok: 跳过不存在或损坏的 Companion routines.json 文件，继续扫描其他来源
    }
  }

  // 2. 工作区配置内联例程（如 .pi/equaxis.json 中的 companion.routines / schedules）
  const configRoutines = Array.isArray(config?.companion?.routines)
    ? config.companion.routines
    : Array.isArray(config?.schedules)
      ? config.schedules
      : [];
  for (const item of configRoutines) {
    const task = parseRoutineTask(item, resolvedCwd, seenIds, { fromRoutineFile: false });
    if (task) discovered.push(task);
  }

  // 3. GoalState 长期目标自动唤醒（用户隔离 goals 目录，兼容历史工作区 .pi/runtime/goals）
  try {
    const goalRoot = String(config?.goalState?.rootDir ?? ".equaxis/runtime/goals");
    const primaryGoalFile = path.join(resolveDesktopProjectRuntimeDir(resolvedCwd, "goals", goalRoot), "goal-state.json");
    const legacyGoalFile = path.resolve(resolvedCwd, ".pi", "runtime", "goals", "goal-state.json");
    const goalStateFile = fs.existsSync(primaryGoalFile) ? primaryGoalFile : legacyGoalFile;
    const autoWake = (config?.goalState?.autoWake ?? {}) as Record<string, unknown>;
    const intervalRaw = Number(autoWake.intervalMinutes);
    const intervalMinutes = Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.floor(intervalRaw) : 30;

    let activeGoal: Record<string, unknown> | null = null;
    if (fs.existsSync(goalStateFile)) {
      const goalDoc = readJsonObjectSafe(goalStateFile);
      const goals =
        goalDoc?.goals && typeof goalDoc.goals === "object" && !Array.isArray(goalDoc.goals)
          ? (goalDoc.goals as Record<string, Record<string, unknown>>)
          : null;
      const activeId = typeof goalDoc?.activeGoalId === "string" ? goalDoc.activeGoalId : "";
      if (goals && activeId && goals[activeId]) {
        activeGoal = goals[activeId];
      }
    }

    if ((activeGoal && !activeGoal.completedAt) || autoWake.enabled === true) {
      const goalId = activeGoal?.id ? `goal:${String(activeGoal.id)}` : "goal:auto-wake";
      if (!seenIds.has(goalId)) {
        const objective = String(activeGoal?.objective ?? "").trim();
        const nextAction = String(activeGoal?.nextAction ?? "").trim();
        const lastRunAt = trimmedNonEmpty(activeGoal?.updatedAt);
        seenIds.add(goalId);
        discovered.push({
          id: goalId,
          ...(activeGoal?.id ? { goalId: String(activeGoal.id) } : {}),
          name: objective ? `Goal: ${objective.slice(0, 52)}` : "Equaxis Goal Auto-Wake",
          schedule: `every ${intervalMinutes}m`,
          prompt: nextAction || objective || "Run Equaxis scheduled goal wake probe",
          cwd: resolvedCwd,
          isolatedWorktree: false,
          enabled: Boolean(autoWake.enabled),
          source: "goal",
          ...(lastRunAt ? { lastRunAt } : {})
        });
      }
    }
  } catch {
    // catch-ok: 跳过缺失或损坏的 goal-state.json，避免阻塞其余定时任务加载
  }

  return discovered;
}

export async function listScheduledTasks(
  params: { cwd: string },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  const resolvedCwd = path.resolve(params.cwd);
  const doc = readSchedulesDoc(schedulesFile, resolvedCwd);
  const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
  const byId = new Map<string, ScheduledTaskItem>();

  for (const item of doc.tasks) {
    // 仅返回属于当前工作区的桌面定时任务，避免全局 schedules 文件跨工作区串单
    if (!sameResolvedPath(item.cwd || resolvedCwd, resolvedCwd)) continue;
    byId.set(item.id, { ...item });
  }

  for (const wsItem of workspaceTasks) {
    if (byId.has(wsItem.id)) continue;
    const override = doc.overrides[wsItem.id];
    if (override?.hidden) continue;
    const merged: ScheduledTaskItem = {
      ...wsItem,
      ...(override?.pauseReason ? {pauseReason:override.pauseReason} : {}),
      ...(typeof override?.enabled === "boolean" ? { enabled: override.enabled } : {}),
      ...(typeof override?.isolatedWorktree === "boolean"
        ? { isolatedWorktree: override.isolatedWorktree }
        : {}),
      ...(typeof override?.enforceIsolatedWorktree === "boolean"
        ? { enforceIsolatedWorktree: override.enforceIsolatedWorktree }
        : {}),
      ...(override?.lastRunAt ? { lastRunAt: override.lastRunAt } : {}),
      ...(override?.lastStatus ? { lastStatus: override.lastStatus } : {}),
      ...(override?.lastError ? { lastError: override.lastError } : {}),
      ...(override?.nextRunAt ? { nextRunAt: override.nextRunAt } : {}),
      ...(override?.totalCostUsd !== undefined ? { totalCostUsd: override.totalCostUsd } : {}),
      ...(override?.runCount !== undefined ? { runCount: override.runCount } : {}),
      ...(override?.lastCostUsd !== undefined ? { lastCostUsd: override.lastCostUsd } : {}),
      ...(override?.lastWorktreeBranch ? { lastWorktreeBranch: override.lastWorktreeBranch } : {})
    };
    if (override?.maxBudgetUsd === null) {
      delete merged.maxBudgetUsd;
    } else if (typeof override?.maxBudgetUsd === "number") {
      merged.maxBudgetUsd = override.maxBudgetUsd;
    }
    byId.set(wsItem.id, merged);
  }

  return [...byId.values()];
}

function applyRunStatePatch(
  target: Omit<Partial<ScheduledTaskItem>, "maxBudgetUsd"> & { maxBudgetUsd?: number | null },
  patch: ScheduledTaskRunStatePatch
): void {
  if (patch.enabled !== undefined) target.enabled = patch.enabled;
  if (patch.pauseReason === null) delete target.pauseReason;
  else if (patch.pauseReason !== undefined) target.pauseReason = patch.pauseReason;
  if (patch.lastRunAt !== undefined) target.lastRunAt = patch.lastRunAt;
  if (patch.lastStatus !== undefined) target.lastStatus = patch.lastStatus;
  if (patch.lastError === null) delete target.lastError;
  else if (patch.lastError !== undefined) target.lastError = patch.lastError;
  if (patch.nextRunAt === null) delete target.nextRunAt;
  else if (patch.nextRunAt !== undefined) target.nextRunAt = patch.nextRunAt;

  if (patch.maxBudgetUsd === null) {
    delete target.maxBudgetUsd;
  } else if (patch.maxBudgetUsd !== undefined) {
    target.maxBudgetUsd = parseValidatedMaxBudgetUsd(patch.maxBudgetUsd);
  }
  if (patch.enforceIsolatedWorktree !== undefined) {
    target.enforceIsolatedWorktree = parseValidatedEnforceIsolated(patch.enforceIsolatedWorktree);
  }

  if (patch.costUsd !== undefined) {
    const delta = parseValidatedNonNegNumber(patch.costUsd, "costUsd");
    target.lastCostUsd = delta;
    target.totalCostUsd = Number(((target.totalCostUsd ?? 0) + delta).toFixed(6));
  } else {
    if (patch.totalCostUsd !== undefined) {
      target.totalCostUsd = parseValidatedNonNegNumber(patch.totalCostUsd, "totalCostUsd");
    }
    if (patch.lastCostUsd !== undefined) {
      target.lastCostUsd = parseValidatedNonNegNumber(patch.lastCostUsd, "lastCostUsd");
    }
  }

  if (patch.runCountDelta !== undefined) {
    const delta = parseValidatedNonNegInt(patch.runCountDelta, "runCountDelta");
    target.runCount = (target.runCount ?? 0) + delta;
  } else if (patch.runCount !== undefined) {
    target.runCount = parseValidatedNonNegInt(patch.runCount, "runCount");
  }

  if (patch.lastWorktreeBranch === null) {
    delete target.lastWorktreeBranch;
  } else if (patch.lastWorktreeBranch !== undefined) {
    const trimmed = patch.lastWorktreeBranch.trim();
    if (trimmed) {
      target.lastWorktreeBranch = trimmed;
    } else {
      delete target.lastWorktreeBranch;
    }
  }
}

export async function updateScheduledTaskRunState(
  params: {
    cwd: string;
    id: string;
    patch: ScheduledTaskRunStatePatch;
  },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  return await withScheduleWriteLock(schedulesFile, async () => {
    const resolvedCwd = path.resolve(params.cwd);
    const id = String(params.id ?? "").trim();
    if (!id) throw new Error("Scheduled task id is required");

    const doc = readSchedulesDoc(schedulesFile, resolvedCwd, { throwOnIoError: true });
    const idx = doc.tasks.findIndex((t) => t.id === id);

    if (idx !== -1) {
      const nextTask: ScheduledTaskItem = { ...doc.tasks[idx] };
      applyRunStatePatch(nextTask, params.patch);
      doc.tasks[idx] = nextTask;
    } else {
      const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
      if (workspaceTasks.some((t) => t.id === id)) {
        const prev = doc.overrides[id] ?? {};
        const nextOverride: ScheduleOverrideEntry = { ...prev };
        applyRunStatePatch(nextOverride, params.patch);
        doc.overrides[id] = nextOverride;
      }
    }

    atomicWriteJsonFile(schedulesFile, doc);
    return await listScheduledTasks({ cwd: resolvedCwd }, services, schedulesFile);
  });
}

export async function upsertScheduledTask(
  params: { cwd: string; task: Omit<ScheduledTaskItem, "source"> },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  return await withScheduleWriteLock(schedulesFile, async () => {
    const resolvedCwd = path.resolve(params.cwd);
    const input = params?.task;
    if (!input || typeof input !== "object") {
      throw new Error("task payload is required");
    }

    const name = String(input.name ?? "").trim();
    const schedule = String(input.schedule ?? "").trim();
    const prompt = String(input.prompt ?? "").trim();
    if (!name) throw new Error("Scheduled task name is required");
    if (!schedule) throw new Error("Scheduled task schedule is required");
    const scheduleCheck = validateScheduleExpression(schedule);
    if (!scheduleCheck.ok) {
      throw new Error(scheduleCheck.error);
    }
    if (!prompt) throw new Error("Scheduled task prompt is required");

    const maxBudgetUsd = parseValidatedMaxBudgetUsd(input.maxBudgetUsd);
    const enforceIsolatedWorktree = parseValidatedEnforceIsolated(input.enforceIsolatedWorktree);
    const total=input.maxTotalBudgetUsd;
    if (total!==undefined && (!Number.isFinite(total) || total<=0 || total<(maxBudgetUsd??0))) {
      throw new Error("Invalid cumulative budget");
    }
    const limits={
      ...(total!==undefined ? {maxTotalBudgetUsd:total} : {}),
      ...(trimmedNonEmpty(input.goalId) ? {goalId:trimmedNonEmpty(input.goalId)} : {})
    };
    const inputTotalCost =
      input.totalCostUsd !== undefined
        ? parseValidatedNonNegNumber(input.totalCostUsd, "totalCostUsd")
        : undefined;
    const inputRunCount =
      input.runCount !== undefined ? parseValidatedNonNegInt(input.runCount, "runCount") : undefined;
    const inputLastCost =
      input.lastCostUsd !== undefined
        ? parseValidatedNonNegNumber(input.lastCostUsd, "lastCostUsd")
        : undefined;
    const inputLastBranch = trimmedNonEmpty(input.lastWorktreeBranch);
    const inputPersistentWorktree =
      typeof input.persistentWorktree === "boolean" ? input.persistentWorktree : undefined;
    const inputBranchStrategy =
      input.worktreeBranchStrategy === "ephemeral" || input.worktreeBranchStrategy === "persistent"
        ? input.worktreeBranchStrategy
        : undefined;

    const id = String(input.id ?? "").trim() || `sched-${randomUUID()}`;
    const doc = readSchedulesDoc(schedulesFile, resolvedCwd, { throwOnIoError: true });
    const existingIdx = doc.tasks.findIndex((t) => t.id === id);

    if (existingIdx !== -1) {
      const prev = doc.tasks[existingIdx];
      const nextPersistentWorktree = inputPersistentWorktree ?? prev.persistentWorktree;
      const nextBranchStrategy = inputBranchStrategy ?? prev.worktreeBranchStrategy;
      doc.tasks[existingIdx] = {
        ...prev, ...limits,
        ...(input.enabled !== false ? {pauseReason: undefined} : {pauseReason: "manual" as const}),
        id,
        name,
        schedule,
        prompt,
        cwd: path.resolve(trimmedNonEmpty(input.cwd) ?? prev.cwd ?? resolvedCwd),
        isolatedWorktree: Boolean(input.isolatedWorktree),
        ...(nextPersistentWorktree !== undefined
          ? { persistentWorktree: nextPersistentWorktree }
          : {}),
        ...(nextBranchStrategy !== undefined
          ? { worktreeBranchStrategy: nextBranchStrategy }
          : {}),
        enabled: input.enabled !== false,
        source: "desktop",
        ...pickRunMetadataFields({
          lastRunAt: trimmedNonEmpty(input.lastRunAt) ?? prev.lastRunAt,
          lastStatus: input.lastStatus ?? prev.lastStatus,
          lastError: trimmedNonEmpty(input.lastError) ?? prev.lastError,
          nextRunAt: trimmedNonEmpty(input.nextRunAt) ?? prev.nextRunAt,
          maxBudgetUsd,
          enforceIsolatedWorktree,
          totalCostUsd: inputTotalCost ?? prev.totalCostUsd,
          runCount: inputRunCount ?? prev.runCount,
          lastCostUsd: inputLastCost ?? prev.lastCostUsd,
          lastWorktreeBranch: inputLastBranch ?? prev.lastWorktreeBranch
        })
      };
    } else {
      const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
      const matchingWorkspace = workspaceTasks.find((t) => t.id === id);
      if (matchingWorkspace) {
        doc.overrides[id] = {
          ...(doc.overrides[id] ?? {}),
          enabled: input.enabled !== false,
          hidden: false,
          isolatedWorktree: Boolean(input.isolatedWorktree),
          ...(enforceIsolatedWorktree !== undefined ? { enforceIsolatedWorktree } : {}),
          maxBudgetUsd: maxBudgetUsd ?? null
        };
      } else {
        doc.tasks.push({
          ...limits, createdBy:"user",
          id,
          name,
          schedule,
          prompt,
          cwd: path.resolve(trimmedNonEmpty(input.cwd) ?? resolvedCwd),
          isolatedWorktree: Boolean(input.isolatedWorktree),
          ...(inputPersistentWorktree !== undefined
            ? { persistentWorktree: inputPersistentWorktree }
            : {}),
          ...(inputBranchStrategy !== undefined
            ? { worktreeBranchStrategy: inputBranchStrategy }
            : {}),
          enabled: input.enabled !== false,
          source: "desktop",
          ...pickRunMetadataFields({
            lastRunAt: input.lastRunAt,
            lastStatus: input.lastStatus,
            lastError: input.lastError,
            nextRunAt: input.nextRunAt,
            maxBudgetUsd,
            enforceIsolatedWorktree,
            totalCostUsd: inputTotalCost,
            runCount: inputRunCount,
            lastCostUsd: inputLastCost,
            lastWorktreeBranch: inputLastBranch
          })
        });
      }
    }

    atomicWriteJsonFile(schedulesFile, doc);
    return await listScheduledTasks({ cwd: resolvedCwd }, services, schedulesFile);
  });
}

export async function deleteScheduledTask(
  params: { cwd: string; id: string },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  return await withScheduleWriteLock(schedulesFile, async () => {
    const resolvedCwd = path.resolve(params.cwd);
    const id = String(params?.id ?? "").trim();
    if (!id) {
      throw new Error("Scheduled task id is required");
    }

    const doc = readSchedulesDoc(schedulesFile, resolvedCwd, { throwOnIoError: true });
    const beforeLen = doc.tasks.length;
    doc.tasks = doc.tasks.filter((t) => t.id !== id);
    const removedFromDesktop = doc.tasks.length !== beforeLen;

    if (!removedFromDesktop) {
      const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
      if (workspaceTasks.some((t) => t.id === id)) {
        doc.overrides[id] = {
          ...(doc.overrides[id] ?? {}),
          hidden: true
        };
      }
    }

    atomicWriteJsonFile(schedulesFile, doc);
    return await listScheduledTasks({ cwd: resolvedCwd }, services, schedulesFile);
  });
}
