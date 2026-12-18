import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Loader2,
  Play,
  Square,
  Users
} from "lucide-react";
import type { CompanionOverviewData, CompanionTaskSummary } from "@shared/protocol";
import { useT, type Locale } from "../../lib/i18n";
import { EquaxisSelect } from "../ui/EquaxisSelect";

const COMPANION_POLL_INTERVAL_MS = 2500;
const RESULT_PREVIEW_LEN = 140;

export interface CompanionTeamCardProps {
  cwd: string;
  locale: Locale;
  companionOverview: CompanionOverviewData | null;
  formatRelativeTime: (iso: string | undefined, locale: Locale) => string;
  onRefreshCompanion: (cwd: string) => Promise<void>;
  onSubmitTask: (params: {
    teammate: string;
    instruction: string;
    priority?: number;
  }) => Promise<unknown>;
  onStartWorker: () => Promise<void>;
  onStopWorker: () => Promise<void>;
  onError: (message: string) => void;
}

/** 判定当前 Companion 队列是否处于活跃状态（Worker 运行中或尚有排队/执行中任务），以启停轻量轮询。 */
export function shouldPollCompanion(overview: CompanionOverviewData | null): boolean {
  if (!overview?.available) return false;
  if (overview.worker?.running) return true;
  return overview.tasks.some(
    (task) => task.status === "pending" || task.status === "running" || task.status === "cancelling"
  );
}

/** 统计当前处于 `pending` 排队状态的任务数量。 */
export function countPendingCompanionTasks(overview: CompanionOverviewData | null): number {
  if (!overview?.tasks) return 0;
  return overview.tasks.filter((task) => task.status === "pending").length;
}

function taskStatusBadgeClass(status: CompanionTaskSummary["status"]): string {
  switch (status) {
    case "done":
      return "bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "failed":
    case "cancelled":
      return "bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "running":
    case "cancelling":
      return "bg-[var(--accent-soft)] text-[var(--accent-primary)]";
    default:
      return "bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
  }
}

/**
 * Cowork「队友与队列」面板：聚合展示 Companion 队友档案、Worker 运行控台、任务队列及广播通知。
 */
