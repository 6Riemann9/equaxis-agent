import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, DollarSign, Loader2, RefreshCw, Users } from "lucide-react";
import type {
  SwarmOverviewSnapshot,
  SwarmWorktreeDiffResult,
  SwarmWorktreeMergeResult
} from "@shared/protocol";
import type { Locale } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { SwarmBoardFeed } from "./swarm/SwarmBoardFeed";
import { SwarmEmptyState, SwarmPlanSection } from "./swarm/SwarmPlanSection";
import { SwarmRosterList } from "./swarm/SwarmRosterList";
import { SwarmWorktreeDrawer } from "./swarm/SwarmWorktreeDrawer";

export interface SwarmOverviewPaneProps {
  /** 可选外部覆盖快照与语言，便于无远程环境或 SSR 独立测试 */
  overview?: SwarmOverviewSnapshot | null;
  diff?: SwarmWorktreeDiffResult | null;
  locale?: Locale;
}

/** Equaxis Swarm 四联交互看板（目标/Plan + Worker 名册 + 共享消息板 + Worktree Diff/合并） */
export const SwarmOverviewPane: React.FC<SwarmOverviewPaneProps> = ({
  overview: overviewProp,
  diff: diffProp,
  locale: localeProp
}) => {
  const storeLocale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const models = useDesktopStore((s) => s.models);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);
  const selectedWorkerDiff = useDesktopStore((s) => s.selectedWorkerDiff);
  const swarmLoading = useDesktopStore((s) => s.swarmLoading);
  const swarmError = useDesktopStore((s) => s.swarmError);

  const setActiveSwarmId = useDesktopStore((s) => s.setActiveSwarmId);
  const clearSelectedWorkerDiff = useDesktopStore((s) => s.clearSelectedWorkerDiff);
  const loadSwarmsList = useDesktopStore((s) => s.loadSwarmsList);
  const loadSwarmOverview = useDesktopStore((s) => s.loadSwarmOverview);
  const postSwarmMessage = useDesktopStore((s) => s.postSwarmMessage);
  const switchSwarmWorkerModel = useDesktopStore((s) => s.switchSwarmWorkerModel);
  const killSwarmWorker = useDesktopStore((s) => s.killSwarmWorker);
  const loadSwarmWorktreeDiff = useDesktopStore((s) => s.loadSwarmWorktreeDiff);
  const mergeSwarmWorktree = useDesktopStore((s) => s.mergeSwarmWorktree);

  const locale = localeProp ?? storeLocale;
  const isZh = locale === "zh";

  const [boardDraft, setBoardDraft] = useState("");
  const [sendingBoard, setSendingBoard] = useState(false);
  const [switchingWorker, setSwitchingWorker] = useState<string | null>(null);
  const [killingWorker, setKillingWorker] = useState<string | null>(null);
  const [dirtyKillWarnWorker, setDirtyKillWarnWorker] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeResult, setMergeResult] = useState<SwarmWorktreeMergeResult | null>(null);

  const swarmList = useMemo(
    () =>
      Object.values(swarmsById).sort((a, b) =>
        (b.updatedAt || "").localeCompare(a.updatedAt || "")
      ),
    [swarmsById]
  );

  const activeSwarm =
    overviewProp !== undefined
      ? overviewProp
      : (activeSwarmId ? swarmsById[activeSwarmId] : null) ?? swarmList[0] ?? null;

  const activeDiff = diffProp !== undefined ? diffProp : selectedWorkerDiff;

  useEffect(() => {
    if (overviewProp !== undefined) return;
    if (swarmList.length === 0) {
      void loadSwarmsList(cwd || undefined);
    }
  }, [cwd, loadSwarmsList, overviewProp, swarmList.length]);

  const handleRefresh = async () => {
    if (activeSwarm?.swarmId) {
      await loadSwarmOverview(activeSwarm.swarmId, cwd || undefined);
    } else {
      await loadSwarmsList(cwd || undefined);
    }
  };

  const handleSwitchModel = async (workerName: string, model: string) => {
    if (!activeSwarm) return;
    setSwitchingWorker(workerName);
    try {
      await switchSwarmWorkerModel({
        swarmId: activeSwarm.swarmId,
        workerName,
        model,
        cwd: cwd || undefined
      });
    } finally {
      setSwitchingWorker(null);
    }
  };

  const handleKillWorker = async (workerName: string, force = false) => {
    if (!activeSwarm) return;
    setKillingWorker(workerName);
    try {
      const res = await killSwarmWorker({
        swarmId: activeSwarm.swarmId,
        workerName,
        force,
        cwd: cwd || undefined
      });
      if (res.blockedByDirty) {
        setDirtyKillWarnWorker(workerName);
      } else if (res.ok) {
        setDirtyKillWarnWorker((prev) => (prev === workerName ? null : prev));
      }
    } finally {
      setKillingWorker(null);
    }
  };

  const handleInspectDiff = async (workerName: string) => {
    if (!activeSwarm) return;
    setMergeResult(null);
    setDiffLoading(true);
    try {
      await loadSwarmWorktreeDiff({
        swarmId: activeSwarm.swarmId,
        workerName,
        cwd: cwd || undefined
      });
    } finally {
      setDiffLoading(false);
    }
  };

  const handleMergeWorktree = async (workerName: string, dryRun = false) => {
    if (!activeSwarm) return;
    setMerging(true);
    try {
      const res = await mergeSwarmWorktree({
        swarmId: activeSwarm.swarmId,
        workerName,
        dryRun,
        cwd: cwd || undefined
      });
      setMergeResult(res);
      if (res?.merged) {
        setDirtyKillWarnWorker((prev) => (prev === workerName ? null : prev));
      }
    } finally {
      setMerging(false);
    }
  };

  const handleSendMessage = async (text: string) => {
    if (!activeSwarm) return;
    setSendingBoard(true);
    try {
      const posted = await postSwarmMessage({
        swarmId: activeSwarm.swarmId,
        text,
        agent: "human",
        cwd: cwd || undefined
      });
      if (posted) setBoardDraft("");
    } finally {
      setSendingBoard(false);
    }
  };

  const handleMentionWorker = (workerName: string) => {
    const prefix = `@${workerName} `;
    setBoardDraft((prev) => (prev.startsWith(prefix) ? prev : prev.trim() ? `${prefix}${prev}` : prefix));
  };

  if (!activeSwarm) {
    return <SwarmEmptyState locale={locale} loading={swarmLoading} onRefresh={() => void handleRefresh()} />;
  }

  const workingCount = activeSwarm.workers.filter((w) => w.state === "working").length;
  const totalCount = activeSwarm.workers.length;
  const computedCost =
    activeSwarm.totalCostUsd ??
    activeSwarm.workers.reduce((acc, w) => acc + (w.totalCostUsd ?? 0), 0);

  return (
    <div
      data-testid="swarm-overview-pane"
      className="@container flex h-full min-h-0 flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* 1. 顶部 Swarm 状态总览栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <Users className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          {swarmList.length > 1 ? (
            <select
              aria-label={isZh ? "切换 Swarm 会话" : "Select swarm"}
              value={activeSwarm.swarmId}
              onChange={(e) => setActiveSwarmId(e.target.value)}
              className="h-7 max-w-[220px] truncate rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 text-[12px] font-medium text-[var(--text-primary)] outline-none"
            >
              {swarmList.map((item) => (
                <option key={item.swarmId} value={item.swarmId}>
                  {item.title || item.swarmId}
                </option>
              ))}
            </select>
          ) : (
            <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
              {activeSwarm.title || activeSwarm.plan?.title || activeSwarm.swarmId}
            </span>
          )}

          <span className="rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]">
            {workingCount}/{totalCount} {isZh ? "活跃" : "working"}
          </span>

          {activeSwarm.status && (
            <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              {activeSwarm.status}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span
            data-testid="swarm-cost-badge"
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums ${
              activeSwarm.costBrakeTriggered
                ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
            }`}
          >
            <DollarSign className="h-3 w-3" />
            <span>
              {computedCost.toFixed(4)}
              {typeof activeSwarm.budgetUsd === "number" ? ` / ${activeSwarm.budgetUsd.toFixed(2)}` : ""}
            </span>
          </span>

          <button
            type="button"
            data-testid="swarm-refresh-btn"
            disabled={swarmLoading}
            onClick={() => void handleRefresh()}
            title={isZh ? "刷新 Swarm 总览" : "Refresh overview"}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            {swarmLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
        </div>
      </header>

      {/* 主体滚动区 */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {activeSwarm.costBrakeTriggered && (
          <div
            data-testid="swarm-cost-brake-banner"
            className="flex items-center gap-2 rounded-xl border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {isZh
                ? "Swarm 费用已触发预算熔断（Cost Brake），新派发与自动唤醒已暂停。"
                : "Swarm cost brake triggered; new spawns and wakeups are paused."}
            </span>
          </div>
        )}

        {swarmError && (
          <div className="flex items-center gap-2 rounded-xl border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-3 py-2 text-[11.5px] text-[var(--status-warn)]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{swarmError}</span>
          </div>
        )}

        {/* 2. 目标与计划线程区 (Plan / Threads) */}
        <SwarmPlanSection plan={activeSwarm.plan} locale={locale} />

        {/* 3. Worktree Diff 抽屉（仅选中或加载时展开） */}
        {(activeDiff || diffLoading) && (
          <SwarmWorktreeDrawer
            diff={activeDiff}
            loading={diffLoading}
            merging={merging}
            mergeResult={mergeResult}
            locale={locale}
            onClose={() => {
              setMergeResult(null);
              clearSelectedWorkerDiff();
            }}
            onRefreshDiff={(name) => void handleInspectDiff(name)}
            onMergeWorktree={(name, dryRun) => void handleMergeWorktree(name, dryRun)}
          />
        )}

        {/* 4. Worker 实时名册 + 实时共享消息板 */}
        <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-[minmax(280px,1fr)_minmax(300px,1.05fr)]">
          <SwarmRosterList
            workers={activeSwarm.workers}
            availableModels={models}
            locale={locale}
            selectedDiffWorker={activeDiff?.workerName ?? null}
            switchingWorker={switchingWorker}
            killingWorker={killingWorker}
            dirtyKillWarningWorker={dirtyKillWarnWorker}
            onSwitchModel={(name, model) => void handleSwitchModel(name, model)}
            onInspectDiff={(name) => void handleInspectDiff(name)}
            onKillWorker={(name, force) => void handleKillWorker(name, force)}
            onMentionWorker={handleMentionWorker}
          />

          <SwarmBoardFeed
            messages={activeSwarm.board ?? []}
            workers={activeSwarm.workers}
            headSeq={activeSwarm.headSeq}
            locale={locale}
            sending={sendingBoard}
            draft={boardDraft}
            onChangeDraft={setBoardDraft}
            onSendMessage={(text) => void handleSendMessage(text)}
          />
        </div>
      </div>
    </div>
  );
};
