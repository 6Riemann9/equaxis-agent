import { detectOwnedPathOverlaps } from "./path-ownership.mjs";
import { listSwarmWorktreeChangedFiles } from "./worktree-ops.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadModelCatalog } from "../model-slots.mjs";
import {
  createBoardStore, forkPiSessionFile, formatWakeupDigest, formatWorkerBriefPrompt,
  listSwarmIds, readConfigMaxCostUsd, readSessionFileCostUsd, resolveSwarmDir, sanitizeHubSessionId, sanitizeSwarmId
} from "./board-store.mjs";
import {
  DEFAULT_MAX_DEPTH, DEFAULT_MAX_WORKERS, createMemberRecord,
  createRosterStore, expandWorkerSpecs, listCatalogModels, parseModelSpec
} from "./roster-store.mjs";
import {
  assertMemberKillableWorktree, cleanupSwarmWorktree, createSwarmWorktree,
  diffSwarmWorktree, inspectSwarmWorktreeConflicts, mergeSwarmWorktree,
  requireWorktreeMember, syncSwarmWorktree
} from "./worktree-ops.mjs";
import { buildSwarmConflictReport } from "./conflict-diagnostics.mjs";

import {
  areAllWorkersIdle,
  auditWorkerChangedPaths as audit,
  buildUpstreamDependencyDigest,
  buildWorkerEnv as buildSwarmWorkerEnv,
  compactOverviewForTool,
  isDependencySatisfied,
  runWithConcurrency,
  snapshotWorkerStates,
  validateDependsOnGraph
} from "./swarm-manager-helpers.mjs";

const VALID_WORKSPACES = new Set(["inherit", "worktree"]);
const MAX_SPAWN_CONCURRENCY = 3;

/**
 * 创建 Equaxis Swarm 核心编排管理器：
 * 复用 HubDaemon 托管会话池，提供四态生命周期、Board `@mention` 事件唤醒、
 * `SessionManager.forkFrom` 上下文继承、Fail-Closed Worktree 与热切模型。
 */
