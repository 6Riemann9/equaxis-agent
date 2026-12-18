import React, { useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  GitCompareArrows,
  Loader2,
  MessagesSquare,
  PowerOff,
  Skull
} from "lucide-react";
import type { ModelDescriptor, SwarmWorkerCard, SwarmWorkerState } from "@shared/protocol";
import { selectByLocale, useT, type Locale } from "../../lib/i18n";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { PixelBeeAvatar } from "./PixelBeeAvatar";

export interface SwarmRosterListProps {
  workers: SwarmWorkerCard[];
  availableModels: ModelDescriptor[];
  locale: Locale;
  selectedDiffWorker?: string | null;
  switchingWorker?: string | null;
  killingWorker?: string | null;
  dirtyKillWarningWorker?: string | null;
  onSwitchModel: (workerName: string, model: string) => void;
  onInspectDiff: (workerName: string) => void;
  onKillWorker: (workerName: string, force?: boolean) => void;
  onMentionWorker?: (workerName: string) => void;
  onOpenWorkerSession?: (worker: SwarmWorkerCard) => void;
  onOpenWorkerWindow?: (worker: SwarmWorkerCard) => void;
  hasWorkerSession?: (worker: SwarmWorkerCard) => boolean;
}

const WORKER_STATE_META: Record<
  SwarmWorkerState,
  { zh: string; en: string; dotCls: string; badgeCls: string }
> = {
  working: {
    zh: "执行中",
    en: "Working",
    dotCls: "animate-equaxis-pulse bg-[var(--accent-primary)]",
    badgeCls: "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
  },
  waiting: {
    zh: "等待唤醒",
    en: "Waiting",
    dotCls: "bg-[var(--status-ok)]",
    badgeCls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
  },
  stopped: {
    zh: "已休眠",
    en: "Stopped",
    dotCls: "bg-[var(--status-warn)]",
    badgeCls: "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
  },
  killed: {
    zh: "已终止",
    en: "Killed",
    dotCls: "bg-[var(--text-muted)]",
    badgeCls: "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]"
  }
};

