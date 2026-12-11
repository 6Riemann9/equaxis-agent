import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import type {
  SessionTaskGraph,
  SwarmOverviewSnapshot,
  SwarmWorkerCard,
  SwarmWorktreeDiffResult,
  SwarmWorktreeMergeResult
} from "@shared/protocol";
import { useT, type Locale } from "../lib/i18n";
import { getDesktopClient } from "../lib/client";
import { findSessionForSwarmWorker, resolveSwarmCwd } from "../lib/swarm-sessions";
import type { TaskGraphInput } from "../lib/task-tree-model";
import { useDesktopStore } from "../store/useDesktopStore";
import { SwarmBoardFeed } from "./swarm/SwarmBoardFeed";
import { SwarmHiveGraph } from "./swarm/SwarmHiveGraph";
import {
  SwarmEmptyState,
  SwarmOverviewHeader,
  SwarmPlanSection,
  type SwarmViewTab
} from "./swarm/SwarmPlanSection";
import { SwarmRosterList } from "./swarm/SwarmRosterList";
import { SwarmTaskTreeView } from "./swarm/SwarmTaskTreeView";
import { SwarmWorktreeDrawer } from "./swarm/SwarmWorktreeDrawer";

export type { SwarmViewTab };

export interface SwarmOverviewPaneProps {
  /** 可选外部覆盖快照与语言，便于无远程环境或 SSR 独立测试 */
  overview?: SwarmOverviewSnapshot | null;
  taskGraph?: SessionTaskGraph | TaskGraphInput | null;
  diff?: SwarmWorktreeDiffResult | null;
  locale?: Locale;
  initialTab?: SwarmViewTab;
}