export const CompanionTeamCard: React.FC<CompanionTeamCardProps> = ({
  cwd,
  locale,
  companionOverview,
  formatRelativeTime,
  onRefreshCompanion,
  onSubmitTask,
  onStartWorker,
  onStopWorker,
  onError
}) => {
  const t = useT(locale);
  const [selectedTeammate, setSelectedTeammate] = useState<string>("");
  const [companionInstruction, setCompanionInstruction] = useState<string>("");
  const [submittingTask, setSubmittingTask] = useState(false);
  const [workerBusy, setWorkerBusy] = useState(false);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const names = companionOverview?.teammates.map((tm) => tm.name) ?? [];
    if (names.length === 0) {
      if (selectedTeammate) setSelectedTeammate("");
      return;
    }
    if (!selectedTeammate || !names.includes(selectedTeammate)) {
      setSelectedTeammate(names[0]);
    }
  }, [companionOverview, selectedTeammate]);

  const pollingActive = shouldPollCompanion(companionOverview);
  useEffect(() => {
    if (!cwd || !pollingActive) return;
    const timer = setInterval(() => {
      void onRefreshCompanion(cwd);
    }, COMPANION_POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [cwd, pollingActive, onRefreshCompanion]);

  const worker = companionOverview?.worker;
  const pendingCount = useMemo(
    () => countPendingCompanionTasks(companionOverview),
    [companionOverview]
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const teammate = selectedTeammate.trim();
    const instruction = companionInstruction.trim();
    if (!teammate || !instruction || submittingTask) return;
    setSubmittingTask(true);
    try {
      await onSubmitTask({ teammate, instruction });
      setCompanionInstruction("");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingTask(false);
    }
  };

  const handleStartWorker = async () => {
    if (workerBusy) return;
    setWorkerBusy(true);
    try {
      await onStartWorker();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkerBusy(false);
    }
  };

  const handleStopWorker = async () => {
    if (workerBusy) return;
    setWorkerBusy(true);
    try {
      await onStopWorker();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorkerBusy(false);
    }
  };

  const toggleResultExpanded = (taskId: string) => {
    setExpandedTaskIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Users className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
          <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
            {t("vm.cowork.teammatesQueue")}
          </h2>

          {companionOverview?.available && (
            <span
              title={worker?.running && !worker.managed ? t("vm.cowork.workerExternalHint") : undefined}
              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10.5px] ${
                worker?.running
                  ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  worker?.running ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                }`}
              />
              <span>
                {worker?.running
                  ? worker.managed
                    ? t("vm.cowork.workerRunning")
                    : t("vm.cowork.workerRunningExternal")
                  : t("vm.cowork.workerStopped")}
              </span>
              {worker?.running && worker.pid ? <span>· PID {worker.pid}</span> : null}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {companionOverview?.available && (
            <>
              {!worker?.running ? (
                <button
                  type="button"
                  disabled={workerBusy}
                  onClick={() => void handleStartWorker()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)] hover:text-[var(--accent-ink)] disabled:opacity-50"
                >
                  {workerBusy ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Play className="h-3 w-3" />
                  )}
                  <span>{t("vm.cowork.workerStart")}</span>
                </button>
              ) : worker.managed ? (
                <button
                  type="button"
                  disabled={workerBusy}
                  onClick={() => void handleStopWorker()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 text-[11.5px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)] hover:text-[var(--status-danger-ink)] disabled:opacity-50"
                >
                  {workerBusy ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Square className="h-3 w-3 fill-current" />
                  )}
                  <span>{t("vm.cowork.workerStop")}</span>
                </button>
              ) : null}
            </>
          )}

          <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
            {companionOverview?.available
              ? `${companionOverview.teammates.length} teammates · $${(
                  companionOverview.budget?.teamSpendUsd ?? 0
                ).toFixed(3)}`
              : t("vm.cowork.inactive")}
          </span>
        </div>
      </div>

      {worker?.lastError && (
        <div className="mb-3 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="break-words font-medium">{worker.lastError}</div>
              {worker.logTail && (
                <pre className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[10.5px] opacity-90">
                  {worker.logTail}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {!companionOverview?.available || companionOverview.teammates.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-4 py-6 text-center text-[12px] text-[var(--text-muted)]">
          {t("vm.cowork.noTeammates")}
        </div>
      ) : (
        <div className="space-y-4">
          {/* 队友档案 */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {companionOverview.teammates.map((tm) => (
              <div
                key={tm.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                    @{tm.name}
                  </span>
                  <span className="tabular-nums font-mono text-[10.5px] text-[var(--text-muted)]">
                    ✓{tm.stats.completed} ✕{tm.stats.failed} · ${tm.stats.totalCostUsd.toFixed(3)}
                  </span>
                </div>
                {tm.persona && (
                  <p className="mt-1 line-clamp-2 text-[11.5px] text-[var(--text-secondary)]">
                    {tm.persona}
                  </p>
                )}
              </div>
            ))}
          </div>

          {/* 直接向队友提交 FIFO 任务 */}
          <form
            onSubmit={(e) => void handleSubmit(e)}
            className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--bg-canvas)]/70 p-2.5 ring-1 ring-[var(--border-subtle)]/70"
          >
            <EquaxisSelect
              mono
              value={selectedTeammate}
              onChange={setSelectedTeammate}
              ariaLabel={t("vm.cowork.selectTeammateAria")}
              className="min-w-[144px]"
              options={companionOverview.teammates.map((tm) => ({
                value: tm.name,
                label: `@${tm.name}`
              }))}
            />
            <input
              value={companionInstruction}
              onChange={(e) => setCompanionInstruction(e.target.value)}
              placeholder={t("vm.cowork.instructionPlaceholder")}
              className="h-8 min-w-[200px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="submit"
              disabled={submittingTask || !companionInstruction.trim()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {submittingTask ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>{t("vm.cowork.dispatch")}</span>
            </button>
          </form>

          {pendingCount > 0 && !worker?.running && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-3 py-2 text-[11.5px] text-[var(--status-warn)]">
              <span>{t("vm.cowork.workerPendingBanner", { count: pendingCount })}</span>
              <button
                type="button"
                disabled={workerBusy}
                onClick={() => void handleStartWorker()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {workerBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                <span>{t("vm.cowork.workerStart")}</span>
              </button>
            </div>
          )}

          {/* 任务队列与 Feed */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t("vm.cowork.taskQueue")} ({companionOverview.tasks.length})
              </div>
              {companionOverview.tasks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-3 text-[11.5px] text-[var(--text-muted)]">
                  {t("vm.cowork.noQueuedTasks")}
                </div>
              ) : (
                <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                  {companionOverview.tasks.slice(0, 12).map((task) => {
                    const isExpanded = Boolean(expandedTaskIds[task.id]);
                    const rawResult = typeof task.result === "string" ? task.result.trim() : "";
                    const needsToggle = rawResult.length > RESULT_PREVIEW_LEN;
                    const previewText =
                      !needsToggle || isExpanded
                        ? rawResult
                        : `${rawResult.slice(0, RESULT_PREVIEW_LEN)}…`;
                    return (
                      <div
                        key={task.id}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-2 text-[11.5px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] text-[var(--accent-primary)]">
                            @{task.teammateName ?? task.teammateId}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] ${taskStatusBadgeClass(task.status)}`}
                          >
                            {(task.status === "running" || task.status === "cancelling") && (
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            )}
                            <span>{task.status}</span>
                          </span>
                        </div>
                        <div className="mt-1 line-clamp-2 text-[var(--text-primary)]">
                          {task.instruction}
                        </div>
                        {rawResult && (
                          <div className="mt-1.5 border-t border-[var(--border-subtle)]/60 pt-1.5">
                            <pre className="whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                              {previewText}
                            </pre>
                            {needsToggle && (
                              <button
                                type="button"
                                onClick={() => toggleResultExpanded(task.id)}
                                className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-primary)] hover:underline"
                              >
                                {isExpanded ? (
                                  <>
                                    <ChevronUp className="h-3 w-3" />
                                    <span>{t("vm.cowork.workerResultCollapse")}</span>
                                  </>
                                ) : (
                                  <>
                                    <ChevronDown className="h-3 w-3" />
                                    <span>{t("vm.cowork.workerResultExpand")}</span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        )}
                        {task.error && (
                          <div className="mt-1 break-words font-mono text-[10.5px] text-[var(--status-danger)]">
                            {task.error}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t("vm.cowork.notificationFeed")} ({companionOverview.feed.length})
              </div>
              {companionOverview.feed.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-3 text-[11.5px] text-[var(--text-muted)]">
                  {t("vm.cowork.noFeedEvents")}
                </div>
              ) : (
                <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                  {companionOverview.feed.slice(0, 12).map((entry, idx) => (
                    <div
                      key={`${entry.at ?? entry.timestamp ?? idx}-${idx}`}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-2 text-[11.5px]"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                        <span>{entry.teammate ?? entry.from ?? entry.kind ?? "companion"}</span>
                        <span>{formatRelativeTime(entry.at ?? entry.timestamp, locale)}</span>
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[var(--text-secondary)]">
                        {String(entry.message ?? entry.text ?? JSON.stringify(entry))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
export default CompanionTeamCard;
