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
  diffSwarmWorktree, mergeSwarmWorktree, requireWorktreeMember
} from "./worktree-ops.mjs";

const VALID_WORKSPACES = new Set(["inherit", "worktree"]);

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
        parentMember.pendingMentions.push({ seq: msg.seq, agent: msg.agent, kind: msg.kind, text: msg.text, ts: msg.ts });
        if (parentMember.pendingMentions.length > 50) parentMember.pendingMentions.shift();
        ctx.store.saveRoster();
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
      ctx = { swarmId, board, store };
      contexts.set(swarmId, ctx);
    }
    return ctx;
  }

  function getOverview(swarmId = "default") {
    const ctx = getContext(swarmId);
    const boardRes = ctx.board.readBoard({ limit: 50 });
    return ctx.store.buildOverview({ headSeq: boardRes.head, recentBoard: boardRes.messages });
  }

  const compactOverviewForTool = (overview) => {
    if (!overview || typeof overview !== "object") return overview;
    const board = Array.isArray(overview.recentBoard) ? overview.recentBoard : [];
    const recentBoard = board.slice(-10).map((msg) => {
      if (!msg || typeof msg !== "object" || typeof msg.text !== "string" || msg.text.length <= 400) {
        return msg;
      }
      return { ...msg, text: `${msg.text.slice(0, 400)}…` };
    });
    return { ...overview, recentBoard };
  };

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
    const traceId = String(traceContext?.traceId ?? process.env.EQUAXIS_TRACE_ID ?? "").trim();
    const parentSpanId = String(
      traceContext?.spanId ?? traceContext?.parentSpanId ?? process.env.EQUAXIS_SPAN_ID ?? ""
    ).trim();
    return {
      EQUAXIS_SWARM_ID: ctx.swarmId,
      EQUAXIS_SWARM_AGENT: member.name,
      EQUAXIS_SWARM_PARENT: member.parent ?? "coordinator",
      EQUAXIS_SWARM_DEPTH: String(member.depth),
      EQUAXIS_SWARM_PROJECT_ROOT: resolvedRoot,
      ...(hubStateDir ? { EQUAXIS_HUB_STATE_DIR: hubStateDir } : {}),
      ...(traceId ? { EQUAXIS_TRACE_ID: traceId } : {}),
      ...(parentSpanId ? { EQUAXIS_PARENT_SPAN_ID: parentSpanId } : {})
    };
  }

  async function ensureWorkerSession(ctx, member, modelOverride, traceContext) {
    const model = modelOverride ?? member.model;
    return await sessions.ensureManagedSession({
      sessionId: member.sessionId,
      cwd: member.cwd,
      ...(member.sessionFile ? { sessionFile: member.sessionFile } : {}),
      permissionMode: member.permissionMode ?? "default",
      ...(model ? { model } : {}),
      env: buildWorkerEnv(ctx, member, traceContext)
    });
  }

  function syncMemberMetadata(ctx, member) {
    const live = ctx.store.getMember(member.name);
    if (!live) return null;
    const managed = sessions.listManagedSessions({ sessionId: live.sessionId })[0];
    if (managed?.sessionFile && managed.sessionFile !== live.sessionFile) {
      live.sessionFile = managed.sessionFile;
      ctx.store.saveRoster();
    }
    const diskCost = readSessionFileCostUsd(live.sessionFile);
    if (diskCost > (live.costUsd ?? 0)) {
      recordUsage({ swarmId: ctx.swarmId, agent: live.name, costUsd: diskCost - (live.costUsd ?? 0) });
    }
    return managed;
  }

  async function enforceCostBrake(ctx) {
    const roster = ctx.store.getRoster();
    if (!roster.costBrakeTriggered) return;
    for (const w of ctx.store.listWorkers({ includeKilled: false })) {
      if (w.state === "working") {
        await sessions.abortManagedSession({ sessionId: w.sessionId }).catch(() => null);
        ctx.store.setMemberState(w.name, "stopped", { stoppedReason: "cost_brake", waitSince: null });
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
  }

  function recordUsage({ swarmId = "default", agent = "coordinator", costUsd = 0 } = {}) {
    const ctx = getContext(swarmId);
    const prevTriggered = ctx.store.getRoster().costBrakeTriggered;
    const res = ctx.store.addMemberCost(agent, costUsd);
    if (!prevTriggered && res.triggered) void enforceCostBrake(ctx);
    return res;
  }

  async function deliverWakeupToWorker(ctx, member, messages, headSeq) {
    if (ctx.store.getRoster().costBrakeTriggered) {
      throw new Error(`Swarm "${ctx.swarmId}" cost brake active; cannot wake @${member.name}`);
    }
    const wakeKey = `${ctx.swarmId}:${member.name}`;
    const queueIntoMember = (targetName, incoming) => {
      const fresh = ctx.store.getMember(targetName);
      if (!fresh) return;
      const seen = new Set((fresh.pendingMentions ?? []).map((m) => m.seq));
      for (const m of incoming) {
        if (!seen.has(m.seq)) {
          fresh.pendingMentions.push(m);
          seen.add(m.seq);
        }
      }
      if (fresh.pendingMentions.length > 50) {
        fresh.pendingMentions = fresh.pendingMentions.slice(-50);
      }
      ctx.store.saveRoster();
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
      const mergedMap = new Map();
      for (const m of freshAfterEnsure.pendingMentions ?? []) mergedMap.set(m.seq, m);
      for (const m of messages) mergedMap.set(m.seq, m);
      const mergedMessages = [...mergedMap.values()].sort((a, b) => a.seq - b.seq);
      const effectiveHead = Math.max(headSeq ?? 0, ctx.board.getHeadSeq(), freshAfterEnsure.lastReadSeq ?? 0);
      pendingWakeupRecheck.delete(wakeKey);

      const updated = ctx.store.setMemberState(member.name, "working", {
        waitSince: null,
        stoppedReason: null,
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
    sessionToMember.delete(sessionId);
    workerTurnState.delete(sessionId);
    try {
      await sessions.stopManagedSession({ sessionId });
    } catch {
      // catch-ok: 回滚阶段停止失败子进程不得掩盖根因异常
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

      phase = "persist_member";
      const member = ctx.store.upsertMember({
        _allowRecreate: true,
        ...createMemberRecord({
          name: spec.name, role: nextDepth > 1 ? "helper" : "worker", parent: callerAgent, depth: nextDepth,
          group: spec.group, state: "working", sessionId, sessionFile: forkedSessionFile,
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

  async function add(params = {}) {
    const ctx = getContext(params.swarmId);
    const callerAgent = String(params.callerAgent ?? "coordinator").trim() || "coordinator";
    ctx.store.setCoordinatorContext({
      sessionId: params.callerSessionId,
      sessionFile: params.callerSessionFile,
      model: parseModelSpec(params.callerModel, modelCatalogLoader()),
      permissionMode: params.callerPermissionMode
    });
    const roster = ctx.store.getRoster();
    if (roster.costBrakeTriggered) throw new Error(`Swarm "${ctx.swarmId}" cost brake triggered; cannot add workers`);
    if (typeof params.maxCostUsd === "number" && params.maxCostUsd > 0) ctx.store.setMaxCostUsd(params.maxCostUsd);

    const parentMember = ctx.store.getMember(callerAgent);
    if (!parentMember || parentMember.state === "killed") throw new Error(`Caller "${callerAgent}" is not an active swarm member`);
    const nextDepth = (parentMember.depth ?? 0) + 1;
    if (nextDepth > roster.maxDepth) throw new Error(`Swarm nesting depth limit exceeded (depth=${nextDepth}, maxDepth=${roster.maxDepth})`);

    const workspaceMode = params.workspace ?? "inherit";
    if (!VALID_WORKSPACES.has(workspaceMode)) throw new Error(`Invalid workspace "${String(workspaceMode)}": expected "inherit" or "worktree"`);

    const specs = expandWorkerSpecs({ name: params.name, brief: params.brief, n: params.n, tasks: params.tasks });
    if (ctx.store.activeWorkerCount() + specs.length > roster.maxWorkers) throw new Error(`Swarm worker limit exceeded (maxWorkers=${roster.maxWorkers})`);
    for (const spec of specs) {
      const existing = ctx.store.getMember(spec.name);
      if (existing && existing.state !== "killed") throw new Error(`Swarm worker already exists: "${spec.name}" (state=${existing.state})`);
    }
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
    const added = [];
    const rollbackRecords = [];
    try {
      for (const spec of specs) {
        const res = await spawnOneWorker(ctx, spec, {
          callerAgent,
          nextDepth,
          workspaceMode,
          modelSpec,
          sourceSessionFile,
          inheritedMode,
          traceContext
        });
        added.push(res.member);
        rollbackRecords.push(res.rollbackRecord);
      }
      return { ok: true, swarmId: ctx.swarmId, added, overview: compactOverviewForTool(emitUpdate(ctx)) };
    } catch (err) {
      for (const rec of rollbackRecords.reverse()) {
        await rollbackSpawnArtifacts(ctx, rec);
      }
      throw err;
    }
  }

  async function postMessage({ swarmId = "default", agent = "coordinator", text, kind = "post" } = {}) {
    const ctx = getContext(swarmId);
    const sender = String(agent ?? "coordinator").trim() || "coordinator";
    const entry = ctx.board.appendMessage({ agent: sender, text, kind });
    const senderMember = ctx.store.getMember(sender);
    if (senderMember) {
      senderMember.lastPostedSeq = entry.seq;
      senderMember.lastReadSeq = Math.max(senderMember.lastReadSeq ?? 0, entry.seq);
      ctx.store.saveRoster();
    }
    emitBoardMsg(ctx, entry);

    const wokeAgents = [];
    const queuedAgents = [];
    for (const member of ctx.store.listWorkers({ includeKilled: false })) {
      const mentioned = entry.mentions.includes("all") || entry.mentions.includes(member.name) || Boolean(member.group && entry.mentions.includes(member.group));
      const listeningAll = member.state === "waiting" && member.mentionsOnly === false;
      if (member.name === sender || (!mentioned && !listeningAll)) continue;

      if (member.state === "working") {
        const live = ctx.store.getMember(member.name);
        if (live) {
          live.pendingMentions.push({ seq: entry.seq, agent: entry.agent, kind: entry.kind, text: entry.text, ts: entry.ts });
          if (live.pendingMentions.length > 50) live.pendingMentions.shift();
          ctx.store.saveRoster();
          queuedAgents.push(member.name);
        }
      } else if (member.state === "waiting" || member.state === "stopped") {
        try {
          const bySeq = new Map((member.pendingMentions ?? []).map((m) => [m.seq, m]));
          bySeq.set(entry.seq, { seq: entry.seq, agent: entry.agent, kind: entry.kind, text: entry.text, ts: entry.ts });
          const res = await deliverWakeupToWorker(ctx, member, [...bySeq.values()].sort((a, b) => a.seq - b.seq), ctx.board.getHeadSeq());
          if (res.woke) wokeAgents.push(member.name);
          else if (res.queued) queuedAgents.push(member.name);
        } catch (err) {
          // 单个成员唤醒异常不得中断同条消息中其他目标成员的广播唤醒
          console.warn(
            `[swarm] wakeup delivery failed for @${member.name}:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }
    if (wokeAgents.length > 0) emitUpdate(ctx);
    return { ok: true, swarmId: ctx.swarmId, message: entry, wokeAgents, queuedAgents };
  }

  async function swarmWait({ swarmId = "default", agent = "coordinator", since = 0, mentionsOnly = true, block = false, timeoutMs = 60_000, signal } = {}) {
    const ctx = getContext(swarmId);
    const caller = String(agent ?? "coordinator").trim() || "coordinator";
    const member = ctx.store.getMember(caller);
    const minSeq = Number.isInteger(Number(since)) && Number(since) >= 0 ? Number(since) : 0;
    const initial = ctx.board.collectUnread({ agent: caller, group: member?.group, since: minSeq, mentionsOnly });
    if (initial.matched.length > 0) {
      if (member) {
        member.lastReadSeq = Math.max(member.lastReadSeq ?? 0, initial.head);
        member.pendingMentions = (member.pendingMentions ?? []).filter((m) => m.seq > initial.head);
        if (member.state === "waiting") {
          ctx.store.setMemberState(caller, "working", { waitSince: null });
          emitUpdate(ctx);
        } else ctx.store.saveRoster();
      }
      return { ok: true, swarmId: ctx.swarmId, woke: true, waiting: false, messages: initial.matched, head: initial.head };
    }
    if (member && caller !== "coordinator") {
      ctx.store.setMemberState(caller, "waiting", { waitSince: minSeq, mentionsOnly: Boolean(mentionsOnly), pendingMentions: [] });
      emitUpdate(ctx);
    }
    if (!block) {
      return { ok: true, swarmId: ctx.swarmId, woke: false, waiting: true, waitSince: minSeq, mentionsOnly: Boolean(mentionsOnly), messages: [], head: initial.head };
    }
    const res = await ctx.board.waitForMessage({ agent: caller, group: member?.group, since: minSeq, mentionsOnly, timeoutMs, signal });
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

    const managed = syncMemberMetadata(ctx, member);
    const nextModel = { provider: modelSpec.provider, modelId: modelSpec.modelId };
    if (!managed || member.state === "stopped") await ensureWorkerSession(ctx, member, nextModel);
    else await sessions.setManagedSessionModel({ sessionId: member.sessionId, ...nextModel });
    member.model = nextModel;
    member.modelLabel = modelSpec.modelLabel;
    ctx.store.saveRoster();

    if (notify && targetName !== callerAgent) {
      const note = reason ? ` (reason: ${reason})` : "";
      ctx.store.setMemberState(targetName, "working", { waitSince: null });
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

    await assertMemberKillableWorktree(resolvedRoot, member, { force, execImpl: gitImpl });
    await sessions.stopManagedSession({ sessionId: member.sessionId });
    sessionToMember.delete(member.sessionId);
    workerTurnState.delete(member.sessionId);
    if (member.workspaceMode === "worktree" && member.worktreeId) {
      await cleanupSwarmWorktree({ projectRoot: resolvedRoot, worktreeId: member.worktreeId, branch: member.worktreeBranch, deleteBranch: Boolean(force || member.worktreeMerged), execImpl: gitImpl });
    }
    ctx.store.setMemberState(targetName, "killed", { killedAt: new Date().toISOString(), waitSince: null, pendingMentions: [] });
    return { ok: true, killed: true, name: targetName, swarmId: ctx.swarmId, overview: compactOverviewForTool(emitUpdate(ctx)) };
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
      return { ...diff, swarmId: ctx.swarmId, workerName: member.name };
    },
    worktreeMerge: async ({ swarmId = "default", name, targetBranch, mode = "merge", dryRun = false, autoCommit = true, commitMessage, beforeMerge } = {}) => {
      const ctx = getContext(swarmId);
      const member = requireWorktreeMember(ctx.store, name);
      const res = await mergeSwarmWorktree({ projectRoot: resolvedRoot, worktreeId: member.worktreeId, worktreePath: member.worktreePath, branch: member.worktreeBranch, targetBranch, mode, dryRun, autoCommit, commitMessage, beforeMerge, execImpl: gitImpl });
      if (res.merged) {
        member.worktreeMerged = true;
        ctx.store.saveRoster();
        emitUpdate(ctx);
      }
      return { ...res, swarmId: ctx.swarmId, workerName: member.name };
    },
    listModels: () => listCatalogModels(modelCatalogLoader()),
    hasSwarm: (rawSwarmId = "default") => {
      const id = sanitizeSwarmId(rawSwarmId);
      if (contexts.has(id)) return true;
      const swarmDir = resolveSwarmDir(resolvedRoot, id);
      return fs.existsSync(path.join(swarmDir, "roster.json")) || fs.existsSync(path.join(swarmDir, "board.jsonl"));
    },
    getOverview,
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
      if ((latest.pendingMentions ?? []).length > 0) {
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
          ctx.store.setMemberState(member.name, "stopped", { stoppedReason: reason, waitSince: null });
          emitUpdate(ctx);
          if (wasWorking && info?.reason !== "stopped") {
            const parent = member.parent || "coordinator";
            postSystemParentNotice(
              ctx,
              member,
              `@${parent} [worker-exited] @${member.name} process exited unexpectedly (${reason}).`
            );
          }
        }
      }

      // 若退出的会话是某 Swarm 的协调方，取消等待并回收仍在运行的 Worker 进程
      for (const ctx of contexts.values()) {
        const roster = ctx.store.getRoster();
        if (roster.coordinatorSessionId !== sessionId) continue;
        ctx.board.cancelAllWaiters();
        for (const w of ctx.store.listWorkers({ includeKilled: false })) {
          ctx.store.setMemberState(w.name, "stopped", {
            stoppedReason: "coordinator_exited",
            waitSince: null
          });
          if (w.sessionId) {
            void sessions.stopManagedSession({ sessionId: w.sessionId }).catch(() => {});
          }
        }
        if (roster.status !== "stopped") {
          roster.status = "stopped";
          roster.updatedAt = new Date().toISOString();
          ctx.store.saveRoster();
        }
        emitUpdate(ctx);
      }
    },
    async dispose() {
      workerTurnState.clear();
      for (const ctx of contexts.values()) ctx.board.cancelAllWaiters();
    }
  };
}