/** Equaxis Swarm 五视图协同看板（概览 + 消息板 + 像素小蜜蜂名册 + 蜂巢关系图 + 任务树/时间线） */
export const SwarmOverviewPane: React.FC<SwarmOverviewPaneProps> = ({
  overview: overviewProp,
  taskGraph: taskGraphProp,
  diff: diffProp,
  locale: localeProp,
  initialTab = "overview"
}) => {
  const storeLocale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const activeSessionCwd = useDesktopStore((s) => s.activeSessionCwd);
  const models = useDesktopStore((s) => s.models);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const taskGraphsBySession = useDesktopStore((s) => s.taskGraphsBySession);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);
  const selectedWorkerDiff = useDesktopStore((s) => s.selectedWorkerDiff);
  const swarmLoading = useDesktopStore((s) => s.swarmLoading);
  const swarmError = useDesktopStore((s) => s.swarmError);

  const setActiveSwarmId = useDesktopStore((s) => s.setActiveSwarmId);
  const clearSelectedWorkerDiff = useDesktopStore((s) => s.clearSelectedWorkerDiff);
  const clearSwarmError = useDesktopStore((s) => s.clearSwarmError);
  const loadSwarmsList = useDesktopStore((s) => s.loadSwarmsList);
  const loadSwarmOverview = useDesktopStore((s) => s.loadSwarmOverview);
  const loadSessionTasks = useDesktopStore((s) => s.loadSessionTasks);
  const postSwarmMessage = useDesktopStore((s) => s.postSwarmMessage);
  const switchSwarmWorkerModel = useDesktopStore((s) => s.switchSwarmWorkerModel);
  const killSwarmWorker = useDesktopStore((s) => s.killSwarmWorker);
  const loadSwarmWorktreeDiff = useDesktopStore((s) => s.loadSwarmWorktreeDiff);
  const mergeSwarmWorktree = useDesktopStore((s) => s.mergeSwarmWorktree);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const refreshSessions = useDesktopStore((s) => s.refreshSessions);

  const locale = localeProp ?? storeLocale;
  const t = useT(locale);

  const [viewTab, setViewTab] = useState<SwarmViewTab>(initialTab);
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
      : (activeSwarmId ? swarmsById[activeSwarmId] : null) ??
        (activeSessionId ? swarmList.find((s) => s.sessionId === activeSessionId) ?? null : null) ??
        swarmList.find((s) => s.workers.some((w) => w.state !== "killed")) ??
        swarmList[0] ??
        null;
  const listSwarmCwd = resolveSwarmCwd({ cwd, activeSessionCwd, activeSessionId, sessions, swarmsById, activeSwarmId });
  const actionSwarmCwd = activeSwarm?.cwd || listSwarmCwd;

  const activeDiff = diffProp !== undefined ? diffProp : selectedWorkerDiff;
  const targetTodoSessionId = activeSwarm?.sessionId || activeSessionId || null;
  const activeTaskGraph =
    taskGraphProp !== undefined
      ? taskGraphProp
      : (activeSwarm?.sessionId ? taskGraphsBySession[activeSwarm.sessionId] : undefined) ??
        (activeSessionId ? taskGraphsBySession[activeSessionId] : undefined) ??
        null;

  const prevCwdRef = useRef(cwd);
  const prevScopeRef = useRef(`${cwd ?? ""}:${activeSwarm?.swarmId ?? ""}`);
  const loadedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (overviewProp !== undefined) return;
    if (prevCwdRef.current && prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      useDesktopStore.setState({ swarmsById: {}, activeSwarmId: null, selectedWorkerDiff: null, swarmError: null });
    } else {
      prevCwdRef.current = cwd;
    }
    const nextScope = `${cwd ?? ""}:${activeSwarm?.swarmId ?? ""}`;
    if (prevScopeRef.current !== nextScope) {
      prevScopeRef.current = nextScope;
      setDirtyKillWarnWorker(null);
      setMergeResult(null);
      setBoardDraft("");
    }
  }, [activeSwarm?.swarmId, cwd, overviewProp]);

  useEffect(() => {
    if (overviewProp !== undefined) return;
    const key = listSwarmCwd ?? "";
    if (loadedCwdRef.current === key) return;
    loadedCwdRef.current = key;
    void loadSwarmsList(listSwarmCwd);
  }, [listSwarmCwd, loadSwarmsList, overviewProp]);

  useEffect(() => {
    if (overviewProp !== undefined || taskGraphProp !== undefined || viewTab !== "timeline") return;
    if (targetTodoSessionId && !(targetTodoSessionId in taskGraphsBySession)) {
      void loadSessionTasks(targetTodoSessionId, actionSwarmCwd);
    }
  }, [actionSwarmCwd, loadSessionTasks, overviewProp, targetTodoSessionId, taskGraphProp, taskGraphsBySession, viewTab]);

  const handleRefresh = async () => {
    const fresh = useDesktopStore.getState();
    const targetCwd = fresh.cwd?.trim() || listSwarmCwd;
    if (activeSwarm?.swarmId) await loadSwarmOverview(activeSwarm.swarmId, targetCwd);
    else await loadSwarmsList(targetCwd);
  };

  const handleSwitchModel = async (workerName: string, model: string) => {
    if (!activeSwarm) return;
    setSwitchingWorker(workerName);
    try {
      await switchSwarmWorkerModel({ swarmId: activeSwarm.swarmId, workerName, model, cwd: actionSwarmCwd });
    } finally {
      setSwitchingWorker(null);
    }
  };

  const handleKillWorker = async (workerName: string, force = false) => {
    if (!activeSwarm) return;
    setKillingWorker(workerName);
    try {
      const res = await killSwarmWorker({ swarmId: activeSwarm.swarmId, workerName, force, cwd: actionSwarmCwd });
      if (res.blockedByDirty) setDirtyKillWarnWorker(workerName);
      else if (res.ok) setDirtyKillWarnWorker((prev) => (prev === workerName ? null : prev));
    } finally {
      setKillingWorker(null);
    }
  };

  const handleInspectDiff = async (workerName: string) => {
    if (!activeSwarm) return;
    setMergeResult(null);
    setDiffLoading(true);
    try {
      await loadSwarmWorktreeDiff({ swarmId: activeSwarm.swarmId, workerName, cwd: actionSwarmCwd });
    } finally {
      setDiffLoading(false);
    }
  };

  const handleMergeWorktree = async (workerName: string, dryRun = false) => {
    if (!activeSwarm) return;
    setMerging(true);
    try {
      const res = await mergeSwarmWorktree({ swarmId: activeSwarm.swarmId, workerName, dryRun, cwd: actionSwarmCwd });
      setMergeResult(res);
      if (res?.merged) setDirtyKillWarnWorker((prev) => (prev === workerName ? null : prev));
    } finally {
      setMerging(false);
    }
  };

  const handleSendMessage = async (text: string) => {
    if (!activeSwarm) return;
    setSendingBoard(true);
    try {
      const posted = await postSwarmMessage({ swarmId: activeSwarm.swarmId, text, agent: "human", cwd: actionSwarmCwd });
      if (posted) setBoardDraft("");
    } finally {
      setSendingBoard(false);
    }
  };

  const handleMentionWorker = (workerName: string) => {
    const prefix = `@${workerName} `;
    setBoardDraft((prev) => (prev.startsWith(prefix) ? prev : prev.trim() ? `${prefix}${prev}` : prefix));
  };

  const resolveWorkerSession = async (worker: SwarmWorkerCard, allowFallbackId: boolean) => {
    const findMatch = (list: typeof sessions) => findSessionForSwarmWorker(list, worker, activeSwarm?.swarmId);
    let target = findMatch(useDesktopStore.getState().sessions);
    if (!target && (!allowFallbackId || !worker.sessionId)) {
      await refreshSessions();
      target = findMatch(useDesktopStore.getState().sessions);
    }
    return target;
  };

  const handleOpenWorkerSession = async (worker: SwarmWorkerCard, newWindow = false) => {
    try {
      const target = await resolveWorkerSession(worker, newWindow);
      if (newWindow) {
        const opener = getDesktopClient().windowOpenSession;
        const targetSessionId = target?.id ?? worker.sessionId;
        if (typeof opener !== "function") return;
        if (!targetSessionId) {
          useDesktopStore.setState({ swarmError: t("ccs.swarm.openSessionFailed", { name: worker.name }) });
          return;
        }
        await opener({ sessionId: targetSessionId, projectRoot: target?.cwd || worker.worktreePath || actionSwarmCwd, compact: true });
        return;
      }
      if (!target) {
        useDesktopStore.setState({ swarmError: t("ccs.swarm.openSessionFailed", { name: worker.name }) });
        return;
      }
      await selectSession(target, { keepWorkspace: true });
    } catch (err) {
      useDesktopStore.setState({ swarmError: err instanceof Error ? err.message : String(err) });
    }
  };

  if (!activeSwarm) {
    return <SwarmEmptyState locale={locale} loading={swarmLoading} onRefresh={() => void handleRefresh()} />;
  }

  const rosterNode = (
    <SwarmRosterList
      workers={activeSwarm.workers} availableModels={models} locale={locale}
      selectedDiffWorker={activeDiff?.workerName ?? null} switchingWorker={switchingWorker}
      killingWorker={killingWorker} dirtyKillWarningWorker={dirtyKillWarnWorker}
      onSwitchModel={(name, model) => void handleSwitchModel(name, model)}
      onInspectDiff={(name) => void handleInspectDiff(name)}
      onKillWorker={(name, force) => void handleKillWorker(name, force)}
      onMentionWorker={(name) => { handleMentionWorker(name); if (viewTab === "members") setViewTab("board"); }}
      onOpenWorkerSession={(worker) => void handleOpenWorkerSession(worker)}
      onOpenWorkerWindow={(worker) => void handleOpenWorkerSession(worker, true)}
      hasWorkerSession={(worker) => Boolean(worker.sessionId || findSessionForSwarmWorker(sessions, worker, activeSwarm.swarmId))}
    />
  );

  const boardNode = (
    <SwarmBoardFeed
      messages={activeSwarm.board ?? []} workers={activeSwarm.workers} headSeq={activeSwarm.headSeq}
      locale={locale} scopeKey={`${cwd ?? ""}:${activeSwarm.swarmId}`} sending={sendingBoard}
      draft={boardDraft} onChangeDraft={setBoardDraft} onSendMessage={(text) => void handleSendMessage(text)}
    />
  );

  const diffDrawerNode = (activeDiff || diffLoading) && (
    <SwarmWorktreeDrawer
      diff={activeDiff} loading={diffLoading} merging={merging} mergeResult={mergeResult} locale={locale}
      onClose={() => { setMergeResult(null); clearSelectedWorkerDiff(); }}
      onRefreshDiff={(name) => void handleInspectDiff(name)}
      onMergeWorktree={(name, dryRun) => void handleMergeWorktree(name, dryRun)}
    />
  );

  return (
    <div data-testid="swarm-overview-pane" className="@container flex h-full min-h-0 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <SwarmOverviewHeader
        activeSwarm={activeSwarm} swarmList={swarmList} viewTab={viewTab} locale={locale} swarmLoading={swarmLoading}
        onSelectSwarm={setActiveSwarmId} onChangeTab={setViewTab} onRefresh={() => void handleRefresh()}
      />

      {/* 主体滚动区 */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {activeSwarm.costBrakeTriggered && (
          <div data-testid="swarm-cost-brake-banner" className="flex items-center gap-2 rounded-xl border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
            <AlertTriangle className="h-4 w-4 shrink-0" /><span>{t("vm.swarm.costBrakeBanner")}</span>
          </div>
        )}
        {swarmError && (
          <div data-testid="swarm-error-banner" className="flex items-center justify-between gap-2 rounded-xl border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-3 py-2 text-[11.5px] text-[var(--status-warn)]">
            <span className="flex min-w-0 items-center gap-1.5"><AlertTriangle className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{swarmError}</span></span>
            <button type="button" data-testid="swarm-error-dismiss-btn" aria-label={t("ccs.swarm.dismissError")} onClick={clearSwarmError} className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)]"><X className="h-3.5 w-3.5" /></button>
          </div>
        )}

        {viewTab === "overview" && (
          <>
            <SwarmPlanSection plan={activeSwarm.plan} locale={locale} />
            {diffDrawerNode}
            <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-[minmax(280px,1fr)_minmax(300px,1.05fr)]">
              {rosterNode}
              {boardNode}
            </div>
          </>
        )}
        {viewTab === "board" && boardNode}
        {viewTab === "members" && (
          <>
            {diffDrawerNode}
            {rosterNode}
          </>
        )}
        {viewTab === "graph" && (
          <SwarmHiveGraph
            overview={activeSwarm}
            locale={locale}
            onMentionWorker={(name) => {
              handleMentionWorker(name);
              setViewTab("board");
            }}
            onInspectWorkerSession={(worker) => void handleOpenWorkerSession(worker)}
          />
        )}
        {viewTab === "timeline" && (
          <SwarmTaskTreeView
            overview={activeSwarm}
            taskGraph={activeTaskGraph}
            locale={locale}
            onJumpToWorker={(worker) => void handleOpenWorkerSession(worker)}
          />
        )}
      </div>
    </div>
  );
};
