import React, { useEffect, useMemo, useState } from "react";
import {
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  DollarSign,
  FileCode2,
  FolderGit2,
  FolderOpen,
  GitFork,
  History,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X
} from "lucide-react";
import type {
  ScheduledRunHistoryResult,
  ScheduledTaskItem,
  ScheduledTaskRunRecord
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

const CRON_PRESETS = [
  { expr: "0 9 * * 1-5", labelZh: "工作日 09:00", labelEn: "Weekdays 09:00" },
  { expr: "*/30 * * * *", labelZh: "每 30 分钟", labelEn: "Every 30m" },
  { expr: "0 18 * * *", labelZh: "每日 18:00", labelEn: "Daily 18:00" },
  { expr: "0 2 * * 0", labelZh: "每周日 02:00", labelEn: "Sundays 02:00" }
] as const;

const PROMPT_TEMPLATES = [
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

function makeScheduleId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `sched-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `sched-${Date.now().toString(36)}`;
}

function sourceBadgeStyle(source: ScheduledTaskItem["source"]): string {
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

function formatUsd(amount: number | undefined): string {
  const safe = typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : 0;
  return `$${safe.toFixed(4)}`;
}

function runStatusBadgeStyle(status: ScheduledTaskRunRecord["status"]): string {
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

function PatchPreviewBlock({ patch }: { patch: string }) {
  const lines = useMemo(() => patch.split(/\r?\n/), [patch]);
  return (
    <pre className="max-h-64 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11px] leading-relaxed">
      {lines.map((line, idx) => {
        let cls = "text-[var(--text-secondary)]";
        if (line.startsWith("+") && !line.startsWith("+++")) {
          cls = "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          cls = "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]";
        } else if (line.startsWith("@@") || line.startsWith("diff --git")) {
          cls = "text-[var(--accent-primary)] font-medium";
        }
        return (
          <div key={idx} className={`whitespace-pre-wrap break-all px-1 ${cls}`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export const ScheduledTasksView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const scheduledTasks = useDesktopStore((s) => s.scheduledTasks);

  const refreshScheduled = useDesktopStore((s) => s.refreshScheduled);
  const upsertScheduledTask = useDesktopStore((s) => s.upsertScheduledTask);
  const deleteScheduledTask = useDesktopStore((s) => s.deleteScheduledTask);
  const runScheduledNow = useDesktopStore((s) => s.runScheduledNow);

  const isZh = locale === "zh";
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("0 9 * * 1-5");
  const [targetCwd, setTargetCwd] = useState(cwd);
  const [prompt, setPrompt] = useState("");
  const [isolatedWorktree, setIsolatedWorktree] = useState(true);
  const [enforceIsolatedWorktree, setEnforceIsolatedWorktree] = useState(false);
  const [maxBudgetUsdInput, setMaxBudgetUsdInput] = useState("");
  const [enabled, setEnabled] = useState(true);

  const [filter, setFilter] = useState<"all" | "enabled" | "paused">("all");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({});
  const [historyByTaskId, setHistoryByTaskId] = useState<
    Record<string, ScheduledRunHistoryResult | undefined>
  >({});
  const [historyLoadingIds, setHistoryLoadingIds] = useState<Record<string, boolean>>({});
  const [historyErrors, setHistoryErrors] = useState<Record<string, string | undefined>>({});
  const [expandedPatchRunIds, setExpandedPatchRunIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (cwd) {
      setTargetCwd((prev) => prev || cwd);
      void refreshScheduled(cwd);
    }
  }, [cwd, refreshScheduled]);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setSchedule("0 9 * * 1-5");
    setTargetCwd(cwd);
    setPrompt("");
    setIsolatedWorktree(true);
    setEnforceIsolatedWorktree(false);
    setMaxBudgetUsdInput("");
    setEnabled(true);
    setErrorMsg(null);
  };

  const openNewForm = () => {
    resetForm();
    setFormOpen(true);
  };

  const openEditForm = (task: ScheduledTaskItem) => {
    setEditingId(task.id);
    setName(task.name);
    setSchedule(task.schedule);
    setTargetCwd(task.cwd || cwd);
    setPrompt(task.prompt);
    setIsolatedWorktree(Boolean(task.isolatedWorktree || task.enforceIsolatedWorktree));
    setEnforceIsolatedWorktree(Boolean(task.enforceIsolatedWorktree));
    setMaxBudgetUsdInput(
      typeof task.maxBudgetUsd === "number" && Number.isFinite(task.maxBudgetUsd)
        ? String(task.maxBudgetUsd)
        : ""
    );
    setEnabled(task.enabled);
    setErrorMsg(null);
    setFormOpen(true);
  };

  const loadTaskHistory = async (task: ScheduledTaskItem) => {
    const taskCwd = task.cwd?.trim() || cwd;
    if (!taskCwd) return;
    setHistoryLoadingIds((prev) => ({ ...prev, [task.id]: true }));
    setHistoryErrors((prev) => ({ ...prev, [task.id]: undefined }));
    try {
      const result = await getDesktopClient().scheduledRunHistory({
        cwd: taskCwd,
        taskId: task.id,
        limit: 20
      });
      setHistoryByTaskId((prev) => ({ ...prev, [task.id]: result }));
    } catch (err) {
      setHistoryErrors((prev) => ({
        ...prev,
        [task.id]: err instanceof Error ? err.message : String(err)
      }));
    } finally {
      setHistoryLoadingIds((prev) => ({ ...prev, [task.id]: false }));
    }
  };

  const toggleHistoryPanel = (task: ScheduledTaskItem) => {
    const nextOpen = !expandedHistoryIds[task.id];
    setExpandedHistoryIds((prev) => ({ ...prev, [task.id]: nextOpen }));
    if (nextOpen) {
      void loadTaskHistory(task);
    }
  };

  const handlePickDirectory = async () => {
    try {
      const picked = await getDesktopClient().pickDirectory();
      if (picked) setTargetCwd(picked);
    } catch {
      // ignore cancelled dialog
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedSchedule = schedule.trim();
    const trimmedPrompt = prompt.trim();
    const trimmedCwd = (targetCwd || cwd).trim();

    if (!trimmedName || !trimmedSchedule || !trimmedPrompt || !trimmedCwd) {
      setErrorMsg(
        isZh
          ? "请完整填写任务名称、Cron/间隔、目标仓库路径与执行 Prompt。"
          : "Please fill in task name, cron/interval, target repository, and prompt."
      );
      return;
    }

    const trimmedBudget = maxBudgetUsdInput.trim();
    let parsedBudget: number | undefined;
    if (trimmedBudget !== "") {
      const numericBudget = Number(trimmedBudget);
      if (!Number.isFinite(numericBudget) || numericBudget < 0) {
        setErrorMsg(
          isZh
            ? "单次预算上限 (USD) 必须为非负有限数字。"
            : "Per-run budget limit (USD) must be a non-negative finite number."
        );
        return;
      }
      parsedBudget = Number(numericBudget.toFixed(6));
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const existing = editingId
        ? scheduledTasks.find((t) => t.id === editingId)
        : undefined;
      await upsertScheduledTask({
        id: editingId ?? makeScheduleId(),
        name: trimmedName,
        schedule: trimmedSchedule,
        prompt: trimmedPrompt,
        cwd: trimmedCwd,
        isolatedWorktree: Boolean(isolatedWorktree || enforceIsolatedWorktree),
        enforceIsolatedWorktree,
        enabled,
        ...(parsedBudget !== undefined ? { maxBudgetUsd: parsedBudget } : {}),
        ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
        ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
        ...(existing?.lastError ? { lastError: existing.lastError } : {}),
        ...(existing?.nextRunAt ? { nextRunAt: existing.nextRunAt } : {}),
        ...(existing?.totalCostUsd !== undefined ? { totalCostUsd: existing.totalCostUsd } : {}),
        ...(existing?.runCount !== undefined ? { runCount: existing.runCount } : {}),
        ...(existing?.lastCostUsd !== undefined ? { lastCostUsd: existing.lastCostUsd } : {}),
        ...(existing?.lastWorktreeBranch ? { lastWorktreeBranch: existing.lastWorktreeBranch } : {})
      });
      resetForm();
      setFormOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (task: ScheduledTaskItem) => {
    if (busyId) return;
    setBusyId(task.id);
    setErrorMsg(null);
    try {
      await upsertScheduledTask({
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
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (busyId) return;
    setBusyId(id);
    setErrorMsg(null);
    try {
      await deleteScheduledTask(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (task: ScheduledTaskItem) => {
    if (busyId) return;
    setBusyId(task.id);
    setErrorMsg(null);
    try {
      const target = task.cwd?.trim() || cwd;
      const res = await runScheduledNow(task.id, target);
      if (res && !res.ok && res.task.lastError) {
        setErrorMsg(res.task.lastError);
      }
      if (expandedHistoryIds[task.id] || historyByTaskId[task.id]) {
        void loadTaskHistory(res?.task ?? task);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRefresh = async () => {
    if (!cwd || refreshing) return;
    setRefreshing(true);
    try {
      await refreshScheduled(cwd);
    } finally {
      setRefreshing(false);
    }
  };

  const filteredTasks = useMemo(() => {
    return scheduledTasks.filter((t) => {
      if (filter === "enabled") return t.enabled;
      if (filter === "paused") return !t.enabled;
      return true;
    });
  }, [scheduledTasks, filter]);

  const enabledCount = useMemo(
    () => scheduledTasks.filter((t) => t.enabled).length,
    [scheduledTasks]
  );

  return (
    <div className="h-full w-full overflow-y-auto bg-[var(--bg-canvas)] px-6 py-7">
      <div className="mx-auto max-w-5xl space-y-6">
        {/* 顶栏 */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                <CalendarClock className="h-4.5 w-4.5" />
              </span>
              <h1 className="font-display-equaxis text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
                {isZh ? "定时任务" : "Scheduled"}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>{isZh ? "刷新" : "Refresh"}</span>
            </button>

            <button
              type="button"
              onClick={() => (formOpen && !editingId ? setFormOpen(false) : openNewForm())}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-4 w-4" />
              <span>{isZh ? "新建定时任务" : "New task"}</span>
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="flex items-center justify-between rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12.5px] text-[var(--status-danger)]">
            <span>{errorMsg}</span>
            <button
              type="button"
              aria-label={translate(locale, "a11y.dismissError")}
              onClick={() => setErrorMsg(null)}
              className="rounded p-1 hover:bg-[var(--status-danger)]/20"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 顶栏新建 / 编辑定时任务表单 */}
        {formOpen && (
          <form
            onSubmit={(e) => void handleSave(e)}
            className="rounded-2xl border border-[var(--accent-primary)]/40 bg-[var(--bg-surface)] p-5"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                {editingId
                  ? isZh
                    ? "编辑定时任务"
                    : "Edit Scheduled Task"
                  : isZh
                    ? "新建定时任务"
                    : "Create Scheduled Task"}
              </h2>
              <button
                type="button"
                aria-label={translate(locale, "a11y.closeForm")}
                onClick={() => {
                  resetForm();
                  setFormOpen(false);
                }}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* 名称 */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "任务名称" : "Task Name"}
                </label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={isZh ? "例如：工作日早间 Diff 审查" : "e.g. Morning Diff & Test Audit"}
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              {/* Cron / 间隔 */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "Cron 表达式 / 间隔" : "Cron Schedule / Interval"}
                </label>
                <input
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value)}
                  placeholder="0 9 * * 1-5"
                  className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                />
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {CRON_PRESETS.map((preset) => (
                    <button
                      key={preset.expr}
                      type="button"
                      onClick={() => setSchedule(preset.expr)}
                      className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                        schedule === preset.expr
                          ? "border-[var(--accent-primary)]/50 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {isZh ? preset.labelZh : preset.labelEn}
                    </button>
                  ))}
                </div>
              </div>

              {/* 目标仓库 */}
              <div className="md:col-span-2">
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  {isZh ? "目标仓库目录" : "Target Repository"}
                </label>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <FolderGit2 className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[var(--text-muted)]" />
                    <input
                      value={targetCwd}
                      onChange={(e) => setTargetCwd(e.target.value)}
                      placeholder={cwd || "/path/to/repo"}
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-9 font-mono text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePickDirectory()}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>{isZh ? "选择目录" : "Browse"}</span>
                  </button>
                </div>
                {recentWorkspaces.length > 1 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {recentWorkspaces.slice(0, 4).map((ws) => (
                      <button
                        key={ws}
                        type="button"
                        onClick={() => setTargetCwd(ws)}
                        className={`max-w-[260px] truncate rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${
                          targetCwd === ws
                            ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {ws}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Prompt */}
              <div className="md:col-span-2">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <label className="text-[12px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "执行指令 (Prompt)" : "Prompt"}
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {PROMPT_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.labelEn}
                        type="button"
                        onClick={() => setPrompt(isZh ? tpl.promptZh : tpl.promptEn)}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        + {isZh ? tpl.labelZh : tpl.labelEn}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  rows={3}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder={
                    isZh
                      ? "输入定期触发时发送给 Equaxis 的指令..."
                      : "Enter the prompt to execute when this schedule triggers..."
                  }
                  className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] p-3 text-[13px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              {/* 治理开关与单次预算上限 */}
              <div className="grid grid-cols-1 gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4 md:col-span-2 md:grid-cols-2">
                <div className="space-y-3">
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isolatedWorktree}
                      aria-label={translate(locale, "a11y.runIsolatedWorktree")}
                      onClick={() => {
                        setIsolatedWorktree((prev) => {
                          const next = !prev;
                          if (!next) setEnforceIsolatedWorktree(false);
                          return next;
                        });
                      }}
                      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                        isolatedWorktree
                          ? "bg-[var(--accent-primary)]"
                          : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                          isolatedWorktree
                            ? "translate-x-4 bg-[var(--accent-ink)]"
                            : "translate-x-0 bg-[var(--bg-surface)]"
                        }`}
                      />
                    </button>
                    <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                      <GitFork className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span>{isZh ? "隔离 Worktree 运行" : "Run in isolated worktree"}</span>
                    </div>
                  </div>

                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enforceIsolatedWorktree}
                      aria-label={translate(locale, "a11y.enforceIsolatedWorktree")}
                      onClick={() => {
                        setEnforceIsolatedWorktree((prev) => {
                          const next = !prev;
                          if (next) setIsolatedWorktree(true);
                          return next;
                        });
                      }}
                      className={`mt-0.5 relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                        enforceIsolatedWorktree
                          ? "bg-[var(--status-ok)]"
                          : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                          enforceIsolatedWorktree
                            ? "translate-x-4 bg-[var(--accent-ink)]"
                            : "translate-x-0 bg-[var(--bg-surface)]"
                        }`}
                      />
                    </button>
                    <div>
                      <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                        <ShieldCheck className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                        <span>
                          {isZh ? "强制独立 Worktree 隔离" : "Enforce isolated worktree"}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {isZh
                          ? "Fail-Closed：创建独立 Worktree 失败时拒绝回退至主工作区执行。"
                          : "Fail-closed: refuse execution in main workspace if worktree creation fails."}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col justify-between gap-3">
                  <div>
                    <label
                      htmlFor="scheduled-max-budget-usd"
                      className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)]"
                    >
                      <DollarSign className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span>{isZh ? "单次预算上限 (USD)" : "Per-Run Budget Limit (USD)"}</span>
                    </label>
                    <input
                      id="scheduled-max-budget-usd"
                      type="number"
                      min="0"
                      step="0.0001"
                      value={maxBudgetUsdInput}
                      onChange={(e) => setMaxBudgetUsdInput(e.target.value)}
                      placeholder={isZh ? "留空不限（例如 0.25）" : "Leave blank for unlimited (e.g. 0.25)"}
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>

                  <label className="inline-flex cursor-pointer items-center gap-2 self-start text-[12px] text-[var(--text-secondary)] md:self-end">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--accent-primary)]"
                    />
                    <span>{isZh ? "创建后立即启用" : "Enabled immediately"}</span>
                  </label>
                </div>
              </div>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  resetForm();
                  setFormOpen(false);
                }}
                className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {isZh ? "取消" : "Cancel"}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                <span>
                  {editingId
                    ? isZh
                      ? "保存修改"
                      : "Save changes"
                    : isZh
                      ? "保存定时任务"
                      : "Save schedule"}
                </span>
              </button>
            </div>
          </form>
        )}

        {/* 过滤栏 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-1.5">
            {(
              [
                { id: "all", labelZh: "全部", labelEn: "All", count: scheduledTasks.length },
                { id: "enabled", labelZh: "已启用", labelEn: "Enabled", count: enabledCount },
                {
                  id: "paused",
                  labelZh: "已暂停",
                  labelEn: "Paused",
                  count: scheduledTasks.length - enabledCount
                }
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[12px] font-medium transition-colors ${
                  filter === tab.id
                    ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{isZh ? tab.labelZh : tab.labelEn}</span>
                <span className="tabular-nums font-mono text-[10.5px] opacity-80">
                  {tab.count}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* 已有定时任务列表 */}
        {filteredTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-6 py-14 text-center">
            <Clock className="mb-3 h-9 w-9 text-[var(--text-muted)]" />
            <h3 className="text-[14.5px] font-medium text-[var(--text-primary)]">
              {scheduledTasks.length === 0
                ? isZh
                  ? "暂无定时任务"
                  : "No scheduled tasks"
                : isZh
                  ? "无匹配任务"
                  : "No matching tasks"}
            </h3>
            {scheduledTasks.length === 0 && !formOpen && (
              <button
                type="button"
                onClick={openNewForm}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                <Plus className="h-4 w-4" />
                <span>{isZh ? "新建定时任务" : "New task"}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {filteredTasks.map((task) => {
              const isBusy = busyId === task.id;
              const confirmingDelete = confirmDeleteId === task.id;
              const historyOpen = Boolean(expandedHistoryIds[task.id]);
              const historyLoading = Boolean(historyLoadingIds[task.id]);
              const historyError = historyErrors[task.id];
              const historyData = historyByTaskId[task.id];
              return (
                <div
                  key={task.id}
                  className={`rounded-2xl border bg-[var(--bg-surface)] p-4 transition-colors ${
                    task.enabled
                      ? "border-[var(--border-subtle)]"
                      : "border-[var(--border-subtle)] opacity-75"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                          {task.name}
                        </h3>
                        <span
                          className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] font-medium ${sourceBadgeStyle(
                            task.source
                          )}`}
                        >
                          {task.source}
                        </span>
                        <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[11px] text-[var(--accent-primary)]">
                          {task.schedule}
                        </span>
                        {task.enforceIsolatedWorktree ? (
                          <span className="inline-flex items-center gap-1 rounded-md border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--status-ok)]">
                            <ShieldCheck className="h-3 w-3" />
                            {isZh ? "强制隔离 Worktree" : "Enforced Worktree"}
                          </span>
                        ) : task.isolatedWorktree ? (
                          <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                            <GitFork className="h-3 w-3 text-[var(--accent-primary)]" />
                            {isZh ? "隔离 Worktree" : "Worktree"}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                            {isZh ? "主工作区" : "Main Workspace"}
                          </span>
                        )}
                        {typeof task.maxBudgetUsd === "number" && (
                          <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                            <DollarSign className="h-3 w-3 text-[var(--accent-primary)]" />
                            {isZh
                              ? `预算 ${formatUsd(task.maxBudgetUsd)}`
                              : `Cap ${formatUsd(task.maxBudgetUsd)}`}
                          </span>
                        )}
                        {task.lastStatus && (
                          <span
                            className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                              task.lastStatus === "ok"
                                ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                                : task.lastStatus === "error"
                                  ? "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                                  : "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                            }`}
                          >
                            {task.lastStatus === "ok"
                              ? isZh
                                ? "最近成功"
                                : "ok"
                              : task.lastStatus === "error"
                                ? isZh
                                  ? "执行失败"
                                  : "error"
                                : isZh
                                  ? "执行中"
                                  : "running"}
                          </span>
                        )}
                      </div>

                      <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                        {task.prompt}
                      </p>

                      {task.lastError && (
                        <div className="rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--status-danger)]">
                          {task.lastError}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 font-mono text-[11px] text-[var(--text-muted)]">
                        <span className="inline-flex items-center gap-1 truncate">
                          <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{task.cwd}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3.5 w-3.5 shrink-0" />
                          <span>
                            {isZh ? "上次执行：" : "Last run: "}
                            {task.lastRunAt
                              ? new Date(task.lastRunAt).toLocaleString()
                              : isZh
                                ? "尚未执行"
                                : "Never"}
                          </span>
                        </span>
                        {task.nextRunAt && (
                          <span className="inline-flex items-center gap-1">
                            <CalendarClock className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              {isZh ? "下次预计：" : "Next run: "}
                              {new Date(task.nextRunAt).toLocaleString()}
                            </span>
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1 tabular-nums text-[var(--text-secondary)]">
                          <History className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                          <span>
                            {isZh
                              ? `累计执行 ${task.runCount ?? 0} 次`
                              : `${task.runCount ?? 0} runs`}
                          </span>
                        </span>
                        <span className="inline-flex items-center gap-1 tabular-nums text-[var(--text-secondary)]">
                          <DollarSign className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                          <span>
                            {isZh
                              ? `累计花费 ${formatUsd(task.totalCostUsd)}`
                              : `Total ${formatUsd(task.totalCostUsd)}`}
                          </span>
                        </span>
                        {task.lastWorktreeBranch && (
                          <span className="inline-flex items-center gap-1 truncate">
                            <GitFork className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{task.lastWorktreeBranch}</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 右侧启停、立即执行、历史与 Patch、编辑、删除 */}
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(task)}
                        aria-label={task.enabled ? translate(locale, "a11y.pauseTask") : translate(locale, "a11y.enableTask")}
                        title={task.enabled ? (isZh ? "点击暂停" : "Pause") : isZh ? "点击启用" : "Enable"}
                        role="switch"
                        aria-checked={task.enabled}
                        className={`relative h-5 w-9 rounded-full transition-colors ${
                          task.enabled
                            ? "bg-[var(--accent-primary)]"
                            : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                            task.enabled
                              ? "translate-x-4 bg-[var(--accent-ink)]"
                              : "translate-x-0 bg-[var(--bg-surface)]"
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRunNow(task)}
                        title={isZh ? "立即执行" : "Run now"}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-primary)]" />
                        ) : (
                          <Play className="h-3 w-3 text-[var(--accent-primary)]" />
                        )}
                        <span>{isZh ? "立即执行" : "Run Now"}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => toggleHistoryPanel(task)}
                        aria-expanded={historyOpen}
                        className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11.5px] transition-colors ${
                          historyOpen
                            ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <History className="h-3 w-3" />
                        <span>{isZh ? "历史记录与 Patch" : "History & Patch"}</span>
                        {historyOpen ? (
                          <ChevronUp className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => openEditForm(task)}
                        aria-label={translate(locale, "a11y.editTask")}
                        title={isZh ? "编辑任务" : "Edit"}
                        className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>

                      {confirmingDelete ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDelete(task.id)}
                            className="rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 py-1 text-[11px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20"
                          >
                            {isZh ? "确认删除" : "Delete"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          >
                            {isZh ? "取消" : "Cancel"}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(task.id)}
                          aria-label={translate(locale, "a11y.deleteTask")}
                          title={isZh ? "删除定时任务" : "Delete"}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-muted)] transition-colors hover:border-[var(--status-danger)]/40 hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 可展开历史账单与 Patch 审计视图 */}
                  {historyOpen && (
                    <div className="mt-4 space-y-3 border-t border-[var(--border-subtle)] pt-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-primary)]">
                          <History className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                          <span>{isZh ? "历史执行账单与代码变更" : "Run Ledger & Patch Trace"}</span>
                          {historyData && (
                            <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                              {isZh
                                ? `（共 ${historyData.totalRuns} 次 · 累计 ${formatUsd(historyData.totalCostUsd)}）`
                                : `(${historyData.totalRuns} runs · ${formatUsd(historyData.totalCostUsd)})`}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={historyLoading}
                          onClick={() => void loadTaskHistory(task)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          <RefreshCw className={`h-3 w-3 ${historyLoading ? "animate-spin" : ""}`} />
                          <span>{isZh ? "刷新" : "Reload"}</span>
                        </button>
                      </div>

                      {historyError && (
                        <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 font-mono text-[11px] text-[var(--status-danger)]">
                          {historyError}
                        </div>
                      )}

                      {historyLoading && !historyData ? (
                        <div className="flex items-center gap-2 py-3 text-[12px] text-[var(--text-muted)]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-primary)]" />
                          <span>{isZh ? "正在加载执行历史..." : "Loading run history..."}</span>
                        </div>
                      ) : !historyData || historyData.runs.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-4 py-5 text-center text-[12px] text-[var(--text-muted)]">
                          {isZh ? "暂无执行历史记录" : "No run records yet"}
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {historyData.runs.map((run) => {
                            const patchOpen = Boolean(expandedPatchRunIds[run.runId]);
                            return (
                              <div
                                key={run.runId}
                                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 p-3 space-y-2"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span
                                      className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] font-medium ${runStatusBadgeStyle(
                                        run.status
                                      )}`}
                                    >
                                      {run.status === "ok"
                                        ? isZh
                                          ? "成功"
                                          : "ok"
                                        : run.status === "budget_exceeded"
                                          ? isZh
                                            ? "预算超限"
                                            : "budget_exceeded"
                                          : isZh
                                            ? "失败"
                                            : "error"}
                                    </span>
                                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                                      {new Date(run.startedAt).toLocaleString()}
                                    </span>
                                    <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                                      {run.durationMs}ms
                                    </span>
                                    <span className="font-mono text-[11px] tabular-nums text-[var(--text-primary)]">
                                      {formatUsd(run.costUsd)}
                                      {typeof run.budgetUsdLimit === "number"
                                        ? ` / ${formatUsd(run.budgetUsdLimit)}`
                                        : ""}
                                    </span>
                                    {(run.inputTokens !== undefined ||
                                      run.outputTokens !== undefined) && (
                                      <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                                        {run.inputTokens ?? 0}↑ / {run.outputTokens ?? 0}↓ tok
                                      </span>
                                    )}
                                  </div>

                                  <div className="flex flex-wrap items-center gap-2">
                                    {run.worktreeBranch && (
                                      <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                                        <GitFork className="h-3 w-3 text-[var(--accent-primary)]" />
                                        <span>{run.worktreeBranch}</span>
                                      </span>
                                    )}
                                    {typeof run.changedFilesCount === "number" && (
                                      <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                                        <FileCode2 className="h-3 w-3 text-[var(--accent-primary)]" />
                                        <span>
                                          {isZh
                                            ? `${run.changedFilesCount} 个变更`
                                            : `${run.changedFilesCount} changed`}
                                        </span>
                                      </span>
                                    )}
                                    {run.patchPreview && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setExpandedPatchRunIds((prev) => ({
                                            ...prev,
                                            [run.runId]: !prev[run.runId]
                                          }))
                                        }
                                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--accent-primary)] hover:border-[var(--border-strong)]"
                                      >
                                        {patchOpen
                                          ? isZh
                                            ? "收起 Patch"
                                            : "Hide Patch"
                                          : isZh
                                            ? "查看 Patch"
                                            : "View Patch"}
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {run.error && (
                                  <div className="rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--status-danger)]">
                                    {run.error}
                                  </div>
                                )}

                                {run.diffStat && (
                                  <pre className="overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-[11px] leading-snug text-[var(--text-secondary)]">
                                    {run.diffStat}
                                  </pre>
                                )}

                                {patchOpen && run.patchPreview && (
                                  <PatchPreviewBlock patch={run.patchPreview} />
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
export default ScheduledTasksView;
