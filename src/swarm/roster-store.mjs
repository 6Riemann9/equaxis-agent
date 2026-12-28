import { validatedOwnedPaths } from "./path-ownership.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLeaseSync } from "#protocol/file-lease";
import { loadModelCatalog, teammateModelArgs } from "../model-slots.mjs";
import { readFileStatKey, resolveSwarmDir, sanitizeSwarmId } from "./board-store.mjs";

export const SWARM_WORKER_STATES = Object.freeze(["working", "waiting", "stopped", "killed"]);
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const FORBIDDEN_WORKER_NAMES = new Set(["all", "coordinator"]);
export const DEFAULT_MAX_WORKERS = 8;
export const DEFAULT_MAX_DEPTH = 2;

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 环境不支持 Atomics.wait 时退化为无停顿重试
  }
}

/**
 * 原子写 JSON 文件（tmp + rename + Windows 文件锁短暂重试）。
 */
export function atomicWriteJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 5) throw err;
        pauseSyncMs(attempt * 8);
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // catch-ok: 尽力清理残留临时文件，保留原始写入异常
    }
    throw err;
  }
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    // catch-ok: 损坏的状态 JSON 返回 null 由调用方初始化安全默认值
    return null;
  }
}

export function validateWorkerName(rawName) {
  const name = String(rawName ?? "").trim();
  if (!WORKER_NAME_RE.test(name)) {
    throw new Error(`Invalid worker name ${JSON.stringify(rawName)}: must match ^[a-z0-9][a-z0-9_-]{0,23}$`);
  }
  if (FORBIDDEN_WORKER_NAMES.has(name) || name.startsWith("coordinator-")) {
    throw new Error(`Reserved worker name is forbidden: "${name}"`);
  }
  return name;
}

function validateDependsOn(deps) {
  if (deps === undefined || deps === null) return [];
  if (!Array.isArray(deps) || deps.length > 16) {
    throw new Error("dependsOn must be an array of up to 16 worker names");
  }
  return [...new Set(deps.map((dep) => validateWorkerName(dep)))];
}

