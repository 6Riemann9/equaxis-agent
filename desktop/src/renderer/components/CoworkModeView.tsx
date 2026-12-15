import React, { useEffect, useMemo, useState } from "react";
import { redactSessionPreview } from "@shared/session-naming";
import {
  Activity,
  ArrowUpRight,
  Check,
  Clock,
  DollarSign,
  GitBranch,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Users,
  X
} from "lucide-react";
import type { ApprovalDecision, ApprovalItem, ScheduledTaskItem } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { isAskUserApprovalItem } from "../lib/approval-display";
import { translate, useT, type Locale } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { CompanionTeamCard } from "./cowork/CompanionTeamCard";

interface ResolvedLogItem {
  id: string;
  toolName: string;
  summary: string;
  decision: ApprovalDecision;
  resolvedAt: string;
}

function coworkRiskBadgeClass(risk: string | undefined): string {
  switch (String(risk ?? "high").toLowerCase()) {
    case "blocked":
    case "high":
      return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "low":
      return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    default:
      return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
  }
}

function formatRelativeTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return translate(locale, "vm.cowork.timeJustNow");
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return translate(locale, "vm.cowork.timeSecAgo", { n: diffSec });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return translate(locale, "vm.cowork.timeMinAgo", { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return translate(locale, "vm.cowork.timeHrAgo", { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  return translate(locale, "vm.cowork.timeDayAgo", { n: diffDay });
}

const GIT_WORKTREE_UNAVAILABLE_RE =
  /not a git repository|invalid reference:\s*HEAD|not a valid object name|has no commits yet|does not have any commits|unborn/i;

/**
 * 判断异常是否表示当前目录不支持 Git Worktree（非 Git 仓库或尚无任何提交）。
 */
export function isGitWorktreeUnavailableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return GIT_WORKTREE_UNAVAILABLE_RE.test(message);
}

/**
 * 根据当前工作区路径与 Git 状态，计算 Cowork 启动参数是否可用及是否启用 Worktree 隔离。
 */
export function resolveCoworkLaunchOptions(params: {
  cwd?: string | null;
  gitStatus?: { isRepo?: boolean } | null;
}): { canLaunch: boolean; useIsolatedWorktree: boolean } {
  const trimmedCwd = String(params.cwd ?? "").trim();
  if (!trimmedCwd) {
    return { canLaunch: false, useIsolatedWorktree: false };
  }
  if (params.gitStatus && params.gitStatus.isRepo === false) {
    return { canLaunch: true, useIsolatedWorktree: false };
  }
  return { canLaunch: true, useIsolatedWorktree: true };
}

/**
 * 发起 Cowork 任务会话：显式绑定 `mode: "code"` 与 `cwd`，并在非 Git 或无提交仓库自动降级为当前工作区直连会话。
 */
export async function launchCoworkTask<T>(params: {
  cwd: string;
  gitStatus?: { isRepo?: boolean } | null;
  createSession: (opts: {
    mode: "code";
    cwd: string;
    isolatedWorktree: boolean;
  }) => Promise<T | null>;
}): Promise<{ session: T | null; isolated: boolean; fallbackUsed: boolean }> {
  const trimmedCwd = String(params.cwd ?? "").trim();
  const { canLaunch, useIsolatedWorktree } = resolveCoworkLaunchOptions({
    cwd: trimmedCwd,
    gitStatus: params.gitStatus
  });
  if (!canLaunch) {
    return { session: null, isolated: false, fallbackUsed: false };
  }

  try {
    const session = await params.createSession({
      mode: "code",
      cwd: trimmedCwd,
      isolatedWorktree: useIsolatedWorktree
    });
    return { session, isolated: useIsolatedWorktree, fallbackUsed: false };
  } catch (err) {
    if (useIsolatedWorktree && isGitWorktreeUnavailableError(err)) {
      const session = await params.createSession({
        mode: "code",
        cwd: trimmedCwd,
        isolatedWorktree: false
      });
      return { session, isolated: false, fallbackUsed: true };
    }
    throw err;
  }
}

export const CoworkModeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const approvals = useDesktopStore((s) => s.approvals);
  const sessionApprovalRules = useDesktopStore((s) => s.sessionApprovalRules);
  const sessions = useDesktopStore((s) => s.sessions);
  const worktrees = useDesktopStore((s) => s.worktrees);
  const scheduledTasks = useDesktopStore((s) => s.scheduledTasks);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const companionOverview = useDesktopStore((s) => s.companionOverview);

  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const refreshScheduled = useDesktopStore((s) => s.refreshScheduled);
  const refreshWorkspace = useDesktopStore((s) => s.refreshWorkspace);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const refreshCompanion = useDesktopStore((s) => s.refreshCompanion);
  const submitCompanionTask = useDesktopStore((s) => s.submitCompanionTask);
  const startCompanionWorker = useDesktopStore((s) => s.startCompanionWorker);
  const stopCompanionWorker = useDesktopStore((s) => s.stopCompanionWorker);
  const resolveApproval = useDesktopStore((s) => s.resolveApproval);
  const revokeSessionApprovalRule = useDesktopStore((s) => s.revokeSessionApprovalRule);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const createSession = useDesktopStore((s) => s.createSession);
  const upsertScheduledTask = useDesktopStore((s) => s.upsertScheduledTask);
  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);

  const t = useT(locale);
  const [refreshing, setRefreshing] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [togglingTaskId, setTogglingTaskId] = useState<string | null>(null);
  const [resolvedLog, setResolvedLog] = useState<ResolvedLogItem[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [creatingCowork, setCreatingCowork] = useState(false);

  useEffect(() => {
    if (!cwd) return;
    void refreshGovernance(cwd);
    void refreshScheduled(cwd);
    void refreshCompanion(cwd);
    if (!useDesktopStore.getState().gitStatus) {
      void refreshGit(cwd);
    }
  }, [cwd, refreshGovernance, refreshScheduled, refreshCompanion, refreshGit]);

  const handleRefreshAll = async () => {
    if (!cwd || refreshing) return;
    setRefreshing(true);
    setActionError(null);
    try {
      await Promise.all([
        refreshGovernance(cwd),
        refreshScheduled(cwd),
        refreshWorkspace(cwd),
        refreshCompanion(cwd)
      ]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleResolve = async (item: ApprovalItem, decision: ApprovalDecision) => {
    if (resolvingId) return;
    setResolvingId(item.id);
    setActionError(null);
    try {
      await resolveApproval(item.id, decision);
      setResolvedLog((prev) => [
        {
          id: item.id,
          toolName: item.toolName,
          summary: item.summary,
          decision,
          resolvedAt: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
          })
        },
        ...prev.slice(0, 7)
      ]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingId(null);
    }
  };

  const handleAbortSession = async (sessionId: string) => {
    try {
      await getDesktopClient().agentAbort({ sessionId });
      await refreshWorkspace(cwd);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchIsolatedCowork = async () => {
    if (creatingCowork) return;
    const targetCwd = String(cwd ?? "").trim();
    if (!targetCwd) {
      setActionError(t("vm.cowork.noWorkspaceError"));
      return;
    }
    setCreatingCowork(true);
    setActionError(null);
    try {
      const launched = await launchCoworkTask({
        cwd: targetCwd,
        gitStatus,
        createSession
      });
      if (launched.fallbackUsed) {
        void refreshGit(targetCwd);
      }
      if (launched.session) {
        setSidebarView("sessions");
        setTopMode("code");
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingCowork(false);
    }
  };

  const handleToggleScheduled = async (task: ScheduledTaskItem) => {
    if (togglingTaskId) return;
    setTogglingTaskId(task.id);
    setActionError(null);
    try {
      await upsertScheduledTask({
        id: task.id,
        name: task.name,
        schedule: task.schedule,
        prompt: task.prompt,
        cwd: task.cwd,
        isolatedWorktree: task.isolatedWorktree,
        enabled: !task.enabled,
        lastRunAt: task.lastRunAt
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingTaskId(null);
    }
  };

  const sortedSessions = useMemo(() => {
    return [...sessions]
      .sort((a, b) => {
        if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
        return Date.parse(b.updatedAt || "0") - Date.parse(a.updatedAt || "0");
      })
      .slice(0, 8);
  }, [sessions]);

  const runningSessionsCount = useMemo(
    () => sessions.filter((s) => s.isRunning).length,
    [sessions]
  );
  const isolatedWorktreeCount = useMemo(
    () => worktrees.filter((w) => !w.isMain).length,
    [worktrees]
  );
  const enabledScheduledCount = useMemo(
    () => scheduledTasks.filter((t) => t.enabled).length,
    [scheduledTasks]
  );
  const doctorPassed = useMemo(() => {
    const checks = harnessSnapshot?.doctor?.checks ?? [];
    const passed = checks.filter((c) => c.ok).length;
    return { passed, total: checks.length };
  }, [harnessSnapshot]);
  const securityApprovals = useMemo(
    () => approvals.filter((item) => !isAskUserApprovalItem(item)),
    [approvals]
  );

  const isNonGitRepo = gitStatus?.isRepo === false;

  return (
    <div className="h-full w-full overflow-y-auto bg-[var(--bg-canvas)] px-6 py-7">
      <div className="mx-auto max-w-6xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                <Users className="h-4.5 w-4.5" />
              </span>
              <h1 className="font-display-equaxis text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
                Cowork
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
              {bootstrap?.sandboxed
                ? t("vm.cowork.sandboxed")
                : t("vm.cowork.hostGuarded")}
            </span>
            <button
              type="button"
              disabled={creatingCowork}
              title={isNonGitRepo ? t("vm.cowork.nonGitTaskHint") : undefined}
              onClick={() => void handleLaunchIsolatedCowork()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {creatingCowork ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              <span>{t(isNonGitRepo ? "vm.cowork.newCoworkTask" : "vm.cowork.newIsolatedTask")}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleRefreshAll()}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>{t("vm.cowork.refresh")}</span>
            </button>
          </div>
        </div>

        {actionError && (
          <div className="flex items-center justify-between rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12.5px] text-[var(--status-danger)]">
            <span>{actionError}</span>
            <button
              type="button"
              aria-label={t("a11y.dismissError")}
              onClick={() => setActionError(null)}
              className="rounded p-1 hover:bg-[var(--status-danger)]/20"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Top Status Cards */}
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-[12px] text-[var(--text-secondary)]">
              <span>{t("vm.cowork.approvalQueueTitle")}</span>
              <ShieldAlert
                className={`h-4 w-4 ${
                  securityApprovals.length > 0 ? "text-[var(--accent-primary)]" : "text-[var(--status-ok)]"
                }`}
              />
            </div>
            <div className="tabular-nums mt-2 text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
              {securityApprovals.length}
            </div>
            <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              {securityApprovals.length > 0
                ? t("vm.cowork.awaitingDecision")
                : t("vm.cowork.queueClear")}
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-[12px] text-[var(--text-secondary)]">
              <span>{t("vm.cowork.bgSessionsCardTitle")}</span>
              <Activity className="h-4 w-4 text-[var(--accent-primary)]" />
            </div>
            <div className="tabular-nums mt-2 flex items-baseline gap-2 text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
              <span>{runningSessionsCount}</span>
              <span className="text-[13px] font-normal text-[var(--text-muted)]">
                / {sessions.length} {t("vm.cowork.sessionsTotalSuffix")}
              </span>
            </div>
            <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              {isolatedWorktreeCount}{" "}
              {t("vm.cowork.isolatedWorktreesSuffix")}
            </div>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-[12px] text-[var(--text-secondary)]">
              <span>{t("vm.cowork.scheduledDaemonsTitle")}</span>
              <Clock className="h-4 w-4 text-[var(--accent-primary)]" />
            </div>
            <div className="tabular-nums mt-2 flex items-baseline gap-2 text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
              <span>{enabledScheduledCount}</span>
              <span className="text-[13px] font-normal text-[var(--text-muted)]">
                / {scheduledTasks.length} {t("vm.cowork.enabledSuffix")}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSidebarView("scheduled")}
              className="mt-1 inline-flex items-center gap-1 text-[11.5px] text-[var(--accent-primary)] hover:underline"
            >
              <span>{t("vm.cowork.manageSchedules")}</span>
              <ArrowUpRight className="h-3 w-3" />
            </button>
          </div>

          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between text-[12px] text-[var(--text-secondary)]">
              <span>{t("vm.cowork.costPolicyGuard")}</span>
              <DollarSign className="h-4 w-4 text-[var(--status-ok)]" />
            </div>
            <div className="tabular-nums mt-2 text-[26px] font-semibold tracking-tight text-[var(--text-primary)]">
              {typeof harnessSnapshot?.runtime?.costUsd === "number"
                ? `$${harnessSnapshot.runtime.costUsd.toFixed(3)}`
                : "$0.000"}
            </div>
            <div className="mt-1 flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
              <span>{harnessSnapshot?.reliabilityMode ?? "enforce"}</span>
              <span>·</span>
              <span>{harnessSnapshot?.runtime?.traceCount ?? 0} traces</span>
            </div>
          </div>
        </div>

        {/* Main Bento Grid */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left 7 cols: Approval Queue */}
          <section className="space-y-4 lg:col-span-7">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
              <div className="mb-4 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <ShieldAlert className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                  <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                    {t("vm.cowork.pendingApprovals")}
                  </h2>
                </div>
                <span className="tabular-nums rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  {securityApprovals.length} {t("vm.cowork.pendingSuffix")}
                </span>
              </div>

              {securityApprovals.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-4 py-10 text-center">
                  <ShieldCheck className="mb-2.5 h-8 w-8 text-[var(--status-ok)]/90" />
                  <p className="text-[13.5px] font-medium text-[var(--text-primary)]">
                    {t("vm.cowork.noPendingRequests")}
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {securityApprovals.map((item) => {
                    const busy = resolvingId === item.id;

  return (
                      <div
                        key={item.id}
                        className="rounded-xl border border-[var(--accent-primary)]/35 bg-[var(--bg-elevated)] p-4 transition-colors"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                              {item.toolName}
                            </span>
                            <span
                              className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase ${coworkRiskBadgeClass(item.risk)}`}
                            >
                              {item.risk}
                            </span>
                            {item.isEscalation && (
                              <span className="rounded-md border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-danger)]">
                                {t("vm.cowork.escalation")}
                              </span>
                            )}
                            {item.ruleId && (
                              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                {item.ruleId}
                              </span>
                            )}
                          </div>
                          <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
                            {formatRelativeTime(item.createdAt, locale)}
                          </span>
                        </div>

                        <div className="mt-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 font-mono text-[12px] leading-relaxed break-all text-[var(--text-primary)]">
                          {item.summary || item.id}
                        </div>
                        {item.reason && item.reason !== item.summary && (
                          <div className="mt-1.5 text-[11.5px] text-[var(--text-secondary)]">
                            {item.reason}
                          </div>
                        )}
                        {item.allowHint && (
                          <div className="mt-1.5 rounded-md bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
                            {t("vm.cowork.allowHintPrefix")}
                            {item.allowHint}
                          </div>
                        )}

                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                            ID: {item.id}
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleResolve(item, "deny")}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/18 disabled:opacity-50"
                            >
                              <X className="h-3.5 w-3.5" />
                              <span>{t("vm.cowork.deny")}</span>
                            </button>
                            {!item.isEscalation && String(item.risk).toLowerCase() !== "blocked" && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleResolve(item, "approve_session")}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18 disabled:opacity-50"
                              >
                                <ShieldCheck className="h-3.5 w-3.5" />
                                <span>{t("vm.cowork.allowSession")}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleResolve(item, "approve")}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
                            >
                              {busy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Check className="h-3.5 w-3.5" />
                              )}
                              <span>{t("vm.cowork.approve")}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 本会话已记住规则 */}
              {sessionApprovalRules.length > 0 && (
                <div className="mt-5 border-t border-[var(--border-subtle)] pt-4">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                      {t("vm.cowork.sessionRulesTitle")}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void revokeSessionApprovalRule({}).catch((err) =>
                          setActionError(err instanceof Error ? err.message : String(err))
                        )
                      }
                      className="text-[11px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                    >
                      {t("vm.cowork.clearAllRules")}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {sessionApprovalRules.map((rule) => (
                      <div
                        key={rule.id}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        <span>{rule.signature}</span>
                        <button
                          type="button"
                          onClick={() =>
                            void revokeSessionApprovalRule({ id: rule.id }).catch((err) =>
                              setActionError(err instanceof Error ? err.message : String(err))
                            )
                          }
                          className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                          aria-label={t("a11y.revoke")}
                          title={t("a11y.revoke")}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 本次控制台已处理记录 */}
              {resolvedLog.length > 0 && (
                <div className="mt-5 border-t border-[var(--border-subtle)] pt-4">
                  <div className="mb-2 text-[11.5px] font-medium text-[var(--text-secondary)]">
                    {t("vm.cowork.recentDecisions")}
                  </div>
                  <div className="space-y-1.5">
                    {resolvedLog.map((entry) => (
                      <div
                        key={`${entry.id}-${entry.resolvedAt}`}
                        className="flex items-center justify-between gap-3 rounded-lg bg-[var(--bg-canvas)]/70 px-3 py-1.5 text-[11.5px]"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                              entry.decision === "approve"
                                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                                : entry.decision === "approve_session"
                                  ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                                  : "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                            }`}
                          >
                            {entry.decision === "approve"
                              ? t("vm.cowork.decisionApproved")
                              : entry.decision === "approve_session"
                                ? t("vm.cowork.decisionSessionAllow")
                                : t("vm.cowork.decisionDenied")}
                          </span>
                          <span className="shrink-0 font-mono text-[var(--text-primary)]">
                            {entry.toolName}
                          </span>
                          <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                            {entry.summary}
                          </span>
                        </div>
                        <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                          {entry.resolvedAt}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Harness & Cost Guard Card */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
              <div className="mb-3.5 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Layers className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                  <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                    {t("vm.cowork.runtimeHarness")}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => setSidebarView("observability")}
                  className="inline-flex items-center gap-1 text-[12px] text-[var(--accent-primary)] hover:underline"
                >
                  <span>{t("vm.cowork.details")}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Profile</div>
                  <div className="mt-1 font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                    {harnessSnapshot?.profile ?? "full"}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Policy Fingerprint</div>
                  <div className="mt-1 truncate font-mono text-[12.5px] font-semibold text-[var(--accent-primary)]">
                    {harnessSnapshot?.policyRuleVersion ?? "v1"}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {t("vm.cowork.doctorHealth")}
                  </div>
                  <div
                    data-testid="cowork-doctor-status"
                    className={`tabular-nums mt-1 font-mono text-[13px] font-semibold ${
                      doctorPassed.total > 0 && doctorPassed.passed >= doctorPassed.total
                        ? "text-[var(--status-ok)]"
                        : doctorPassed.total === 0
                          ? "text-[var(--text-muted)]"
                          : doctorPassed.passed === 0
                            ? "text-[var(--status-danger)]"
                            : "text-[var(--status-warn)]"
                    }`}
                  >
                    {doctorPassed.total === 0
                      ? "0/0 N/A"
                      : `${doctorPassed.passed}/${doctorPassed.total} ${
                          doctorPassed.passed >= doctorPassed.total ? "PASS" : "FAIL"
                        }`}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {t("vm.cowork.evalPassRate")}
                  </div>
                  <div className="tabular-nums mt-1 font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                    {typeof harnessSnapshot?.eval?.successRate === "number"
                      ? `${Math.round(harnessSnapshot.eval.successRate * 100)}%`
                      : "N/A"}
                  </div>
                </div>
              </div>
            </div>

            {/* Companion Store 真实队友、任务队列与通知流 */}
            <CompanionTeamCard
              cwd={cwd}
              locale={locale}
              companionOverview={companionOverview}
              formatRelativeTime={formatRelativeTime}
              onRefreshCompanion={refreshCompanion}
              onSubmitTask={submitCompanionTask}
              onStartWorker={startCompanionWorker}
              onStopWorker={stopCompanionWorker}
              onError={setActionError}
            />
          </section>

          {/* Right 5 cols: Background Sessions + Scheduled Daemons */}
          <section className="space-y-4 lg:col-span-5">
            {/* Active & Background Sessions */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
              <div className="mb-3.5 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Activity className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                  <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                    {t("vm.cowork.bgSessionsListTitle")}
                  </h2>
                </div>
                <span className="tabular-nums text-[11.5px] text-[var(--text-muted)]">
                  {runningSessionsCount} {t("vm.cowork.activeSuffix")}
                </span>
              </div>

              {sortedSessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-[12px] text-[var(--text-muted)]">
                  {t("vm.cowork.noSessions")}
                </div>
              ) : (
                <div className="space-y-2">
                  {sortedSessions.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              s.isRunning
                                ? "animate-pulse bg-[var(--accent-primary)]"
                                : "bg-[var(--text-muted)]/50"
                            }`}
                          />
                          <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {redactSessionPreview(s.name || s.firstMessage) || t("vm.cowork.untitledSession")}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center gap-2 pl-4 text-[11px] text-[var(--text-muted)]">
                          <span className="truncate font-mono">
                            {s.branch || t("vm.cowork.defaultBranch")}
                          </span>
                          <span>·</span>
                          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]">
                            {s.permissionMode}
                          </span>
                          <span>·</span>
                          <span>{formatRelativeTime(s.updatedAt, locale)}</span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {s.isRunning && (
                          <button
                            type="button"
                            onClick={() => void handleAbortSession(s.id)}
                            aria-label={t("a11y.abort")}
                            title={t("a11y.abort")}
                            className="rounded-lg border border-[var(--status-danger)]/30 p-1.5 text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)]"
                          >
                            <Square className="h-3 w-3 fill-current" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setSidebarView("sessions");
                            setTopMode("code");
                            void selectSession(s).catch((err) =>
                              setActionError(err instanceof Error ? err.message : String(err))
                            );
                          }}
                          title={t("vm.cowork.inspectInCodeTitle")}
                          className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        >
                          {t("vm.cowork.open")}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Active Worktrees */}
              {worktrees.length > 0 && (
                <div className="mt-4 border-t border-[var(--border-subtle)] pt-3.5">
                  <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
                    <GitBranch className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span>{t("vm.cowork.gitWorktrees")}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {worktrees.slice(0, 6).map((wt) => (
                      <span
                        key={wt.path}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]"
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            wt.dirty ? "bg-[var(--accent-primary)]" : "bg-[var(--status-ok)]"
                          }`}
                        />
                        <span className="max-w-[140px] truncate">{wt.branch}</span>
                        {wt.isMain && (
                          <span className="text-[9.5px] text-[var(--text-muted)]">main</span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Scheduled Routines Overview */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
              <div className="mb-3.5 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Clock className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                  <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                    {t("vm.cowork.scheduledTasksTitle")}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => setSidebarView("scheduled")}
                  className="inline-flex items-center gap-1 text-[12px] text-[var(--accent-primary)] hover:underline"
                >
                  <span>{t("vm.cowork.manageAll")}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              </div>

              {scheduledTasks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-6 text-center">
                  <p className="text-[12px] text-[var(--text-muted)]">
                    {t("vm.cowork.noScheduledTasks")}
                  </p>
                  <button
                    type="button"
                    onClick={() => setSidebarView("scheduled")}
                    className="mt-2 inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] px-3 py-1 text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <Play className="h-3 w-3 text-[var(--accent-primary)]" />
                    <span>{t("vm.cowork.createFirstSchedule")}</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  {scheduledTasks.slice(0, 5).map((task) => (
                    <div
                      key={task.id}
                      className="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {task.name}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {task.source}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
                          <span className="text-[var(--accent-primary)]">{task.schedule}</span>
                          {task.isolatedWorktree && (
                            <>
                              <span>·</span>
                              <span>worktree</span>
                            </>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={togglingTaskId === task.id}
                        onClick={() => void handleToggleScheduled(task)}
                        aria-label={task.enabled ? t("a11y.pauseTask") : t("a11y.enableTask")}
                        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                          task.enabled ? "bg-[var(--accent-primary)]" : "bg-[var(--bg-elevated)] border border-[var(--border-strong)]"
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
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
export default CoworkModeView;