/** Swarm Worker 实时名册：展示四态胶囊、模型热切下拉框、Worktree 变更角标、费用与 Diff/Kill 控制 */
export const SwarmRosterList: React.FC<SwarmRosterListProps> = ({
  workers,
  availableModels,
  locale,
  selectedDiffWorker = null,
  switchingWorker = null,
  killingWorker = null,
  dirtyKillWarningWorker = null,
  onSwitchModel,
  onInspectDiff,
  onKillWorker,
  onMentionWorker,
  onOpenWorkerSession,
  onOpenWorkerWindow,
  hasWorkerSession
}) => {
  const t = useT(locale);
  const [showKilledHistory, setShowKilledHistory] = useState(false);
  const visibleWorkers = workers.filter((w) => w.state !== "killed");
  const killedWorkers = workers.filter((w) => w.state === "killed");
  const activeCount = visibleWorkers.filter((w) => w.state === "working" || w.state === "waiting").length;

  const coordinatorBanner = (
    <div
      data-testid="swarm-coordinator-card"
      className="flex items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-2"
    >
      <PixelBeeAvatar name="coordinator" state="active" size={30} framed />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
            {t("swarmRoster.coordinator")}
          </span>
          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[9.5px] text-[var(--accent-primary)]">
            @coordinator
          </span>
        </div>
        <p className="truncate text-[11px] text-[var(--text-muted)]">
          {visibleWorkers.length === 0
            ? t("swarmRoster.emptySummary")
            : t("swarmRoster.summary", { total: visibleWorkers.length, active: activeCount })}
        </p>
      </div>
    </div>
  );

  const renderWorkerCard = (worker: SwarmWorkerCard) => {
        const meta = WORKER_STATE_META[worker.state] ?? WORKER_STATE_META.waiting;
        const isKilled = worker.state === "killed";
        const isBusySwitch = switchingWorker === worker.name;
        const isBusyKill = killingWorker === worker.name;
        const hasWorktree = Boolean(worker.worktreeBranch || worker.worktreePath);
        const hasDiffChanges =
          hasWorktree ||
          Boolean(worker.dirty) ||
          (worker.changedFilesCount ?? 0) > 0 ||
          (worker.addedLines ?? 0) > 0 ||
          (worker.removedLines ?? 0) > 0;
        const isInspecting = selectedDiffWorker === worker.name;
        const showDirtyWarn = dirtyKillWarningWorker === worker.name;

        const modelOptions = availableModels.map((m) => ({
          value: `${m.provider}/${m.id}`,
          label: m.name && m.name !== m.id ? `${m.provider}/${m.id} · ${m.name}` : `${m.provider}/${m.id}`
        }));
        if (worker.model && !modelOptions.some((opt) => opt.value === worker.model)) {
          modelOptions.unshift({ value: worker.model, label: worker.model });
        }

        return (
          <article
            key={worker.name}
            data-testid={`swarm-worker-card-${worker.name}`}
            className={`rounded-xl border px-3 py-2.5 transition-colors ${
              isInspecting
                ? "border-[var(--accent-primary)]/55 bg-[var(--bg-surface)]"
                : isKilled
                  ? "border-[var(--border-subtle)]/60 bg-[var(--bg-surface)]/40 opacity-75"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 hover:border-[var(--border-strong)]"
            }`}
          >
            {/* 头部：像素小蜜蜂头像 + Worker 名称 + 父子归属 + 四态胶囊 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <PixelBeeAvatar name={worker.name} state={worker.state} size={24} framed />
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onMentionWorker?.(worker.name)}
                    title={t("swarmRoster.mentionTitle", { name: worker.name })}
                    className={`truncate font-mono text-[12px] font-semibold hover:text-[var(--accent-primary)] ${
                      isKilled ? "text-[var(--text-muted)] line-through" : "text-[var(--text-primary)]"
                    }`}
                  >
                    @{worker.name}
                  </button>
                  {worker.parent && (
                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      ↳ {worker.parent}
                      {typeof worker.depth === "number" ? ` · d${worker.depth}` : ""}
                    </span>
                  )}
                  {worker.workspaceMode && (
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-secondary)]">
                      {worker.workspaceMode}
                    </span>
                  )}
                </div>
              </div>

              <span
                data-testid={`swarm-worker-state-${worker.name}`}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${meta.badgeCls}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${meta.dotCls}`} />
                <span>{selectByLocale(t.locale, meta.zh, meta.en)}</span>
              </span>
            </div>

            {/* 任务摘要与等待关系 */}
            {(worker.taskSummary || (worker.waitingOn && worker.waitingOn.length > 0)) && (
              <div className="mt-1.5 space-y-1 text-[11.5px]">
                {worker.taskSummary && (
                  <p className="line-clamp-2 leading-snug text-[var(--text-secondary)]">
                    {worker.taskSummary}
                  </p>
                )}
                {worker.waitingOn && worker.waitingOn.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--status-warn)]">
                    <span>{t("swarmRoster.waitingOn")}</span>
                    {worker.waitingOn.map((dep) => (
                      <span
                        key={dep}
                        className="rounded border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-1.5 py-0.2 font-mono"
                      >
                        {dep}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Worktree 分支 / 变更统计 / 累计费用 */}
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px]">
              {worker.worktreeBranch && (
                <span
                  data-testid={`swarm-worker-branch-${worker.name}`}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                >
                  <GitBranch className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate">{worker.worktreeBranch}</span>
                </span>
              )}
              {worker.dirty && (
                <span className="rounded-md bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                  {t("swarmRoster.dirtyBadge")}
                </span>
              )}
              {(typeof worker.changedFilesCount === "number" ||
                typeof worker.addedLines === "number" ||
                typeof worker.removedLines === "number") && (
                <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                  {typeof worker.changedFilesCount === "number"
                    ? `${worker.changedFilesCount}${t("swarmRoster.filesUnit")} `
                    : ""}
                  <span className="text-[var(--diff-add-text)]">+{worker.addedLines ?? 0}</span>{" "}
                  <span className="text-[var(--diff-del-text)]">-{worker.removedLines ?? 0}</span>
                </span>
              )}
              {typeof worker.totalCostUsd === "number" && (
                <span
                  data-testid={`swarm-worker-cost-${worker.name}`}
                  className="ml-auto rounded-md bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[var(--text-muted)]"
                >
                  ${worker.totalCostUsd.toFixed(4)}
                  {typeof worker.turns === "number" ? ` · ${worker.turns}t` : ""}
                </span>
              )}
            </div>

            {/* 模型热切换与操作按钮栏（双行排版避免窄面板下拉框与按钮重叠） */}
            <div className="mt-2.5 flex flex-col gap-2 border-t border-[var(--border-subtle)]/70 pt-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <EquaxisSelect
                  size="sm"
                  mono
                  dataTestId={`swarm-worker-model-${worker.name}`}
                  ariaLabel={t("swarmRoster.switchModelAria", { name: worker.name })}
                  disabled={isKilled || isBusySwitch || modelOptions.length === 0}
                  value={worker.model ?? ""}
                  placeholder={worker.model || t("swarmRoster.inheritModel")}
                  searchable={modelOptions.length > 6}
                  searchPlaceholder={t("swarmRoster.filterModels")}
                  options={
                    modelOptions.length === 0
                      ? [{ value: "", label: worker.model || t("swarmRoster.inheritedShort") }]
                      : [
                          ...(!worker.model
                            ? [{ value: "", label: t("swarmRoster.inheritModel") }]
                            : []),
                          ...modelOptions
                        ]
                  }
                  onChange={(next) => {
                    if (next) onSwitchModel(worker.name, next);
                  }}
                  className="w-full min-w-0 flex-1"
                />
                {isBusySwitch && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-primary)]" />}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {onOpenWorkerSession && (hasWorkerSession ? hasWorkerSession(worker) : Boolean(worker.sessionId)) && (
                  <button
                    type="button"
                    data-testid={`swarm-open-session-${worker.name}`}
                    onClick={() => onOpenWorkerSession(worker)}
                    title={t("swarmRoster.openChatTitle", { name: worker.name })}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
                  >
                    <MessagesSquare className="h-3 w-3" />
                    <span>{t("swarmRoster.chat")}</span>
                  </button>
                )}

                {onOpenWorkerWindow && (hasWorkerSession ? hasWorkerSession(worker) : Boolean(worker.sessionId)) && (
                  <button
                    type="button"
                    data-testid={`swarm-open-window-${worker.name}`}
                    onClick={() => onOpenWorkerWindow(worker)}
                    aria-label={t("diag.openInNewWindow")}
                    title={t("diag.openInNewWindow")}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                )}

                {hasDiffChanges && (
                  <button
                    type="button"
                    data-testid={`swarm-inspect-diff-${worker.name}`}
                    onClick={() => onInspectDiff(worker.name)}
                    className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                      isInspecting
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <GitCompareArrows className="h-3.5 w-3.5" />
                    <span>{t("swarmRoster.inspectDiff")}</span>
                  </button>
                )}

                {!isKilled && (
                  <button
                    type="button"
                    data-testid={`swarm-kill-worker-${worker.name}`}
                    disabled={isBusyKill}
                    onClick={() => onKillWorker(worker.name, false)}
                    title={t("swarmRoster.terminateTitle")}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 text-[11px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20 disabled:opacity-50"
                  >
                    {isBusyKill ? <Loader2 className="h-3 w-3 animate-spin" /> : <PowerOff className="h-3 w-3" />}
                    <span>{t("ccs.swarm.killBtn")}</span>
                  </button>
                )}
              </div>
            </div>

            {showDirtyWarn && !isKilled && (
              <div
                data-testid={`swarm-dirty-kill-guard-${worker.name}`}
                className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-warn)]"
              >
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{t("swarmRoster.dirtyBlockedKill")}</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onInspectDiff(worker.name)}
                    className="rounded border border-[var(--status-warn)]/45 px-1.5 py-0.5 text-[10.5px] font-medium hover:bg-[var(--status-warn)]/15"
                  >
                    {t("swarmRoster.inspect")}
                  </button>
                  <button
                    type="button"
                    onClick={() => onKillWorker(worker.name, true)}
                    className="inline-flex items-center gap-1 rounded bg-[var(--status-danger)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--status-danger-ink)] hover:opacity-90"
                  >
                    <Skull className="h-3 w-3" />
                    <span>{t("swarmRoster.forceKill")}</span>
                  </button>
                </div>
              </div>
            )}
          </article>
        );
  };

  return (
    <div data-testid="swarm-roster-list" className="min-w-0 space-y-2">
      {coordinatorBanner}
      {visibleWorkers.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/45 p-6 text-center text-[12px] text-[var(--text-muted)]">
          <PixelBeeAvatar name="scout-1" state="waiting" size={32} framed className="mb-2" />
          <span>{t("swarmRoster.noWorkers")}</span>
        </div>
      ) : (
        visibleWorkers.map(renderWorkerCard)
      )}
      {killedWorkers.length > 0 && (
        <div className="space-y-2 pt-1">
          <button
            type="button"
            data-testid="swarm-killed-history-toggle"
            aria-expanded={showKilledHistory}
            onClick={() => setShowKilledHistory((v) => !v)}
            className="inline-flex w-full items-center gap-1.5 rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/40 px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-secondary)]"
          >
            {showKilledHistory ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>
              {t(showKilledHistory ? "swarmRoster.hideKilledHistory" : "swarmRoster.showKilledHistory", {
                count: killedWorkers.length
              })}
            </span>
          </button>
          {showKilledHistory && killedWorkers.map(renderWorkerCard)}
        </div>
      )}
    </div>
  );
};
