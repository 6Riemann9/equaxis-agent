import type { ScheduledTaskItem, ScheduledTaskRunRecord } from "@shared/protocol";
import { isValidScheduleExpression } from "@shared/schedule-validation";
import type { I18nKey } from "../../lib/i18n";

export const DEFAULT_CRON_SCHEDULE = "0 9 * * 1-5";

export const CRON_PRESETS = [
  { expr: "0 9 * * 1-5", labelZh: "工作日 09:00", labelEn: "Weekdays 09:00" },
  { expr: "*/30 * * * *", labelZh: "每 30 分钟 (Cron)", labelEn: "Every 30m (Cron)" },
  { expr: "every 30m", labelZh: "每 30 分钟间隔", labelEn: "Every 30m" },
  { expr: "0 18 * * *", labelZh: "每日 18:00", labelEn: "Daily 18:00" },
  { expr: "0 2 * * 0", labelZh: "每周日 02:00", labelEn: "Sundays 02:00" }
] as const;

export const PROMPT_TEMPLATES = [
  {
    labelZh: "Diff 安全审查",
    labelEn: "Diff Security Audit",
    promptZh: "/code-review 检查最近变更中的潜在缺陷、类型问题和安全边界，输出精简报告。",
    promptEn: "/code-review Audit recent changes for bugs, type regressions, and security risks."
  },
  {
    labelZh: "回归测试巡检",
    labelEn: "Test Suite Sweep",
    promptZh: "运行当前项目完整测试与类型检查，若发现失败项请定位根因并生成修复补丁。",
    promptEn: "Run full project tests and typechecks; isolate any failures and prepare a minimal fix."
  },
  {
    labelZh: "记忆整合与索引修剪",
    labelEn: "Memory Dream",
    promptZh: "/memory-dream 整理近期会话 Transcripts 与笔记，生成交叉引用 Wiki 并更新 MEMORY.md 索引。",
    promptEn: "/memory-dream Consolidate recent transcripts and notes into MEMORY.md and wiki pages."
  }
] as const;

export type ScheduledTaskFilter = "all" | "enabled" | "paused";

export interface ScheduledTaskFormDraft {
  editingId: string | null;
  name: string;
  schedule: string;
  targetCwd: string;
  prompt: string;
  isolatedWorktree: boolean;
  enforceIsolatedWorktree: boolean;
  maxBudgetUsdInput: string;
  enabled: boolean;
}

export type ScheduledUpsertPayload = Omit<ScheduledTaskItem, "source">;

export type ScheduledDraftValidationResult =
  | { ok: true; payload: ScheduledUpsertPayload }
  | { ok: false; errorKey: I18nKey };