function validateOptionalBudget(raw, fieldName = "workerMaxCostUsd") {
  if (raw === undefined || raw === null) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${fieldName} must be a positive number`);
  }
  return num;
}

export function expandWorkerSpecs({ name, brief, n, tasks, ownedPaths, dependsOn, workerMaxCostUsd } = {}) {
  const ownership = paths => {
    const rules = validatedOwnedPaths(paths ?? ownedPaths);
    return rules.length ? { ownedPaths: rules } : {};
  };
  const dependencyField = deps => {
    const list = validateDependsOn(deps ?? dependsOn);
    return list.length ? { dependsOn: list } : {};
  };
  const budgetField = rawBudget => {
    const val = validateOptionalBudget(rawBudget ?? workerMaxCostUsd);
    return val !== null ? { workerMaxCostUsd: val } : {};
  };
  const baseBrief = String(brief ?? "").trim();
  if (!baseBrief) throw new Error("swarm add requires a non-empty brief");
  const hasTasks = Array.isArray(tasks) && tasks.length > 0;
  const count = hasTasks ? tasks.length : n !== undefined ? Number(n) : 1;
  if (!Number.isInteger(count) || count < 1) throw new Error(`Invalid worker pool count n=${String(n)}`);
  if (!hasTasks && count === 1) {
    return [{
      name: validateWorkerName(name),
      group: null,
      brief: baseBrief,
      sliceTask: null,
      ...ownership(),
      ...dependencyField(),
      ...budgetField()
    }];
  }
  const baseName = validateWorkerName(name);
  return Array.from({ length: count }, (_, i) => {
    const indexedName = validateWorkerName(`${baseName}-${i + 1}`);
    const item = hasTasks ? tasks[i] : null;
    const slice = hasTasks ? String(typeof item === "string" ? item : item?.task ?? "").trim() : null;
    if (hasTasks && !slice) throw new Error(`swarm add tasks[${i}] must be a non-empty string`);
    return {
      name: indexedName,
      group: baseName,
      brief: slice ? `${baseBrief}\n\n[Assigned Slice (${indexedName})]: ${slice}` : baseBrief,
      ...ownership(item?.ownedPaths),
      ...dependencyField(item?.dependsOn),
      ...budgetField(item?.maxCostUsd ?? item?.workerMaxCostUsd),
      sliceTask: slice
    };
  });
}

export function parseModelSpec(modelInput, catalog = null) {
  if (modelInput === undefined || modelInput === null || modelInput === "") return null;
  if (typeof modelInput === "object" && modelInput.provider && modelInput.modelId) {
    const provider = String(modelInput.provider).trim();
    const modelId = String(modelInput.modelId).trim();
    return { provider, modelId, modelLabel: `${provider}/${modelId}` };
  }
  const raw = String(modelInput).trim();
  if (!raw) return null;
  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0 && slashIdx < raw.length - 1) {
    const provider = raw.slice(0, slashIdx).trim();
    const modelId = raw.slice(slashIdx + 1).trim();
    return { provider, modelId, modelLabel: `${provider}/${modelId}` };
  }
  const resolved = teammateModelArgs(raw, catalog ?? loadModelCatalog());
  if (!resolved.provider || !resolved.model) throw new Error(`Unable to resolve model specification: "${raw}"`);
  return { provider: resolved.provider, modelId: resolved.model, modelLabel: `${resolved.provider}/${resolved.model}` };
}

export function listCatalogModels(catalog = loadModelCatalog()) {
  const rows = [];
  for (const [provider, models] of catalog.entries()) {
    for (const [id, info] of models.entries()) {
      rows.push({ provider, modelId: id, modelLabel: `${provider}/${id}`, name: info?.name ?? id, reasoning: Boolean(info?.reasoning) });
    }
  }
  rows.sort((a, b) => a.modelLabel.localeCompare(b.modelLabel));
  return { ok: true, count: rows.length, models: rows };
}

export function createMemberRecord(fields) {
  const now = new Date().toISOString();
  return {
    name: fields.name,
    ...(fields.ownedPaths?.length ? { ownedPaths: validatedOwnedPaths(fields.ownedPaths) } : {}),
    ...(fields.dependsOn?.length ? { dependsOn: validateDependsOn(fields.dependsOn) } : {}),
    ...(fields.pendingStart ? { pendingStart: true } : {}),
    ...(fields.pendingBrief ? { pendingBrief: String(fields.pendingBrief) } : {}),
    ...(fields.pendingSpawnConfig ? { pendingSpawnConfig: fields.pendingSpawnConfig } : {}),
    ...(typeof fields.workerMaxCostUsd === "number" && fields.workerMaxCostUsd > 0
      ? { workerMaxCostUsd: fields.workerMaxCostUsd }
      : {}),
    ...(fields.workerCostBrakeTriggered ? { workerCostBrakeTriggered: true } : {}),
    ...(typeof fields.baselineCostUsd === "number" && Number.isFinite(fields.baselineCostUsd) && fields.baselineCostUsd > 0
      ? { baselineCostUsd: Number(fields.baselineCostUsd.toFixed(6)) }
      : {}),
    ...(fields.completed ? { completed: true } : {}),
    ...(Number.isInteger(fields.completedSeq) && fields.completedSeq > 0 ? { completedSeq: fields.completedSeq } : {}),
    ...(fields.completedAt ? { completedAt: fields.completedAt } : {}),
    role: fields.role ?? "worker",
    parent: fields.parent ?? null,
    depth: fields.depth ?? 1,
    group: fields.group ?? null,
    state: fields.state ?? "working",
    sessionId: fields.sessionId ?? null,
    sessionFile: fields.sessionFile ?? null,
    model: fields.model ?? null,
    modelLabel: fields.modelLabel ?? null,
    workspaceMode: fields.workspaceMode ?? "inherit",
    cwd: fields.cwd,
    worktreeId: fields.worktreeId ?? null,
    worktreePath: fields.worktreePath ?? null,
    worktreeBranch: fields.worktreeBranch ?? null,
    worktreeMerged: Boolean(fields.worktreeMerged),
    ...(fields.worktreeMergedHeadSha ? { worktreeMergedHeadSha: String(fields.worktreeMergedHeadSha) } : {}),
    taskSummary: fields.taskSummary ?? null,
    waitSince: fields.waitSince ?? null,
    mentionsOnly: fields.mentionsOnly !== false,
    lastReadSeq: fields.lastReadSeq ?? 0,
    lastPostedSeq: fields.lastPostedSeq ?? null,
    pendingMentions: Array.isArray(fields.pendingMentions) ? fields.pendingMentions : [],
    costUsd: fields.costUsd ?? 0,
    permissionMode: fields.permissionMode ?? "default",
    createdAt: fields.createdAt ?? now,
    updatedAt: fields.updatedAt ?? now
  };
}

function summarizeTaskText(text, maxLen = 120) {
  const single = String(text ?? "").replace(/[\r\n\t]+/g, " ").trim();
  return !single ? undefined : single.length <= maxLen ? single : `${single.slice(0, maxLen - 1)}…`;
}

function normalizePlanThreads(rawThreads) {
  if (!Array.isArray(rawThreads)) return [];
  const valid = new Set(["pending", "in_progress", "completed", "blocked"]);
  return rawThreads
    .filter((item) => item && typeof item === "object" && typeof item.title === "string" && item.title.trim())
    .slice(0, 64)
    .map((item, idx) => ({
      id: String(item.id ?? `thread-${idx + 1}`).trim() || `thread-${idx + 1}`,
      title: String(item.title).trim(),
      status: valid.has(String(item.status ?? "")) ? String(item.status) : "pending",
      ...(item.owner ? { owner: String(item.owner).trim() } : {}),
      ...(item.summary ? { summary: String(item.summary).trim() } : {})
    }));
}

/**
 * 创建 Swarm 花名册与计划持久化仓库（`roster.json` + `plan.json`）。
 */
export function createRosterStore({
  projectRoot = process.cwd(),
  swarmId = "default",
  title = "",
  maxWorkers = DEFAULT_MAX_WORKERS,
  maxDepth = DEFAULT_MAX_DEPTH,
  maxCostUsd = null
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const safeSwarmId = sanitizeSwarmId(swarmId);
  const dir = resolveSwarmDir(resolvedRoot, safeSwarmId);
  const rosterFile = path.join(dir, "roster.json");
  const planFile = path.join(dir, "plan.json");
  const rosterLeaseFile = `${rosterFile}.lock`;
  const planLeaseFile = `${planFile}.lock`;
  let roster = null;
  let plan = null;
  let rosterStatKey = "";
  let planStatKey = "";

  function load({ force = false } = {}) {
    const nextRosterKey = readFileStatKey(rosterFile);
    if (force || !roster || nextRosterKey !== rosterStatKey) {
      const disk = nextRosterKey ? readJsonSafe(rosterFile) : null;
      if (!roster || (disk && typeof disk === "object" && disk.members)) {
        const now = new Date().toISOString();
        roster = disk && typeof disk === "object" && disk.members
          ? {
              schemaVersion: 1,
              swarmId: safeSwarmId,
              title: String(disk.title ?? (title || `Swarm ${safeSwarmId}`)),
              status: String(disk.status ?? "active"),
              cwd: String(disk.cwd ?? resolvedRoot),
              coordinatorSessionId: disk.coordinatorSessionId ?? null,
              coordinatorSessionFile: disk.coordinatorSessionFile ?? null,
              maxWorkers: Number.isInteger(disk.maxWorkers) ? disk.maxWorkers : maxWorkers,
              maxDepth: Number.isInteger(disk.maxDepth) ? disk.maxDepth : maxDepth,
              maxCostUsd: typeof disk.maxCostUsd === "number" && disk.maxCostUsd > 0 ? disk.maxCostUsd : maxCostUsd,
              totalCostUsd: Number(disk.totalCostUsd ?? 0) || 0,
              costBrakeTriggered: Boolean(disk.costBrakeTriggered),
              createdAt: disk.createdAt ?? now,
              updatedAt: disk.updatedAt ?? now,
              members: { ...disk.members }
            }
          : {
              schemaVersion: 1,
              swarmId: safeSwarmId,
              title: String(title || `Swarm ${safeSwarmId}`),
              status: "active",
              cwd: resolvedRoot,
              coordinatorSessionId: null,
              coordinatorSessionFile: null,
              maxWorkers,
              maxDepth,
              maxCostUsd: typeof maxCostUsd === "number" && maxCostUsd > 0 ? maxCostUsd : null,
              totalCostUsd: 0,
              costBrakeTriggered: false,
              createdAt: now,
              updatedAt: now,
              members: {
                coordinator: createMemberRecord({ name: "coordinator", role: "coordinator", depth: 0, cwd: resolvedRoot, createdAt: now, updatedAt: now })
              }
            };
      }
      rosterStatKey = nextRosterKey;
    }
    const nextPlanKey = readFileStatKey(planFile);
    if (force || !plan || nextPlanKey !== planStatKey) {
      const diskPlan = nextPlanKey ? readJsonSafe(planFile) : null;
      if (!plan || (diskPlan && typeof diskPlan === "object")) {
        plan = diskPlan && typeof diskPlan === "object"
          ? {
              schemaVersion: 1,
              swarmId: safeSwarmId,
              title: String(diskPlan.title ?? roster.title),
              objective: typeof diskPlan.objective === "string" ? diskPlan.objective : "",
              threads: normalizePlanThreads(diskPlan.threads),
              updatedAt: diskPlan.updatedAt ?? roster.updatedAt
            }
          : { schemaVersion: 1, swarmId: safeSwarmId, title: roster.title, objective: "", threads: [], updatedAt: roster.updatedAt };
      }
      planStatKey = nextPlanKey;
    }
    return { roster, plan };
  }

  function writeRosterLocked() {
    roster.updatedAt = new Date().toISOString();
    atomicWriteJson(rosterFile, roster);
    rosterStatKey = readFileStatKey(rosterFile);
    return roster;
  }

  function mutateRoster(fn) {
    return withFileLeaseSync(rosterLeaseFile, () => {
      load({ force: true });
      const res = fn(roster);
      if (res?.skipSave !== true) {
        writeRosterLocked();
      }
      return res && typeof res === "object" && "value" in res ? res.value : res;
    }, { timeoutMs: 8000 });
  }

  function saveRoster() {
    return withFileLeaseSync(rosterLeaseFile, () => {
      if (!roster) load({ force: true });
      return writeRosterLocked();
    }, { timeoutMs: 8000 });
  }

  function savePlan() {
    return withFileLeaseSync(planLeaseFile, () => {
      if (!plan) load({ force: true });
      plan.updatedAt = new Date().toISOString();
      atomicWriteJson(planFile, plan);
      planStatKey = readFileStatKey(planFile);
      return plan;
    }, { timeoutMs: 8000 });
  }

  function getMember(name) {
    load();
    return roster.members[String(name ?? "")] ?? null;
  }

  function listWorkers({ includeKilled = true } = {}) {
    load();
    return Object.values(roster.members)
      .filter((m) => m.name !== "coordinator" && (includeKilled || m.state !== "killed"))
      .map((m) => ({ ...m, pendingMentions: [...(m.pendingMentions ?? [])] }));
  }

  function upsertMember(member) {
    return mutateRoster((r) => {
      const prev = r.members[member.name];
      if (prev?.state === "killed" && member.state !== "killed" && !member._allowRecreate) {
        throw new Error(`Worker "${member.name}" is killed and cannot transition to "${member.state}"`);
      }
      const { _allowRecreate: _ignored, ...cleanMember } = member;
      r.members[cleanMember.name] = { ...cleanMember, updatedAt: new Date().toISOString() };
      return r.members[cleanMember.name];
    });
  }

  function removeMember(name) {
    const target = String(name ?? "");
    if (!target || target === "coordinator") {
      throw new Error('Cannot remove "coordinator" from roster');
    }
    return mutateRoster((r) => {
      if (!Object.hasOwn(r.members, target)) return { skipSave: true, value: false };
      delete r.members[target];
      return true;
    });
  }

  function restoreMember(name, previousRecord = null) {
    const target = String(name ?? "");
    if (!target || target === "coordinator") {
      throw new Error('Cannot restore "coordinator" in roster');
    }
    if (previousRecord && typeof previousRecord === "object") {
      return mutateRoster((r) => {
        r.members[target] = {
          ...previousRecord,
          pendingMentions: Array.isArray(previousRecord.pendingMentions)
            ? [...previousRecord.pendingMentions]
            : []
        };
        return r.members[target];
      });
    }
    removeMember(target);
    return null;
  }

  function setMemberState(name, nextState, patch = {}) {
    if (!SWARM_WORKER_STATES.includes(nextState)) throw new Error(`Invalid swarm member state: "${nextState}"`);
    return mutateRoster((r) => {
      const existing = r.members[String(name ?? "")] ?? null;
      if (!existing) throw new Error(`Unknown swarm member: "${name}"`);
      if (existing.state === "killed" && nextState !== "killed") throw new Error(`Cannot revive or transition killed worker "${name}"`);
      r.members[name] = { ...existing, ...patch, state: nextState, updatedAt: new Date().toISOString() };
      return r.members[name];
    });
  }

  function setCoordinatorContext({ sessionId, sessionFile, model, permissionMode } = {}) {
    return mutateRoster((r) => {
      const coord = r.members.coordinator;
      let dirty = false;
      if (sessionId && sessionId !== r.coordinatorSessionId) {
        r.coordinatorSessionId = sessionId;
        coord.sessionId = sessionId;
        dirty = true;
      }
      if (sessionFile && sessionFile !== r.coordinatorSessionFile) {
        r.coordinatorSessionFile = sessionFile;
        coord.sessionFile = sessionFile;
        dirty = true;
      }
      if (model?.provider && model?.modelId) {
        coord.model = { provider: model.provider, modelId: model.modelId };
        coord.modelLabel = `${model.provider}/${model.modelId}`;
        dirty = true;
      }
      if (permissionMode && permissionMode !== coord.permissionMode) {
        coord.permissionMode = permissionMode;
        dirty = true;
      }
      return dirty ? coord : { skipSave: true, value: coord };
    });
  }

  function updateTitleAndPlan({ title: nextTitle, plan: nextPlan } = {}) {
    return withFileLeaseSync(rosterLeaseFile, () => {
      return withFileLeaseSync(planLeaseFile, () => {
        load({ force: true });
        let rosterDirty = false;
        if (typeof nextTitle === "string" && nextTitle.trim()) {
          roster.title = nextTitle.trim().slice(0, 256);
          plan.title = roster.title;
          rosterDirty = true;
        }
        if (nextPlan && typeof nextPlan === "object") {
          if (typeof nextPlan.objective === "string") plan.objective = nextPlan.objective.trim();
          if (Array.isArray(nextPlan.threads)) plan.threads = normalizePlanThreads(nextPlan.threads);
          if (typeof nextPlan.title === "string" && nextPlan.title.trim()) {
            plan.title = nextPlan.title.trim().slice(0, 256);
            roster.title = plan.title;
            rosterDirty = true;
          }
        }
        if (rosterDirty) writeRosterLocked();
        plan.updatedAt = new Date().toISOString();
        atomicWriteJson(planFile, plan);
        planStatKey = readFileStatKey(planFile);
        return { title: roster.title, plan };
      }, { timeoutMs: 8000 });
    }, { timeoutMs: 8000 });
  }

  function addMemberCost(name, deltaUsd) {
    const delta = Number(deltaUsd);
    return mutateRoster((r) => {
      if (!Number.isFinite(delta) || delta <= 0) {
        const existing = r.members[name];
        return {
          skipSave: true,
          value: {
            totalCostUsd: r.totalCostUsd,
            maxCostUsd: r.maxCostUsd,
            triggered: r.costBrakeTriggered,
            workerTriggered: Boolean(existing?.workerCostBrakeTriggered)
          }
        };
      }
      const member = r.members[name];
      let workerTriggeredNow = false;
      if (member) {
        member.costUsd = Number(((member.costUsd ?? 0) + delta).toFixed(6));
        member.updatedAt = new Date().toISOString();
        if (
          typeof member.workerMaxCostUsd === "number" &&
          member.workerMaxCostUsd > 0 &&
          member.costUsd >= member.workerMaxCostUsd &&
          !member.workerCostBrakeTriggered
        ) {
          member.workerCostBrakeTriggered = true;
          workerTriggeredNow = true;
        }
      }
      r.totalCostUsd = Number((r.totalCostUsd + delta).toFixed(6));
      if (r.maxCostUsd && r.maxCostUsd > 0 && r.totalCostUsd >= r.maxCostUsd) {
        r.costBrakeTriggered = true;
        r.status = "paused";
      }
      return {
        totalCostUsd: r.totalCostUsd,
        maxCostUsd: r.maxCostUsd,
        triggered: r.costBrakeTriggered,
        workerTriggered: workerTriggeredNow,
        ...(member?.workerMaxCostUsd ? { workerName: name, workerCostUsd: member.costUsd, workerMaxCostUsd: member.workerMaxCostUsd } : {})
      };
    });
  }

  function setMaxCostUsd(limitUsd) {
    return mutateRoster((r) => {
      r.maxCostUsd = typeof limitUsd === "number" && limitUsd > 0 ? limitUsd : null;
      if (r.maxCostUsd && r.totalCostUsd >= r.maxCostUsd) {
        r.costBrakeTriggered = true;
        r.status = "paused";
      }
      return r.maxCostUsd;
    });
  }

  function buildOverview({ headSeq = 0, recentBoard = [] } = {}) {
    load();
    const workers = listWorkers({ includeKilled: true }).map((w) => ({
      name: w.name,
      ...(w.ownedPaths?.length ? { ownedPaths: w.ownedPaths } : {}),
      ...(w.dependsOn?.length ? { dependsOn: w.dependsOn } : {}),
      ...(w.pendingStart ? { pendingStart: true } : {}),
      ...(typeof w.workerMaxCostUsd === "number" ? { workerMaxCostUsd: w.workerMaxCostUsd } : {}),
      ...(w.workerCostBrakeTriggered ? { workerCostBrakeTriggered: true } : {}),
      ...(typeof w.baselineCostUsd === "number" && w.baselineCostUsd > 0 ? { baselineCostUsd: w.baselineCostUsd } : {}),
      ...(w.completed ? { completed: true } : {}),
      role: w.role,
      parent: w.parent,
      depth: w.depth,
      ...(w.group ? { group: w.group } : {}),
      state: w.state,
      sessionId: w.sessionId,
      ...(w.modelLabel ? { model: w.modelLabel } : {}),
      ...(w.model ? { modelRef: w.model } : {}),
      workspaceMode: w.workspaceMode,
      workspace: w.workspaceMode === "worktree" ? (w.worktreeBranch || w.worktreePath || "worktree") : "inherit",
      ...(w.worktreePath ? { worktreePath: w.worktreePath } : {}),
      ...(w.worktreeBranch ? { worktreeBranch: w.worktreeBranch } : {}),
      ...(w.taskSummary ? { taskSummary: w.taskSummary } : {}),
      ...(w.stoppedReason ? { stoppedReason: w.stoppedReason } : {}),
      waitSince: w.waitSince ?? null,
      lastReadSeq: w.lastReadSeq ?? 0,
      lastPostedSeq: w.lastPostedSeq ?? null,
      costUsd: w.costUsd ?? 0,
      updatedAt: w.updatedAt
    }));
    return {
      swarmId: safeSwarmId,
      ...(roster.coordinatorSessionId ? { sessionId: roster.coordinatorSessionId } : {}),
      title: roster.title,
      status: roster.status,
      cwd: roster.cwd,
      maxWorkers: roster.maxWorkers,
      maxDepth: roster.maxDepth,
      totalCostUsd: roster.totalCostUsd,
      maxCostUsd: roster.maxCostUsd,
      costBrakeTriggered: roster.costBrakeTriggered,
      headSeq,
      workers,
      plan: { ...plan, threads: [...(plan.threads ?? [])] },
      recentBoard,
      updatedAt: roster.updatedAt
    };
  }

  function toWorkspaceUpdateEvent() {
    const overview = buildOverview();
    return {
      kind: "swarm.update",
      swarmId: overview.swarmId,
      cwd: overview.cwd,
      title: overview.title,
      status: overview.status,
      ...(typeof overview.totalCostUsd === "number" ? { totalCostUsd: overview.totalCostUsd } : {}),
      ...(typeof overview.maxCostUsd === "number" ? { budgetUsd: overview.maxCostUsd } : {}),
      workers: overview.workers.map((w) => ({
        name: w.name,
        state: w.state,
        ...(w.sessionId ? { sessionId: w.sessionId } : {}),
        ...(w.model ? { model: w.model } : {}),
        ...(w.workspace ? { workspace: w.workspace } : {}),
        ...(w.taskSummary ? { taskSummary: summarizeTaskText(w.taskSummary) } : {}),
        ...(w.updatedAt ? { updatedAt: w.updatedAt } : {})
      }))
    };
  }

  return {
    swarmId: safeSwarmId,
    dir,
    rosterFile,
    planFile,
    load,
    mutateRoster,
    saveRoster,
    savePlan,
    getRoster: () => load().roster,
    getPlan: () => load().plan,
    getMember,
    listWorkers,
    activeWorkerCount: () => listWorkers({ includeKilled: false }).length,
    upsertMember,
    removeMember,
    restoreMember,
    setMemberState,
    setCoordinatorContext,
    updateTitleAndPlan,
    addMemberCost,
    setMaxCostUsd,
    buildOverview,
    toWorkspaceUpdateEvent
  };
}