export function createSwarmManager({
  projectRoot = process.cwd(),
  sessions,
  hubStateDir = "",
  maxWorkers = DEFAULT_MAX_WORKERS,
  maxDepth = DEFAULT_MAX_DEPTH,
  maxCostUsd,
  forkSessionImpl = forkPiSessionFile,
  modelCatalogLoader = loadModelCatalog,
  gitImpl,
  onEvent = () => {}
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  if (!sessions) throw new Error("createSwarmManager requires Hub managed sessions registry");

  const defaultMaxCost = maxCostUsd !== undefined ? maxCostUsd : readConfigMaxCostUsd(resolvedRoot);
  const contexts = new Map();
  const sessionToMember = new Map();
  const workerTurnState = new Map();
  const wakingMembers = new Set();
  const pendingWakeupRecheck = new Set();
  const activatingDependents = new Set();
  const pendingSpawns = new Map();
  const syncingCoordinator = new Set();

  function ensureWorkerTurnState(sessionId) {
    let state = workerTurnState.get(sessionId);
    if (!state) {
      state = {
        lastPostedSeqBefore: 0,
        lastError: null,
        aborted: false,
        stallRecoveryCount: 0,
        lastTextTail: ""
      };
      workerTurnState.set(sessionId, state);
    }
    return state;
  }

  function beginWorkerTurn(member) {
    if (!member?.sessionId) return;
    workerTurnState.set(member.sessionId, {
      lastPostedSeqBefore: member.lastPostedSeq ?? 0,
      lastError: null,
      aborted: false,
      stallRecoveryCount: 0,
      lastTextTail: ""
    });
  }

  function postSystemParentNotice(ctx, member, text) {
    const parentName = String(member?.parent || "coordinator").trim() || "coordinator";
    const msg = ctx.board.appendMessage({
      agent: "system",
      kind: "system",
      text,
      mentions: [parentName]
    });
    emitBoardMsg(ctx, msg);
    const parentMember = parentName !== "coordinator" ? ctx.store.getMember(parentName) : null;
    if (parentMember && parentMember.state !== "killed") {
      if (parentMember.state === "working") {
        ctx.store.mutateRoster((r) => {
          const live = r.members[parentName];
          if (!live) return { skipSave: true };
          live.pendingMentions = Array.isArray(live.pendingMentions) ? live.pendingMentions : [];
          live.pendingMentions.push({ seq: msg.seq, agent: msg.agent, kind: msg.kind, text: msg.text, ts: msg.ts });
          if (live.pendingMentions.length > 50) live.pendingMentions.shift();
        });
      } else if (parentMember.state === "waiting" || parentMember.state === "stopped") {
        void deliverWakeupToWorker(ctx, parentMember, [msg], ctx.board.getHeadSeq()).catch((err) => {
          console.warn("[swarm] parent system notice wakeup failed:", err instanceof Error ? err.message : String(err));
        });
      }
    }
    return msg;
  }

  function getContext(rawSwarmId = "default") {
    const swarmId = sanitizeSwarmId(rawSwarmId);
    let ctx = contexts.get(swarmId);
    if (!ctx) {
      const board = createBoardStore({ projectRoot: resolvedRoot, swarmId });
      const store = createRosterStore({ projectRoot: resolvedRoot, swarmId, maxWorkers, maxDepth, maxCostUsd: defaultMaxCost });
      store.load();
      for (const w of store.listWorkers({ includeKilled: false })) {
        if (w.sessionId) sessionToMember.set(w.sessionId, { swarmId, name: w.name });
      }
      ctx = { swarmId, board, store, idleWaiters: new Set() };
      contexts.set(swarmId, ctx);
    }
    return ctx;
  }

  function notifyAllIdleWaiters(ctx) {
    if (!ctx?.idleWaiters || ctx.idleWaiters.size === 0) return;
    if (!areAllWorkersIdle(ctx)) return;
    for (const waiter of [...ctx.idleWaiters]) {
      ctx.idleWaiters.delete(waiter);
      waiter();
    }
  }

  function getOverview(swarmId = "default") {
    const ctx = getContext(swarmId);
    syncCoordinatorMetadata(ctx);
    const boardRes = ctx.board.readBoard({ limit: 50 });
    return ctx.store.buildOverview({ headSeq: boardRes.head, recentBoard: boardRes.messages });
  }

  function emitUpdate(ctx) {
    const overview = getOverview(ctx.swarmId);
    onEvent({ kind: "swarm.update", swarmId: ctx.swarmId, overview, workspaceEvent: ctx.store.toWorkspaceUpdateEvent() });
    return overview;
  }

  function emitBoardMsg(ctx, entry) {
    onEvent({
      kind: "swarm.board_message",
      swarmId: ctx.swarmId,
      message: entry,
      workspaceEvent: { kind: "swarm.board_message", swarmId: ctx.swarmId, seq: entry.seq, agent: entry.agent, text: entry.text, mentions: entry.mentions, msgKind: entry.kind }
    });
  }

  function buildWorkerEnv(ctx, member, traceContext = {}) {
    return buildSwarmWorkerEnv({ resolvedRoot, hubStateDir }, ctx, member, traceContext);
  }

  async function ensureWorkerSession(ctx, member, modelOverride, traceContext) {
    const model = modelOverride ?? member.model;
    const env = buildWorkerEnv(ctx, member, traceContext);
    const propagatedTrace =
      env.EQUAXIS_TRACE_ID || env.EQUAXIS_PARENT_SPAN_ID
        ? {
            ...(env.EQUAXIS_TRACE_ID ? { traceId: env.EQUAXIS_TRACE_ID } : {}),
            ...(env.EQUAXIS_PARENT_SPAN_ID ? { parentSpanId: env.EQUAXIS_PARENT_SPAN_ID } : {})
          }
        : undefined;
    return await sessions.ensureManagedSession({
      sessionId: member.sessionId,
      cwd: member.cwd,
      ...(member.sessionFile ? { sessionFile: member.sessionFile } : {}),
      permissionMode: member.permissionMode ?? "default",
      ...(model ? { model } : {}),
      env,
      ...(propagatedTrace ? { traceContext: propagatedTrace } : {})
    });
  }

  function syncCoordinatorMetadata(ctx) {
    if (!ctx || syncingCoordinator.has(ctx.swarmId)) return null;
    syncingCoordinator.add(ctx.swarmId);
    try {
      const coord = ctx.store.getMember("coordinator");
      if (!coord) return null;
      const managed = coord.sessionId
        ? sessions.listManagedSessions({ sessionId: coord.sessionId })[0]
        : null;
      if (managed?.sessionFile && managed.sessionFile !== coord.sessionFile) {
        ctx.store.mutateRoster((r) => {
          r.members.coordinator.sessionFile = managed.sessionFile;
          r.coordinatorSessionFile = managed.sessionFile;
        });
      }
      const latestCoord = ctx.store.getMember("coordinator");
      if (latestCoord?.sessionFile) {
        const diskCost = readSessionFileCostUsd(latestCoord.sessionFile);
        if (latestCoord.costBaselineUsd === undefined || (diskCost > 0 && latestCoord.sessionCostUsd !== diskCost)) {
          ctx.store.mutateRoster((r) => {
            const c = r.members.coordinator;
            if (c.costBaselineUsd === undefined) c.costBaselineUsd = 0;
            if (diskCost > 0 && c.sessionCostUsd !== diskCost) c.sessionCostUsd = diskCost;
          });
        }
        const syncedCoord = ctx.store.getMember("coordinator");
        const swarmCost = Math.max(0, Number((diskCost - (syncedCoord.costBaselineUsd ?? 0)).toFixed(6)));
        if (swarmCost > (syncedCoord.costUsd ?? 0)) {
          recordUsage({
            swarmId: ctx.swarmId,
            agent: "coordinator",
            costUsd: swarmCost - (syncedCoord.costUsd ?? 0)
          });
        }
      }
      return managed ?? null;
    } finally {
      syncingCoordinator.delete(ctx.swarmId);
    }
  }

  function syncMemberMetadata(ctx, member) {
    const live = ctx.store.getMember(member.name);
    if (!live) return null;
    const managed = live.sessionId
      ? sessions.listManagedSessions({ sessionId: live.sessionId })[0] ?? null
      : null;
    if (managed?.sessionFile && managed.sessionFile !== live.sessionFile) {
      ctx.store.mutateRoster((r) => {
        if (!r.members[live.name]) return { skipSave: true };
        r.members[live.name].sessionFile = managed.sessionFile;
      });
      live.sessionFile = managed.sessionFile;
    }
    const diskCost = readSessionFileCostUsd(live.sessionFile);
    const baselineCost =
      Number.isFinite(Number(live.baselineCostUsd)) && Number(live.baselineCostUsd) > 0
        ? Number(live.baselineCostUsd)
        : 0;
    const incrementalCost = Math.max(0, Number((diskCost - baselineCost).toFixed(6)));
    if (incrementalCost > (live.costUsd ?? 0)) {
      recordUsage({
        swarmId: ctx.swarmId,
        agent: live.name,
        costUsd: Number((incrementalCost - (live.costUsd ?? 0)).toFixed(6))
      });
    }
    return managed;
  }

  function cascadeStopPendingDependents(ctx, failedDepName, reasonCode, reasonSummary) {
    const blockedQueue = [failedDepName];
    const visited = new Set(blockedQueue);
    while (blockedQueue.length > 0) {
      const failedDep = blockedQueue.shift();
      for (const w of ctx.store.listWorkers({ includeKilled: false })) {
        if (!w.pendingStart || visited.has(w.name)) continue;
        if (!Array.isArray(w.dependsOn) || !w.dependsOn.includes(failedDep)) continue;
        visited.add(w.name);
        ctx.store.setMemberState(w.name, "stopped", {
          pendingStart: false,
          stoppedReason: reasonCode,
          waitSince: null
        });
        postSystemParentNotice(
          ctx,
          w,
          `@${w.parent || "coordinator"} [worker-interrupted] Dependent worker @${w.name} stopped because dependency @${failedDep} ${reasonSummary}.`
        );
        blockedQueue.push(w.name);
      }
    }
  }

  async function enforceCostBrake(ctx) {
    const roster = ctx.store.getRoster();
    if (!roster.costBrakeTriggered) return;
    for (const w of ctx.store.listWorkers({ includeKilled: false })) {
      if (w.state === "working" || w.pendingStart) {
        if (w.sessionId && w.state === "working") {
          await sessions.abortManagedSession({ sessionId: w.sessionId }).catch(() => null);
        }
        ctx.store.setMemberState(w.name, "stopped", { stoppedReason: "cost_brake", pendingStart: false, waitSince: null });
      }
    }
    const msg = ctx.board.appendMessage({
      agent: "system",
      kind: "system",
      text: `@coordinator [cost-brake] Swarm budget reached (${roster.totalCostUsd}/${roster.maxCostUsd} USD); workers paused.`,
      mentions: ["coordinator"]
    });
    emitBoardMsg(ctx, msg);
    emitUpdate(ctx);
    notifyAllIdleWaiters(ctx);
  }

  async function enforceWorkerCostBrake(ctx, workerName, workerCostUsd, workerMaxCostUsd) {
    const live = ctx.store.getMember(workerName);
    if (!live || live.state === "killed") return;
    if (live.sessionId && live.state === "working") {
      await sessions.abortManagedSession({ sessionId: live.sessionId }).catch(() => null);
    }
    ctx.store.setMemberState(workerName, "stopped", {
      stoppedReason: "worker_cost_brake",
      pendingStart: false,
      waitSince: null,
      workerCostBrakeTriggered: true
    });
    const parentName = live.parent || "coordinator";
    postSystemParentNotice(
      ctx,
      live,
      `@${parentName} [worker-cost-brake] @${workerName} reached its budget (${workerCostUsd}/${workerMaxCostUsd} USD) and was paused (other workers unaffected).`
    );
    if (live.completed !== true && live.worktreeMerged !== true) {
      cascadeStopPendingDependents(ctx, workerName, "dependency_cost_brake", "reached its cost brake before completing");
    }
    emitUpdate(ctx);
    notifyAllIdleWaiters(ctx);
  }

  function recordUsage({ swarmId = "default", agent = "coordinator", costUsd = 0 } = {}) {
    const ctx = getContext(swarmId);
    const prevTriggered = ctx.store.getRoster().costBrakeTriggered;
    const res = ctx.store.addMemberCost(agent, costUsd);
    if (!prevTriggered && res.triggered) {
      void enforceCostBrake(ctx);
    } else if (res.workerTriggered && res.workerName) {
      void enforceWorkerCostBrake(ctx, res.workerName, res.workerCostUsd, res.workerMaxCostUsd);
    }
    return res;
  }

  async function deliverWakeupToWorker(ctx, member, messages, headSeq) {
    if (ctx.store.getRoster().costBrakeTriggered) {
      throw new Error(`Swarm "${ctx.swarmId}" cost brake active; cannot wake @${member.name}`);
    }
    const freshEntry = ctx.store.getMember(member.name) ?? member;
    if (freshEntry.workerCostBrakeTriggered) {
      throw new Error(`Worker "@${member.name}" cost brake active; cannot wake`);
    }
    const wakeKey = `${ctx.swarmId}:${member.name}`;
    const queueIntoMember = (targetName, incoming) => {
      ctx.store.mutateRoster((r) => {
        const fresh = r.members[targetName];
        if (!fresh) return { skipSave: true };
        fresh.pendingMentions = Array.isArray(fresh.pendingMentions) ? fresh.pendingMentions : [];
        const seen = new Set(fresh.pendingMentions.map((m) => m.seq));
        for (const m of incoming) {
          if (!seen.has(m.seq)) {
            fresh.pendingMentions.push(m);
            seen.add(m.seq);
          }
        }
        if (fresh.pendingMentions.length > 50) {
          fresh.pendingMentions = fresh.pendingMentions.slice(-50);
        }
      });
    };

    if (wakingMembers.has(wakeKey)) {
      queueIntoMember(member.name, messages);
      pendingWakeupRecheck.add(wakeKey);
      return { queued: true };
    }

    wakingMembers.add(wakeKey);
    try {
      const managed = syncMemberMetadata(ctx, member);
      const needEnsure = !managed || ["stopped", "exited", "error"].includes(managed.status) || member.state === "stopped";
      if (needEnsure) {
        await ensureWorkerSession(ctx, member);
      } else if (managed.isRunning) {
        // 回合尾部极短重叠窗：暂存至 pendingMentions，待 status:isRunning=false 时立即投递
        queueIntoMember(member.name, messages);
        return { queued: true };
      }

      const freshAfterEnsure = ctx.store.getMember(member.name) ?? member;
      if (ctx.store.getRoster().costBrakeTriggered) {
        throw new Error(`Swarm "${ctx.swarmId}" cost brake active; cannot wake @${member.name}`);
      }
      if (freshAfterEnsure.workerCostBrakeTriggered) {
        throw new Error(`Worker "@${member.name}" cost brake active; cannot wake`);
      }
      const mergedMap = new Map();
      for (const m of freshAfterEnsure.pendingMentions ?? []) mergedMap.set(m.seq, m);
      for (const m of messages) mergedMap.set(m.seq, m);
      const mergedMessages = [...mergedMap.values()].sort((a, b) => a.seq - b.seq);
      const effectiveHead = Math.max(headSeq ?? 0, ctx.board.getHeadSeq(), freshAfterEnsure.lastReadSeq ?? 0);
      pendingWakeupRecheck.delete(wakeKey);

      const updated = ctx.store.setMemberState(member.name, "working", {
        waitSince: null,
        stoppedReason: null,
        completed: false,
        completedSeq: null,
        completedAt: null,
        worktreeMerged: false,
        worktreeMergedHeadSha: null,
        lastReadSeq: effectiveHead,
        pendingMentions: []
      });
      sessionToMember.set(updated.sessionId, { swarmId: ctx.swarmId, name: updated.name });
      beginWorkerTurn(updated);
      emitUpdate(ctx);
      await sessions.promptManagedSession({
        sessionId: updated.sessionId,
        message: formatWakeupDigest(ctx.swarmId, updated, mergedMessages, effectiveHead)
      });
      return { woke: true };
    } finally {
      wakingMembers.delete(wakeKey);
      if (pendingWakeupRecheck.delete(wakeKey)) {
        const latest = ctx.store.getMember(member.name);
        if (
          latest &&
          latest.state !== "killed" &&
          !latest.workerCostBrakeTriggered &&
          !ctx.store.getRoster().costBrakeTriggered &&
          (latest.pendingMentions?.length ?? 0) > 0 &&
          (latest.state === "waiting" || latest.state === "stopped")
        ) {
          void deliverWakeupToWorker(ctx, latest, [...latest.pendingMentions], ctx.board.getHeadSeq()).catch((err) => {
            console.warn("[swarm] deferred recheck wakeup failed:", err instanceof Error ? err.message : String(err));
          });
        }
      }
    }
  }

  async function rollbackSpawnArtifacts(ctx, {
    specName,
    prevMember,
    sessionId,
    forkedSessionFile,
    briefSeq,
    memberPersisted,
    worktreeInfo
  }) {
    if (sessionId) {
      sessionToMember.delete(sessionId);
      workerTurnState.delete(sessionId);
      try {
        await sessions.stopManagedSession({ sessionId });
      } catch {
        // catch-ok: 回滚阶段停止失败子进程不得掩盖根因异常
      }
    }
    if (forkedSessionFile) {
      try {
        fs.rmSync(forkedSessionFile, { force: true });
      } catch {
        // catch-ok: 回滚清理分支会话文件失败不影响主状态恢复
      }
    }
    if (briefSeq !== null) {
      try {
        ctx.board.rollbackMessage?.(briefSeq);
      } catch {
        // catch-ok: 回滚孤立 brief 消息失败不得阻塞名册恢复
      }
    }
    if (memberPersisted) {
      ctx.store.restoreMember?.(specName, prevMember);
      emitUpdate(ctx);
    }
    if (worktreeInfo) {
      try {
        await cleanupSwarmWorktree({
          projectRoot: resolvedRoot,
          worktreeId: worktreeInfo.worktreeId,
          branch: worktreeInfo.branch,
          deleteBranch: true,
          execImpl: gitImpl
        });
      } catch {
        // catch-ok: 回滚清理临时 worktree 失败时不覆盖原始异常
      }
    }
  }

  async function spawnOneWorker(ctx, spec, {
    callerAgent,
    nextDepth,
    workspaceMode,
    modelSpec,
    sourceSessionFile,
    inheritedMode,
    traceContext
  }) {
    const prev = ctx.store.getMember(spec.name);
    const prevMember = prev ? { ...prev, pendingMentions: [...(prev.pendingMentions ?? [])] } : null;
    const suffix = prev?.state === "killed" ? `-${crypto.randomUUID().slice(0, 6)}` : "";
    const sessionId = sanitizeHubSessionId(`swarm-${ctx.swarmId}-${spec.name}${suffix}`);
    let worktreeInfo = null;
    let workerCwd = resolvedRoot;
    let forkedSessionFile = null;
    let briefSeq = null;
    let memberPersisted = false;
    let phase = workspaceMode === "worktree" ? "create_worktree" : "fork_session";

    try {
      if (workspaceMode === "worktree") {
        worktreeInfo = await createSwarmWorktree({
          projectRoot: resolvedRoot,
          swarmId: ctx.swarmId,
          memberName: spec.name,
          execImpl: gitImpl
        });
        workerCwd = worktreeInfo.worktreePath;
      }

      phase = "fork_session";
      const forked = sourceSessionFile
        ? await forkSessionImpl(sourceSessionFile, workerCwd, path.join(ctx.store.dir, "sessions"), sessionId)
        : null;
      forkedSessionFile = forked?.sessionFile ?? null;
      // 记录 Fork 建档时刻的历史费用基线，避免把父会话历史费用重复算入子 Worker 与全局累计
      const baselineCostUsd = forkedSessionFile ? readSessionFileCostUsd(forkedSessionFile) : 0;

      phase = "persist_member";
      const member = ctx.store.upsertMember({
        _allowRecreate: true,
        ...createMemberRecord({
          name: spec.name, role: nextDepth > 1 ? "helper" : "worker", parent: callerAgent, depth: nextDepth,
          group: spec.group, ownedPaths: spec.ownedPaths, dependsOn: spec.dependsOn,
          workerMaxCostUsd: spec.workerMaxCostUsd,
          baselineCostUsd,
          state: "working", sessionId, sessionFile: forkedSessionFile,
          model: modelSpec ? { provider: modelSpec.provider, modelId: modelSpec.modelId } : null,
          modelLabel: modelSpec?.modelLabel ?? null, workspaceMode, cwd: workerCwd,
          worktreeId: worktreeInfo?.worktreeId ?? null, worktreePath: worktreeInfo?.worktreePath ?? null,
          worktreeBranch: worktreeInfo?.branch ?? null, taskSummary: spec.sliceTask ?? spec.brief.slice(0, 140),
          permissionMode: inheritedMode
        })
      });
      memberPersisted = true;

      phase = "ensure_session";
      await ensureWorkerSession(ctx, member, undefined, traceContext);
      sessionToMember.set(sessionId, { swarmId: ctx.swarmId, name: spec.name });

      phase = "append_brief";
      const escapedName = spec.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const hasLeadingMention = new RegExp(`^@${escapedName}(?:\\s|$)`, "i").test(spec.brief);
      const briefText = hasLeadingMention ? spec.brief : `@${spec.name} ${spec.brief}`;
      const briefEntry = ctx.board.appendMessage({
        agent: callerAgent,
        kind: "brief",
        text: briefText,
        mentions: [spec.name]
      });
      briefSeq = briefEntry.seq;
      emitBoardMsg(ctx, briefEntry);
      ctx.store.setMemberState(spec.name, "working", { lastReadSeq: briefEntry.seq });

      phase = "deliver_brief_prompt";
      beginWorkerTurn(ctx.store.getMember(spec.name) ?? member);
      await sessions.promptManagedSession({
        sessionId,
        message: formatWorkerBriefPrompt({
          swarmId: ctx.swarmId,
          member,
          parentName: callerAgent,
          peerOwnerships: spec.peers,
          brief: spec.brief,
          seq: briefEntry.seq,
          headSeq: briefEntry.seq
        })
      });
      syncMemberMetadata(ctx, ctx.store.getMember(spec.name));
      return {
        member: ctx.store.getMember(spec.name),
        rollbackRecord: { specName: spec.name, prevMember, sessionId, forkedSessionFile, briefSeq, memberPersisted, worktreeInfo }
      };
    } catch (err) {
      await rollbackSpawnArtifacts(ctx, {
        specName: spec.name,
        prevMember,
        sessionId,
        forkedSessionFile,
        briefSeq,
        memberPersisted,
        worktreeInfo
      });
      if (err && typeof err === "object") {
        if (!err.swarmPhase) err.swarmPhase = phase;
        if (!err.workerName) err.workerName = spec.name;
        if (!err.sessionId) err.sessionId = sessionId;
        if (!err.workspaceMode) err.workspaceMode = workspaceMode;
        const msg = err instanceof Error ? err.message : "";
        const exitMatch = /\(code=(\d+)/.exec(msg);
        if (err.exitCode === undefined && exitMatch) {
          err.exitCode = Number(exitMatch[1]);
        }
      }
      throw err;
    }
  }

  async function triggerReadyDependentWorkers(ctx) {
    if (ctx.store.getRoster().costBrakeTriggered) return [];
    const pendingWorkers = ctx.store
      .listWorkers({ includeKilled: false })
      .filter((w) => w.pendingStart && w.dependsOn?.length);
    const activated = [];
    for (const member of pendingWorkers) {
      const actKey = `${ctx.swarmId}:${member.name}`;
      if (activatingDependents.has(actKey)) continue;
      if (!member.dependsOn.every((dep) => isDependencySatisfied(ctx, dep))) continue;
      activatingDependents.add(actKey);
      try {
        const live = ctx.store.getMember(member.name);
        if (!live || !live.pendingStart || live.state === "killed") continue;
        const cfg = live.pendingSpawnConfig ?? {};
        const upstreamPrefix = buildUpstreamDependencyDigest(ctx, live.dependsOn);
        const mergedBrief = `${upstreamPrefix}${live.pendingBrief || live.taskSummary || "Continue assigned task"}`;
        const res = await spawnOneWorker(
          ctx,
          {
            name: live.name,
            group: live.group,
            brief: mergedBrief,
            sliceTask: live.taskSummary,
            ownedPaths: live.ownedPaths,
            dependsOn: live.dependsOn,
            workerMaxCostUsd: live.workerMaxCostUsd,
            peers: cfg.peers ?? []
          },
          {
            callerAgent: live.parent ?? "coordinator",
            nextDepth: live.depth ?? 1,
            workspaceMode: live.workspaceMode ?? "inherit",
            modelSpec: live.model ? { provider: live.model.provider, modelId: live.model.modelId, modelLabel: live.modelLabel } : null,
            sourceSessionFile: cfg.sourceSessionFile ?? null,
            inheritedMode: live.permissionMode ?? "default",
            traceContext: cfg.traceContext ?? {}
          }
        );
        activated.push(res.member);
        emitUpdate(ctx);
      } catch (err) {
        const live = ctx.store.getMember(member.name);
        if (live && live.state !== "killed") {
          ctx.store.setMemberState(member.name, "stopped", {
            pendingStart: false,
            stoppedReason: `dependency_activation_failed: ${err instanceof Error ? err.message : String(err)}`
          });
          postSystemParentNotice(
            ctx,
            live,
            `@${live.parent || "coordinator"} [worker-interrupted] Failed to start dependent worker @${live.name}: ${err instanceof Error ? err.message : String(err)}`
          );
          emitUpdate(ctx);
        }
      } finally {
        activatingDependents.delete(actKey);
      }
    }
    return activated;
  }

  const pendingOwnerships = new Map();

  async function getStatusWithOwnershipAudit(swarmId = "default") {
    const ctx = getContext(swarmId);
    const overview = getOverview(swarmId);
    for (const worker of overview.workers) {
      if (!worker.ownedPaths?.length || !worker.worktreePath || worker.state === "killed") continue;
      try {
        const files = await listSwarmWorktreeChangedFiles({ projectRoot: resolvedRoot, worktreePath: worker.worktreePath, execImpl: gitImpl });
        Object.assign(worker, audit(ctx, worker, files));
      } catch {
        worker.warnings = ["Ownership audit unavailable"];
      }
    }
    return overview;
  }

  async function add(params = {}) {
    const ctx = getContext(params.swarmId);
    const callerAgent = String(params.callerAgent ?? "coordinator").trim() || "coordinator";
    const specs = expandWorkerSpecs(params);
    const pending = pendingOwnerships.get(ctx.swarmId) ?? new Set();
    const peers = [...ctx.store.listWorkers().filter(w => w.state !== "killed"), ...pending];
    const uniquePeers = [...new Map(peers.map(p => [p.name,p])).values()];
    const conflicts = detectOwnedPathOverlaps([...specs, ...uniquePeers.map(p => ({ ...p, existingPeer: true }))]);
    if (conflicts.length && params.ownershipPolicy === "strict") {
      throw Object.assign(new Error("Worker ownership conflict"), { statusCode: 409, code: "EOWNERSHIPCONFLICT", conflicts });
    }
    const warnings = conflicts.map(c => "ownership_conflict: " + c.workerA + " " + c.patternA + " / " + c.workerB + " " + c.patternB);
    for (const spec of specs) spec.peers = [...uniquePeers, ...specs].map(({ name, ownedPaths }) => ({ name, ownedPaths }));
    if (callerAgent === "coordinator") {
      ctx.store.setCoordinatorContext({
        sessionId: params.callerSessionId,
        sessionFile: params.callerSessionFile,
        model: parseModelSpec(params.callerModel, modelCatalogLoader()),
        permissionMode: params.callerPermissionMode
      });
      const coordAfterCtx = ctx.store.getMember("coordinator");
      if (coordAfterCtx?.sessionFile && coordAfterCtx.costBaselineUsd === undefined) {
        const preSwarmCost = readSessionFileCostUsd(coordAfterCtx.sessionFile);
        ctx.store.mutateRoster((r) => {
          const c = r.members.coordinator;
          if (c.costBaselineUsd !== undefined) return { skipSave: true };
          c.costBaselineUsd = preSwarmCost;
          c.sessionCostUsd = preSwarmCost;
        });
      }
    } else if (params.maxCostUsd !== undefined && params.maxCostUsd !== null) {
      throw new Error("Permission denied: only coordinator may modify swarm maxCostUsd");
    }
    const roster = ctx.store.getRoster();
    if (roster.costBrakeTriggered) throw new Error(`Swarm "${ctx.swarmId}" cost brake triggered; cannot add workers`);
    if (callerAgent === "coordinator" && typeof params.maxCostUsd === "number" && params.maxCostUsd > 0) {
      ctx.store.setMaxCostUsd(params.maxCostUsd);
    }

    const parentMember = ctx.store.getMember(callerAgent);
    if (!parentMember || parentMember.state === "killed") throw new Error(`Caller "${callerAgent}" is not an active swarm member`);
    const nextDepth = (parentMember.depth ?? 0) + 1;
    if (nextDepth > roster.maxDepth) throw new Error(`Swarm nesting depth limit exceeded (depth=${nextDepth}, maxDepth=${roster.maxDepth})`);

    const workspaceMode = params.workspace ?? "inherit";
    if (!VALID_WORKSPACES.has(workspaceMode)) throw new Error(`Invalid workspace "${String(workspaceMode)}": expected "inherit" or "worktree"`);

    const reserved = pendingSpawns.get(ctx.swarmId) ?? new Set();
    const activeNames = new Set(ctx.store.listWorkers({ includeKilled: false }).map((w) => w.name));
    const occupiedCount = new Set([...activeNames, ...reserved]).size;
    if (occupiedCount + specs.length > roster.maxWorkers) throw new Error(`Swarm worker limit exceeded (maxWorkers=${roster.maxWorkers})`);
    for (const spec of specs) {
      if (reserved.has(spec.name)) throw new Error(`Swarm worker spawn already in progress: "${spec.name}"`);
      const existing = ctx.store.getMember(spec.name);
      if (existing && existing.state !== "killed") throw new Error(`Swarm worker already exists: "${spec.name}" (state=${existing.state})`);
    }
    validateDependsOnGraph(ctx, specs);
    if (typeof params.title === "string" && params.title.trim() && callerAgent === "coordinator") {
      ctx.store.updateTitleAndPlan({ title: params.title.trim() });
    }

    const modelSpec = parseModelSpec(params.model, modelCatalogLoader());
    let sourceSessionFile = null;
    if (params.fork) {
      const forkName = String(params.fork).trim();
      sourceSessionFile =
        (forkName === "coordinator" ? params.sourceSessionFile ?? params.callerSessionFile : null) ??
        ctx.store.getMember(forkName)?.sessionFile ??
        null;
      if (!sourceSessionFile || !fs.existsSync(sourceSessionFile)) {
        throw new Error(`Cannot fork from "${forkName}": source session file not found`);
      }
    }

    const inheritedMode = params.permissionMode ?? parentMember.permissionMode ?? "default";
    const traceContext = params.traceContext && typeof params.traceContext === "object" ? params.traceContext : {};
    const addedByName = new Map();
    const rollbackRecords = [];
    // 在任何 await 前同步预占槽位与所有权，防止并发 swarm add 突破 maxWorkers 或重名竞态
    pendingOwnerships.set(ctx.swarmId, pending);
    pendingSpawns.set(ctx.swarmId, reserved);
    for (const spec of specs) {
      pending.add(spec);
      reserved.add(spec.name);
    }
    try {
      const batchNames = new Set(specs.map((s) => s.name));
      const immediateSpecs = [];
      const deferredSpecs = [];
      for (const spec of specs) {
        const deps = spec.dependsOn ?? [];
        const readyNow = deps.every((dep) => !batchNames.has(dep) && isDependencySatisfied(ctx, dep));
        if (readyNow) immediateSpecs.push(spec);
        else deferredSpecs.push(spec);
      }

      if (immediateSpecs.length > 0) {
        const spawnedResults = await runWithConcurrency(immediateSpecs, MAX_SPAWN_CONCURRENCY, async (spec) => {
          const upstreamPrefix = spec.dependsOn?.length ? buildUpstreamDependencyDigest(ctx, spec.dependsOn) : "";
          const effectiveSpec = upstreamPrefix ? { ...spec, brief: `${upstreamPrefix}${spec.brief}` } : spec;
          const res = await spawnOneWorker(ctx, effectiveSpec, {
            callerAgent,
            nextDepth,
            workspaceMode,
            modelSpec,
            sourceSessionFile,
            inheritedMode,
            traceContext
          });
          rollbackRecords.push(res.rollbackRecord);
          return res;
        });
        for (const res of spawnedResults) {
          addedByName.set(res.member.name, res.member);
        }
      }

      for (const spec of deferredSpecs) {
        const prev = ctx.store.getMember(spec.name);
        const prevMember = prev ? { ...prev, pendingMentions: [...(prev.pendingMentions ?? [])] } : null;
        const deferredMember = ctx.store.upsertMember({
          _allowRecreate: true,
          ...createMemberRecord({
            name: spec.name,
            role: nextDepth > 1 ? "helper" : "worker",
            parent: callerAgent,
            depth: nextDepth,
            group: spec.group,
            ownedPaths: spec.ownedPaths,
            dependsOn: spec.dependsOn,
            pendingStart: true,
            pendingBrief: spec.brief,
            pendingSpawnConfig: {
              sourceSessionFile,
              traceContext,
              peers: spec.peers ?? []
            },
            workerMaxCostUsd: spec.workerMaxCostUsd,
            state: "waiting",
            model: modelSpec ? { provider: modelSpec.provider, modelId: modelSpec.modelId } : null,
            modelLabel: modelSpec?.modelLabel ?? null,
            workspaceMode,
            cwd: resolvedRoot,
            taskSummary: spec.sliceTask ?? spec.brief.slice(0, 140),
            permissionMode: inheritedMode
          })
        });
        addedByName.set(deferredMember.name, deferredMember);
        rollbackRecords.push({
          specName: spec.name,
          prevMember,
          sessionId: null,
          forkedSessionFile: null,
          briefSeq: null,
          memberPersisted: true,
          worktreeInfo: null
        });
      }

      if (deferredSpecs.length > 0) {
        await triggerReadyDependentWorkers(ctx);
        for (const spec of deferredSpecs) {
          const refreshed = ctx.store.getMember(spec.name);
          if (refreshed) addedByName.set(spec.name, refreshed);
        }
      }

      const added = specs.map((s) => addedByName.get(s.name)).filter(Boolean);
      if (warnings.length) ctx.board.appendMessage({ agent: callerAgent, text: warnings.join("\n"), kind: "post" });
      return { ok: true, swarmId: ctx.swarmId, added, ...(warnings.length ? { ownershipConflicts: conflicts, warnings } : {}), overview: compactOverviewForTool(emitUpdate(ctx)) };
    } catch (err) {
      for (const rec of rollbackRecords.reverse()) {
        await rollbackSpawnArtifacts(ctx, rec);
      }
      throw err;
    } finally {
      for (const spec of specs) {
        pending.delete(spec);
        reserved.delete(spec.name);
      }
      if (!pending.size) pendingOwnerships.delete(ctx.swarmId);
      if (!reserved.size) pendingSpawns.delete(ctx.swarmId);
    }
  }

  async function postMessage({ swarmId = "default", agent = "coordinator", text, kind = "post" } = {}) {
    const ctx = getContext(swarmId);
    const sender = String(agent ?? "coordinator").trim() || "coordinator";
    const entry = ctx.board.appendMessage({ agent: sender, text, kind });
    const senderMember = ctx.store.mutateRoster((r) => {
      const m = r.members[sender];
      if (!m) return { skipSave: true, value: null };
      m.lastPostedSeq = entry.seq;
      m.lastReadSeq = Math.max(m.lastReadSeq ?? 0, entry.seq);
      if (entry.kind === "done") {
        m.completed = true;
        m.completedSeq = entry.seq;
        m.completedAt = entry.ts;
      }
      return { ...m };
    });
    emitBoardMsg(ctx, entry);
    if (entry.kind === "done" && senderMember && senderMember.state !== "working") {
      void triggerReadyDependentWorkers(ctx);
    }

    const wokeAgents = [];
    const queuedAgents = [];
    for (const member of ctx.store.listWorkers({ includeKilled: false })) {
      const mentioned = entry.mentions.includes("all") || entry.mentions.includes(member.name) || Boolean(member.group && entry.mentions.includes(member.group));
      const listeningAll = member.state === "waiting" && member.mentionsOnly === false;
      if (member.name === sender || (!mentioned && !listeningAll)) continue;

      if (member.pendingStart) continue;
      if (member.state === "working") {
        if (member.workerCostBrakeTriggered) continue;
        const queued = ctx.store.mutateRoster((r) => {
          const live = r.members[member.name];
          if (!live) return { skipSave: true, value: false };
          live.pendingMentions = Array.isArray(live.pendingMentions) ? live.pendingMentions : [];
          live.pendingMentions.push({ seq: entry.seq, agent: entry.agent, kind: entry.kind, text: entry.text, ts: entry.ts });
          if (live.pendingMentions.length > 50) live.pendingMentions.shift();
          return true;
        });
        if (queued) queuedAgents.push(member.name);
      } else if (member.state === "waiting" || member.state === "stopped") {
        try {
          const bySeq = new Map((member.pendingMentions ?? []).map((m) => [m.seq, m]));
          bySeq.set(entry.seq, { seq: entry.seq, agent: entry.agent, kind: entry.kind, text: entry.text, ts: entry.ts });
          const res = await deliverWakeupToWorker(ctx, member, [...bySeq.values()].sort((a, b) => a.seq - b.seq), ctx.board.getHeadSeq());
          if (res.woke) wokeAgents.push(member.name);
          else if (res.queued) queuedAgents.push(member.name);
        } catch (err) {
          // 单个成员唤醒异常不得中断同条消息中其他目标成员的广播唤醒
          console.warn("[swarm] wakeup delivery failed:", {
            worker: member.name,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }
    if (wokeAgents.length > 0) emitUpdate(ctx);
    return { ok: true, swarmId: ctx.swarmId, message: entry, wokeAgents, queuedAgents };
  }

  async function swarmWait({
    swarmId = "default",
    agent = "coordinator",
    since = 0,
    mentionsOnly = true,
    block = false,
    wakeOnAllIdle = false,
    timeoutMs = 60_000,
    signal
  } = {}) {
    const ctx = getContext(swarmId);
    const caller = String(agent ?? "coordinator").trim() || "coordinator";
    const member = ctx.store.getMember(caller);
    const minSeq = Number.isInteger(Number(since)) && Number(since) >= 0 ? Number(since) : 0;
    const initial = ctx.board.collectUnread({ agent: caller, group: member?.group, since: minSeq, mentionsOnly });
    if (initial.matched.length > 0) {
      if (member) {
        const wasWaiting = member.state === "waiting";
        ctx.store.mutateRoster((r) => {
          const live = r.members[caller];
          if (!live) return { skipSave: true };
          live.lastReadSeq = Math.max(live.lastReadSeq ?? 0, initial.head);
          live.pendingMentions = (live.pendingMentions ?? []).filter((m) => m.seq > initial.head);
          if (live.state === "waiting") {
            live.state = "working";
            live.waitSince = null;
          }
        });
        if (wasWaiting) emitUpdate(ctx);
      }
      return { ok: true, swarmId: ctx.swarmId, woke: true, waiting: false, messages: initial.matched, head: initial.head };
    }
    if (member && caller !== "coordinator") {
      ctx.store.setMemberState(caller, "waiting", { waitSince: minSeq, mentionsOnly: Boolean(mentionsOnly), pendingMentions: [] });
      emitUpdate(ctx);
      void triggerReadyDependentWorkers(ctx);
      notifyAllIdleWaiters(ctx);
    }
    if (!block) {
      return { ok: true, swarmId: ctx.swarmId, woke: false, waiting: true, waitSince: minSeq, mentionsOnly: Boolean(mentionsOnly), messages: [], head: initial.head };
    }
    if (wakeOnAllIdle && areAllWorkersIdle(ctx)) {
      return {
        ok: true,
        swarmId: ctx.swarmId,
        woke: true,
        allIdle: true,
        waiting: false,
        messages: [],
        head: initial.head,
        workerStates: snapshotWorkerStates(ctx)
      };
    }

    let res;
    if (wakeOnAllIdle) {
      const waitAbort = new AbortController();
      const relayAbort = () => waitAbort.abort();
      signal?.addEventListener("abort", relayAbort, { once: true });
      let idleTriggered = false;
      const idlePromise = new Promise((resolve) => {
        const onIdle = () => {
          idleTriggered = true;
          waitAbort.abort();
          const latestUnread = ctx.board.collectUnread({ agent: caller, group: member?.group, since: minSeq, mentionsOnly });
          resolve({
            ok: true,
            swarmId: ctx.swarmId,
            woke: true,
            allIdle: true,
            waiting: false,
            messages: latestUnread.matched,
            head: latestUnread.head,
            workerStates: snapshotWorkerStates(ctx)
          });
        };
        ctx.idleWaiters.add(onIdle);
        if (areAllWorkersIdle(ctx)) {
          ctx.idleWaiters.delete(onIdle);
          onIdle();
        }
        waitAbort.signal.addEventListener("abort", () => ctx.idleWaiters.delete(onIdle), { once: true });
      });
      try {
        const msgPromise = ctx.board.waitForMessage({
          agent: caller,
          group: member?.group,
          since: minSeq,
          mentionsOnly,
          timeoutMs,
          signal: waitAbort.signal
        });
        res = await Promise.race([
          msgPromise.then((r) => {
            if (!idleTriggered) waitAbort.abort();
            return r;
          }),
          idlePromise
        ]);
      } finally {
        signal?.removeEventListener("abort", relayAbort);
      }
    } else {
      res = await ctx.board.waitForMessage({ agent: caller, group: member?.group, since: minSeq, mentionsOnly, timeoutMs, signal });
    }

    const latest = caller !== "coordinator" ? ctx.store.getMember(caller) : null;
    if (latest && res.woke && latest.state === "waiting") {
      ctx.store.setMemberState(caller, "working", {
        waitSince: null,
        lastReadSeq: res.head,
        pendingMentions: (latest.pendingMentions ?? []).filter((m) => m.seq > res.head)
      });
      emitUpdate(ctx);
    }
    return res;
  }

  async function switchModel({ swarmId = "default", callerAgent = "coordinator", name, model, reason = "", notify = true } = {}) {
    const ctx = getContext(swarmId);
    const targetName = String(name || callerAgent || "coordinator").trim();
    const modelSpec = parseModelSpec(model, modelCatalogLoader());
    if (!modelSpec) throw new Error("model is required for swarm model switch");

    if (targetName === "coordinator") {
      if (callerAgent !== "coordinator") {
        throw new Error("Permission denied: only coordinator may switch coordinator model");
      }
      const coord = ctx.store.setCoordinatorContext({ model: { provider: modelSpec.provider, modelId: modelSpec.modelId } });
      if (coord.sessionId && sessions.listManagedSessions({ sessionId: coord.sessionId }).length > 0) {
        await sessions.setManagedSessionModel({ sessionId: coord.sessionId, provider: modelSpec.provider, modelId: modelSpec.modelId });
      }
      emitUpdate(ctx);
      return { ok: true, swarmId: ctx.swarmId, name: "coordinator", selfSwitch: true, model: modelSpec };
    }

    const member = ctx.store.getMember(targetName);
    if (!member) throw new Error(`Unknown swarm worker: "${targetName}"`);
    if (callerAgent !== "coordinator" && member.parent !== callerAgent && targetName !== callerAgent) {
      throw new Error(`Permission denied: "${callerAgent}" may only switch models for itself or its own helpers`);
    }
    if (member.state === "killed") throw new Error(`Cannot switch model for killed worker "${targetName}"`);
    if (member.state === "working" && targetName !== callerAgent) {
      throw new Error(`Worker "${targetName}" is currently working; wait until it enters waiting state before switching model`);
    }

    if (member.pendingStart || !member.sessionId) {
      const nextModel = { provider: modelSpec.provider, modelId: modelSpec.modelId };
      ctx.store.mutateRoster((r) => {
        if (!r.members[targetName]) return { skipSave: true };
        r.members[targetName].model = nextModel;
        r.members[targetName].modelLabel = modelSpec.modelLabel;
      });
      return { ok: true, swarmId: ctx.swarmId, name: targetName, model: modelSpec, overview: compactOverviewForTool(emitUpdate(ctx)) };
    }

    const managed = syncMemberMetadata(ctx, member);
    const nextModel = { provider: modelSpec.provider, modelId: modelSpec.modelId };
    if (!managed || member.state === "stopped") await ensureWorkerSession(ctx, member, nextModel);
    else await sessions.setManagedSessionModel({ sessionId: member.sessionId, ...nextModel });
    ctx.store.mutateRoster((r) => {
      if (!r.members[targetName]) return { skipSave: true };
      r.members[targetName].model = nextModel;
      r.members[targetName].modelLabel = modelSpec.modelLabel;
    });

    if (notify && targetName !== callerAgent) {
      const note = reason ? ` (reason: ${reason})` : "";
      ctx.store.setMemberState(targetName, "working", {
        waitSince: null,
        completed: false,
        completedSeq: null,
        completedAt: null,
        worktreeMerged: false,
        worktreeMergedHeadSha: null
      });
      beginWorkerTurn(member);
      await sessions.promptManagedSession({
        sessionId: member.sessionId,
        message: `[Model Switched] Your model has been switched in-place to ${modelSpec.modelLabel}${note} while keeping full conversation history. Resume any unfinished work now.`
      });
    }
    return { ok: true, swarmId: ctx.swarmId, name: targetName, model: modelSpec, overview: compactOverviewForTool(emitUpdate(ctx)) };
  }

  async function killWorker({ swarmId = "default", callerAgent = "coordinator", name, force = false } = {}) {
    const ctx = getContext(swarmId);
    const targetName = String(name ?? "").trim();
    if (!targetName || targetName === "coordinator") throw new Error("Cannot kill coordinator; specify a worker name");
    const member = ctx.store.getMember(targetName);
    if (!member) throw new Error(`Unknown swarm worker: "${targetName}"`);
    if (callerAgent !== "coordinator" && member.parent !== callerAgent) {
      throw new Error(`Permission denied: "${callerAgent}" may only kill helpers it spawned`);
    }
    if (member.state === "killed") return { ok: true, alreadyKilled: true, name: targetName, swarmId: ctx.swarmId };

    const killGuard = await assertMemberKillableWorktree(resolvedRoot, member, { force, execImpl: gitImpl });
    if (member.sessionId) {
      await sessions.stopManagedSession({ sessionId: member.sessionId });
      sessionToMember.delete(member.sessionId);
      workerTurnState.delete(member.sessionId);
    }
    if (member.workspaceMode === "worktree" && member.worktreeId) {
      const forceDelBranch = Boolean(force || killGuard?.mergedShaMatches);
      await cleanupSwarmWorktree({
        projectRoot: resolvedRoot,
        worktreeId: member.worktreeId,
        branch: member.worktreeBranch,
        deleteBranch: true,
        forceDeleteBranch: forceDelBranch,
        execImpl: gitImpl
      });
    }
    const preserveCompleted = member.completed === true || member.worktreeMerged === true;
    ctx.store.setMemberState(targetName, "killed", {
      killedAt: new Date().toISOString(),
      pendingStart: false,
      waitSince: null,
      pendingMentions: [],
      completed: preserveCompleted
    });
    if (!preserveCompleted) {
      cascadeStopPendingDependents(ctx, targetName, "dependency_killed", "was killed before completing");
    }
    await triggerReadyDependentWorkers(ctx);
    notifyAllIdleWaiters(ctx);
    return { ok: true, killed: true, name: targetName, swarmId: ctx.swarmId, overview: compactOverviewForTool(emitUpdate(ctx)) };
  }

  async function attachConflictReport(ctx, member, targetBranch, autoCommit, res, notifyOnConflict) {
    const fileDetails = res?.conflictDetails ?? res?.fileDetails ?? (
      await inspectSwarmWorktreeConflicts({
        projectRoot: resolvedRoot, worktreeId: member.worktreeId, worktreePath: member.worktreePath,
        branch: member.worktreeBranch, targetBranch, autoCommit, execImpl: gitImpl
      }).catch(() => null)
    )?.fileDetails ?? [];
    const report = buildSwarmConflictReport({
      swarmId: ctx.swarmId, workerName: member.name,
      targetBranch: res?.targetBranch ?? targetBranch ?? "HEAD", sourceBranch: res?.sourceBranch ?? member.worktreeBranch,
      conflictInspection: { hasConflicts: true, conflictedFiles: res?.conflictedFiles ?? [], fileDetails },
      peerWorkers: ctx.store.listWorkers({ includeKilled: false })
    });
    if (notifyOnConflict && report.resolutionPrompt) {
      await postMessage({ swarmId: ctx.swarmId, agent: "coordinator", text: report.resolutionPrompt });
    }
    return report;
  }

  return {
    projectRoot: resolvedRoot,
    add,
    postMessage,
    readBoard: ({ swarmId = "default", since, seqs, limit } = {}) => getContext(swarmId).board.readBoard({ since, seqs, limit }),
    swarmWait,
    switchModel,
    killWorker,
    setTitle: async ({ swarmId = "default", callerAgent = "coordinator", title, plan } = {}) => {
      if (callerAgent !== "coordinator") throw new Error("Only coordinator may update swarm title or plan");
      const ctx = getContext(swarmId);
      return { ok: true, swarmId: ctx.swarmId, ...ctx.store.updateTitleAndPlan({ title, plan }), overview: compactOverviewForTool(emitUpdate(ctx)) };
    },
    worktreeDiff: async ({ swarmId = "default", name } = {}) => {
      const ctx = getContext(swarmId);
      const member = requireWorktreeMember(ctx.store, name);
      const diff = await diffSwarmWorktree({ projectRoot: resolvedRoot, worktreeId: member.worktreeId, worktreePath: member.worktreePath, execImpl: gitImpl });
      return { ...diff, ...audit(ctx, member, diff.files.map(f => f.path)), swarmId: ctx.swarmId, workerName: member.name };
    },
    worktreeConflicts: async ({ swarmId = "default", name, targetBranch, autoCommit = true } = {}) => {
      const ctx = getContext(swarmId);
      const member = requireWorktreeMember(ctx.store, name);
      const inspection = await inspectSwarmWorktreeConflicts({
        projectRoot: resolvedRoot, worktreeId: member.worktreeId, worktreePath: member.worktreePath,
        branch: member.worktreeBranch, targetBranch, autoCommit, execImpl: gitImpl
      });
      const conflictReport = buildSwarmConflictReport({
        swarmId: ctx.swarmId, workerName: member.name,
        targetBranch: inspection.targetBranch, sourceBranch: inspection.sourceBranch ?? member.worktreeBranch,
        conflictInspection: inspection, peerWorkers: ctx.store.listWorkers({ includeKilled: false })
      });
      return { ok: true, ...inspection, conflictReport, swarmId: ctx.swarmId, workerName: member.name };
    },
    worktreeSync: async ({ swarmId = "default", name, targetBranch, strategy = "rebase", autoCommit = true, commitMessage, notifyOnConflict = false } = {}) => {
      const ctx = getContext(swarmId);
      const member = requireWorktreeMember(ctx.store, name);
      const res = await syncSwarmWorktree({
        projectRoot: resolvedRoot, worktreeId: member.worktreeId, worktreePath: member.worktreePath,
        branch: member.worktreeBranch, targetBranch, strategy, autoCommit, commitMessage, execImpl: gitImpl
      });
      const conflictReport = res.conflicted ? await attachConflictReport(ctx, member, targetBranch, autoCommit, res, notifyOnConflict) : null;
      if (res.synced) emitUpdate(ctx);
      return { ...res, ...(conflictReport ? { conflictReport } : {}), swarmId: ctx.swarmId, workerName: member.name };
    },
    worktreeMerge: async ({
      swarmId = "default",
      name,
      targetBranch,
      mode = "merge",
      dryRun = false,
      autoCommit = true,
      commitMessage,
      beforeMerge,
      enforceOwnership = false,
      verifyCommands,
      verifyTimeoutMs,
      notifyOnConflict = false
    } = {}) => {
      const ctx = getContext(swarmId);
      const member = requireWorktreeMember(ctx.store, name);
      const checked = member.ownedPaths?.length ? audit(ctx, member, await listSwarmWorktreeChangedFiles({
        projectRoot: resolvedRoot, worktreePath: member.worktreePath, execImpl: gitImpl
      })) : {};
      if (
        enforceOwnership &&
        !dryRun &&
        ((checked.outOfBoundsFiles?.length ?? 0) > 0 || (checked.peerConflictFiles?.length ?? 0) > 0)
      ) {
        const err = new Error(
          `Ownership enforcement blocked merge for @${member.name}: ${(checked.warnings ?? []).join("; ")}`
        );
        err.statusCode = 409;
        err.code = "EOWNERSHIPVIOLATION";
        err.conflicts = checked.warnings ?? [];
        throw err;
      }
      const res = await mergeSwarmWorktree({
        projectRoot: resolvedRoot,
        worktreeId: member.worktreeId,
        worktreePath: member.worktreePath,
        branch: member.worktreeBranch,
        targetBranch,
        mode,
        dryRun,
        autoCommit,
        commitMessage,
        beforeMerge,
        verifyCommands,
        verifyTimeoutMs,
        execImpl: gitImpl
      });
      const conflictReport = res.conflicted ? await attachConflictReport(ctx, member, targetBranch, autoCommit, res, notifyOnConflict) : null;
      if (res.merged) {
        ctx.store.mutateRoster((r) => {
          const live = r.members[member.name];
          if (!live) return { skipSave: true };
          live.worktreeMerged = true;
          live.worktreeMergedHeadSha = res.worktreeHeadSha ?? null;
        });
        emitUpdate(ctx);
        void triggerReadyDependentWorkers(ctx);
      }
      return { ...res, ...checked, ...(conflictReport ? { conflictReport } : {}), swarmId: ctx.swarmId, workerName: member.name };
    },
    listModels: () => listCatalogModels(modelCatalogLoader()),
    hasSwarm: (rawSwarmId = "default") => {
      const id = sanitizeSwarmId(rawSwarmId);
      if (contexts.has(id)) return true;
      const swarmDir = resolveSwarmDir(resolvedRoot, id);
      return fs.existsSync(path.join(swarmDir, "roster.json")) || fs.existsSync(path.join(swarmDir, "board.jsonl"));
    },
    getOverview, getStatusWithOwnershipAudit,
    listSwarms: () => {
      for (const id of listSwarmIds(resolvedRoot)) getContext(id);
      return [...contexts.keys()].map((id) => getOverview(id));
    },
    recordUsage,
    handleSessionEvent(rawEvent) {
      const ref = sessionToMember.get(rawEvent?.sessionId);
      if (!ref) return;
      if (rawEvent.type === "error") {
        const turn = ensureWorkerTurnState(rawEvent.sessionId);
        turn.lastError = String(rawEvent.message || "worker error");
        return;
      }
      if (rawEvent.type === "message_end" && rawEvent.aborted === true) {
        ensureWorkerTurnState(rawEvent.sessionId).aborted = true;
        return;
      }
      if (rawEvent.type === "text_delta" && typeof rawEvent.delta === "string") {
        const turn = ensureWorkerTurnState(rawEvent.sessionId);
        turn.lastTextTail = `${turn.lastTextTail}${rawEvent.delta}`.slice(-240);
        return;
      }
      if (rawEvent.type !== "status" || rawEvent.isRunning !== false) return;

      const ctx = getContext(ref.swarmId);
      const member = ctx.store.getMember(ref.name);
      if (!member || member.state === "killed" || member.state === "stopped") return;
      syncMemberMetadata(ctx, member);
      const latest = ctx.store.getMember(ref.name);
      if (!latest || latest.state === "killed" || latest.state === "stopped") return;
      if (!latest.workerCostBrakeTriggered && (latest.pendingMentions ?? []).length > 0) {
        void deliverWakeupToWorker(ctx, latest, [...latest.pendingMentions], ctx.board.getHeadSeq()).catch((err) => {
          console.warn("[swarm] deferred wakeup delivery failed:", err instanceof Error ? err.message : String(err));
        });
        return;
      }
      if (latest.state !== "working") return;

      const turn = workerTurnState.get(rawEvent.sessionId);
      const postedDuringTurn = (latest.lastPostedSeq ?? 0) > (turn?.lastPostedSeqBefore ?? 0);
      const parent = latest.parent || "coordinator";

      // 仅对 stream_stalled 尝试自动续跑 1 次，避免瞬态 0-token 假死直接中断任务
      if (!postedDuringTurn && turn?.lastError && /stream_stalled/i.test(turn.lastError) && (turn.stallRecoveryCount ?? 0) < 1) {
        const stallErr = turn.lastError;
        turn.stallRecoveryCount += 1;
        turn.lastError = null;
        turn.aborted = false;
        turn.lastTextTail = "";
        turn.lastPostedSeqBefore = latest.lastPostedSeq ?? 0;
        void Promise.resolve(
          sessions.promptManagedSession({
            sessionId: latest.sessionId,
            message: `[Swarm Auto-Recovery] Your previous model request stalled (${stallErr}). Your existing files and conversation history are intact — continue from where you left off (do NOT redo completed edits) and report completion to @${parent} via post_message.`
          })
        ).catch((err) => {
          const current = ctx.store.getMember(latest.name);
          if (!current || current.state === "killed" || current.state === "stopped") return;
          ctx.store.setMemberState(latest.name, "waiting", {
            waitSince: current.waitSince ?? ctx.board.getHeadSeq(),
            mentionsOnly: current.mentionsOnly ?? true
          });
          emitUpdate(ctx);
          const reason = err instanceof Error ? err.message : stallErr;
          postSystemParentNotice(
            ctx,
            current,
            `@${parent} [worker-interrupted] @${current.name} stopped without posting to the board (${reason}). Wake @${current.name} via post_message to resume, or inspect its worktree diff.`
          );
        });
        return;
      }

      ctx.store.setMemberState(latest.name, "waiting", {
        waitSince: latest.waitSince ?? ctx.board.getHeadSeq(),
        mentionsOnly: latest.mentionsOnly ?? true
      });
      emitUpdate(ctx);

      if (!postedDuringTurn) {
        if (turn?.lastError || turn?.aborted) {
          postSystemParentNotice(
            ctx,
            latest,
            `@${parent} [worker-interrupted] @${latest.name} stopped without posting to the board (${turn.lastError || "request aborted"}). Wake @${latest.name} via post_message to resume, or inspect its worktree diff.`
          );
        } else {
          const snippet = String(turn?.lastTextTail || "").replace(/\s+/g, " ").trim().slice(0, 140);
          postSystemParentNotice(
            ctx,
            latest,
            `@${parent} [worker-idle] @${latest.name} finished its turn without calling post_message${snippet ? ` (last reply: "${snippet}")` : ""}. Check its worktree diff or follow up via post_message.`
          );
        }
      }
      void triggerReadyDependentWorkers(ctx).finally(() => notifyAllIdleWaiters(ctx));
    },
    handleSessionExit(sessionId, info = {}) {
      workerTurnState.delete(sessionId);
      const ref = sessionToMember.get(sessionId);
      if (ref) {
        const ctx = getContext(ref.swarmId);
        const member = ctx.store.getMember(ref.name);
        if (member && member.state !== "killed" && !(member.state === "stopped" && info?.reason === "stopped")) {
          const wasWorking = member.state === "working";
          const reason =
            info?.reason === "stopped"
              ? "stopped"
              : info?.code !== undefined && info?.code !== null
                ? `exit code ${info.code}`
                : "exited";
          ctx.store.setMemberState(member.name, "stopped", {
            stoppedReason: reason,
            waitSince: null,
            ...(wasWorking && info?.reason !== "stopped" ? { completed: false } : {})
          });
          emitUpdate(ctx);
          if (wasWorking && info?.reason !== "stopped") {
            const parent = member.parent || "coordinator";
            postSystemParentNotice(
              ctx,
              member,
              `@${parent} [worker-exited] @${member.name} process exited unexpectedly (${reason}).`
            );
          }
          void triggerReadyDependentWorkers(ctx).finally(() => notifyAllIdleWaiters(ctx));
        }
      }

      // 若退出的会话是某 Swarm 的协调方，取消等待并回收仍在运行的 Worker 进程
      for (const ctx of contexts.values()) {
        const roster = ctx.store.getRoster();
        if (roster.coordinatorSessionId !== sessionId) continue;
        syncCoordinatorMetadata(ctx);
        ctx.store.setMemberState("coordinator", "stopped", {
          stoppedReason: "coordinator_exited",
          waitSince: null
        });
        ctx.board.cancelAllWaiters();
        for (const w of ctx.store.listWorkers({ includeKilled: false })) {
          ctx.store.setMemberState(w.name, "stopped", {
            stoppedReason: "coordinator_exited",
            pendingStart: false,
            waitSince: null
          });
          if (w.sessionId) {
            void sessions.stopManagedSession({ sessionId: w.sessionId }).catch(() => {});
          }
        }
        ctx.store.mutateRoster((r) => {
          if (r.status === "stopped") return { skipSave: true };
          r.status = "stopped";
        });
        emitUpdate(ctx);
        notifyAllIdleWaiters(ctx);
      }
    },
    async dispose() {
      workerTurnState.clear();
      for (const ctx of contexts.values()) {
        ctx.board.cancelAllWaiters();
        ctx.idleWaiters?.clear();
      }
    }
  };
}