export function makeScheduleId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `sched-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `sched-${Date.now().toString(36)}`;
}

export function createEmptyTaskDraft(cwd: string): ScheduledTaskFormDraft {
  return {
    editingId: null,
    name: "",
    schedule: DEFAULT_CRON_SCHEDULE,
    targetCwd: cwd,
    prompt: "",
    isolatedWorktree: true,
    enforceIsolatedWorktree: false,
    maxBudgetUsdInput: "",
    enabled: true
  };
}

export function createEditTaskDraft(
  task: ScheduledTaskItem,
  fallbackCwd: string
): ScheduledTaskFormDraft {
  return {
    editingId: task.id,
    name: task.name,
    schedule: task.schedule,
    targetCwd: task.cwd || fallbackCwd,
    prompt: task.prompt,
    isolatedWorktree: Boolean(task.isolatedWorktree || task.enforceIsolatedWorktree),
    enforceIsolatedWorktree: Boolean(task.enforceIsolatedWorktree),
    maxBudgetUsdInput:
      typeof task.maxBudgetUsd === "number" && Number.isFinite(task.maxBudgetUsd)
        ? String(task.maxBudgetUsd)
        : "",
    enabled: task.enabled
  };
}

export function validateAndBuildUpsertPayload(
  draft: ScheduledTaskFormDraft,
  fallbackCwd: string,
  existing?: ScheduledTaskItem
): ScheduledDraftValidationResult {
  const trimmedName = draft.name.trim();
  const trimmedSchedule = draft.schedule.trim();
  const trimmedPrompt = draft.prompt.trim();
  const trimmedCwd = (draft.targetCwd || fallbackCwd).trim();

  if (!trimmedName || !trimmedSchedule || !trimmedPrompt || !trimmedCwd) {
    return { ok: false, errorKey: "vm.scheduled.missingFields" };
  }

  if (!isValidScheduleExpression(trimmedSchedule)) {
    return { ok: false, errorKey: "vm.scheduled.invalidSchedule" };
  }

  const trimmedBudget = draft.maxBudgetUsdInput.trim();
  let parsedBudget: number | undefined;
  if (trimmedBudget !== "") {
    const numericBudget = Number(trimmedBudget);
    if (!Number.isFinite(numericBudget) || numericBudget < 0) {
      return { ok: false, errorKey: "vm.scheduled.invalidBudget" };
    }
    parsedBudget = Number(numericBudget.toFixed(6));
  }

  return {
    ok: true,
    payload: {
      id: draft.editingId ?? makeScheduleId(),
      name: trimmedName,
      schedule: trimmedSchedule,
      prompt: trimmedPrompt,
      cwd: trimmedCwd,
      isolatedWorktree: Boolean(draft.isolatedWorktree || draft.enforceIsolatedWorktree),
      enforceIsolatedWorktree: draft.enforceIsolatedWorktree,
      enabled: draft.enabled,
      ...(parsedBudget !== undefined ? { maxBudgetUsd: parsedBudget } : {}),
      ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
      ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      ...(existing?.lastError ? { lastError: existing.lastError } : {}),
      ...(existing?.nextRunAt ? { nextRunAt: existing.nextRunAt } : {}),
      ...(existing?.totalCostUsd !== undefined ? { totalCostUsd: existing.totalCostUsd } : {}),
      ...(existing?.runCount !== undefined ? { runCount: existing.runCount } : {}),
      ...(existing?.lastCostUsd !== undefined ? { lastCostUsd: existing.lastCostUsd } : {}),
      ...(existing?.lastWorktreeBranch
        ? { lastWorktreeBranch: existing.lastWorktreeBranch }
        : {})
    }
  };
}

export function buildToggleEnabledPayload(task: ScheduledTaskItem): ScheduledUpsertPayload {
  return {
    id: task.id,
    name: task.name,
    schedule: task.schedule,
    prompt: task.prompt,
    cwd: task.cwd,
    isolatedWorktree: task.isolatedWorktree,
    enabled: !task.enabled,
    ...(task.enforceIsolatedWorktree !== undefined
      ? { enforceIsolatedWorktree: task.enforceIsolatedWorktree }
      : {}),
    ...(task.maxBudgetUsd !== undefined ? { maxBudgetUsd: task.maxBudgetUsd } : {}),
    ...(task.lastRunAt ? { lastRunAt: task.lastRunAt } : {}),
    ...(task.lastStatus ? { lastStatus: task.lastStatus } : {}),
    ...(task.lastError ? { lastError: task.lastError } : {}),
    ...(task.nextRunAt ? { nextRunAt: task.nextRunAt } : {}),
    ...(task.totalCostUsd !== undefined ? { totalCostUsd: task.totalCostUsd } : {}),
    ...(task.runCount !== undefined ? { runCount: task.runCount } : {}),
    ...(task.lastCostUsd !== undefined ? { lastCostUsd: task.lastCostUsd } : {}),
    ...(task.lastWorktreeBranch ? { lastWorktreeBranch: task.lastWorktreeBranch } : {})
  };
}

export function filterScheduledTasks(
  tasks: ScheduledTaskItem[],
  filter: ScheduledTaskFilter
): ScheduledTaskItem[] {
  return tasks.filter((task) => {
    if (filter === "enabled") return task.enabled;
    if (filter === "paused") return !task.enabled;
    return true;
  });
}

export function countEnabledScheduledTasks(tasks: ScheduledTaskItem[]): number {
  return tasks.filter((task) => task.enabled).length;
}

export function sourceBadgeStyle(source: ScheduledTaskItem["source"]): string {
  switch (source) {
    case "desktop":
      return "border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] text-[var(--accent-primary)]";
    case "goal":
      return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "routine":
      return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
  }
}

export function formatUsd(amount: number | undefined): string {
  const safe = typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : 0;
  return `$${safe.toFixed(4)}`;
}

export function runStatusBadgeStyle(status: ScheduledTaskRunRecord["status"]): string {
  switch (status) {
    case "ok":
      return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "budget_exceeded":
      return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "error":
    default:
      return "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  }
}

export function taskLastStatusBadgeStyle(
  status: NonNullable<ScheduledTaskItem["lastStatus"]>
): string {
  if (status === "ok") {
    return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
  if (status === "error") {
    return "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  }
  return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
}

export function resolvePatchLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]";
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]";
  }
  if (line.startsWith("@@") || line.startsWith("diff --git")) {
    return "text-[var(--accent-primary)] font-medium";
  }
  return "text-[var(--text-secondary)]";
}
