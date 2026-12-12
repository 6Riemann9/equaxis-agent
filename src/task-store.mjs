/**
 * Equaxis Task Graph 持久化与状态机内核。
 * 负责会话级 Checklist/DAG（`.pi/runtime/tasks/<sessionId>.json`）的原子落盘、
 * 乐观并发版本号（`revision`）、DAG 环检测、前置依赖门控与解锁、单 Owner 并发限制及可选 Goal 摘要同步。
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertPathInsideProjectOrRuntime,
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { assertPathInsideBase, assertSafePathSegments } from "#protocol/path-safety";
import { TASK_ITEM_STATUSES, redactWorkspaceText } from "#protocol/workspace-events";
import { goalStatePath, loadGoalState, saveGoalState } from "./goal-state.mjs";

export const TASK_GRAPH_SCHEMA_VERSION = 1;
export const DEFAULT_TASKS_ROOT_DIR = ".equaxis/runtime/tasks";
export const DEFAULT_TASK_OWNER = "main";
export const MAX_RECOMMENDED_TODOS = 12;
export const TASK_STATUSES = TASK_ITEM_STATUSES;

const VALID_STATUSES = new Set(TASK_STATUSES);

const nowIso = (now) => {
  const value = typeof now === "function" ? now() : now;
  return typeof value === "string" && value.trim() ? value : new Date().toISOString();
};

function assertSafeSessionId(sessionId) {
  const clean = String(sessionId ?? "").trim();
  if (!clean || clean.includes("/") || clean.includes("\\") || clean.includes("..")) {
    throw new Error(`Invalid task sessionId: "${String(sessionId ?? "")}"`);
  }
  assertSafePathSegments(clean, {
    allowEmpty: false,
    allowAbsolute: false,
    allowDrivePrefix: false,
    rejectUnc: true,
    rejectTraversal: true
  });
  return clean;
}

/**
 * 解析并校验会话任务图持久化文件路径，强制限定在工作区根目录内。
 * @param {string} projectRoot
 * @param {string} sessionId
 * @param {string} [rootDir]
 * @returns {string}
 */
export function taskGraphPath(projectRoot, sessionId, rootDir = DEFAULT_TASKS_ROOT_DIR) {
  const root = path.resolve(projectRoot ?? process.cwd());
  const safeId = assertSafeSessionId(sessionId || "default");
  if (typeof rootDir === "string" && rootDir.trim()) {
    assertSafePathSegments(rootDir, { allowEmpty: false, allowAbsolute: true });
  }
  const targetDir = resolveProjectRuntimeDir(root, { rawDir: rootDir, defaultSubdir: "tasks" });
  const { absPath: dirAbs } = assertPathInsideProjectOrRuntime(targetDir, root, {
    baseDirForRelative: root
  });
  return assertPathInsideBase(path.join(dirAbs, `${safeId}.json`), dirAbs).absPath;
}

/**
 * 原子写入任务图 JSON（同目录临时文件 + rename 替换）。
 * @param {string} filePath
 * @param {object} graph
 */
export function saveTaskGraph(filePath, graph) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(graph, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* catch-ok: 清理临时文件失败不影响主异常抛出 */ }
    throw err;
  }
  return filePath;
}

/**
 * 从磁盘安全读取任务图；文件缺失、损坏或版本不匹配时返回 `null`。
 * @param {string} filePath
 * @returns {object | null}
 */
export function loadTaskGraph(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    // catch-ok: 任务文件不存在或 JSON 损坏时返回 null 由调用方初始化空图
    return null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== TASK_GRAPH_SCHEMA_VERSION || !Array.isArray(parsed.items)) {
    return null;
  }
  return parsed;
}

/**
 * 检测任务列表 `blockedBy` 依赖图是否存在环；存在环时返回环路节点数组，无环返回 `null`。
 * @param {Array<{ id: string; blockedBy?: string[] }>} items
 * @returns {string[] | null}
 */
export function detectBlockedByCycle(items) {
  const depsById = new Map(items.map((item) => [item.id, Array.isArray(item.blockedBy) ? item.blockedBy : []]));
  const state = new Map(); // 0/undefined=未访问, 1=访问中, 2=已完成
  const stack = [];
  const dfs = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const depId of depsById.get(id) ?? []) {
      if (depId === id) return [id, id];
      const depState = state.get(depId);
      if (depState === 1) return [...stack.slice(stack.indexOf(depId)), depId];
      if (!depState && depsById.has(depId)) {
        const cycle = dfs(depId);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const item of items) {
    if (!state.get(item.id)) {
      const cycle = dfs(item.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

function normalizeBlockedBy(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("blockedBy must be an array of task ids");
  const out = [];
  for (const entry of raw) {
    const id = redactWorkspaceText(String(entry ?? ""), 128, { singleLine: true });
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

const effectiveOwner = (item) => (typeof item?.owner === "string" && item.owner.trim()) || DEFAULT_TASK_OWNER;

/**
 * 校验并应用 Task Graph 状态机约束：
 * 1) ID 唯一且引用合法；2) `blockedBy` 无环；3) 前置全部 `completed` 时自动将 `blocked` 解锁为 `pending`；
 * 4) 前置未全部 `completed` 时禁止切为 `in_progress`；5) 同一 `owner` 最多 1 条 `in_progress`。
 * @param {object} graph
 * @param {{ now?: () => string }} [options]
 */
export function reconcileAndValidateTaskGraph(graph, options = {}) {
  const ts = nowIso(options.now);
  const items = [];
  const seenIds = new Set();

  for (const rawItem of graph.items ?? []) {
    const id = redactWorkspaceText(String(rawItem?.id ?? ""), 128, { singleLine: true });
    if (!id) throw new Error("Task item id is required");
    if (seenIds.has(id)) throw new Error(`Duplicate task id: "${id}"`);
    seenIds.add(id);

    const title = redactWorkspaceText(String(rawItem?.title ?? ""), 256, { singleLine: true });
    if (!title) throw new Error(`Task "${id}" title is required`);

    const status = typeof rawItem?.status === "string" ? rawItem.status.trim() : "pending";
    if (!VALID_STATUSES.has(status)) throw new Error(`Invalid status "${status}" for task "${id}"`);

    const owner = typeof rawItem?.owner === "string" ? redactWorkspaceText(rawItem.owner, 64, { singleLine: true }) || undefined : undefined;
    const evidence = typeof rawItem?.evidence === "string" ? redactWorkspaceText(rawItem.evidence, 1024, { singleLine: false }) || undefined : undefined;
    items.push({
      id,
      title,
      status,
      ...(owner ? { owner } : {}),
      blockedBy: normalizeBlockedBy(rawItem?.blockedBy),
      ...(evidence ? { evidence } : {}),
      updatedAt: typeof rawItem?.updatedAt === "string" && rawItem.updatedAt.trim() ? rawItem.updatedAt : ts
    });
  }

  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    for (const depId of item.blockedBy) {
      if (!byId.has(depId)) throw new Error(`Task "${item.id}" blockedBy references unknown task "${depId}"`);
    }
  }
  const cycle = detectBlockedByCycle(items);
  if (cycle) throw new Error(`Dependency cycle detected in blockedBy: ${cycle.join(" -> ")}`);

  // 前置全部 completed 时自动将被阻塞项由 blocked 解锁为 pending
  const unlockedIds = [];
  for (const item of items) {
    if (item.status === "blocked" && item.blockedBy.length > 0 && item.blockedBy.every((d) => byId.get(d)?.status === "completed")) {
      item.status = "pending";
      item.updatedAt = ts;
      unlockedIds.push(item.id);
    }
  }

  // 门控检查：前置未全部 completed 时禁止切 in_progress；同一 owner 最多 1 条 in_progress
  const inProgressByOwner = new Map();
  for (const item of items) {
    if (item.status !== "in_progress") continue;
    const incompleteDeps = item.blockedBy.map((d) => byId.get(d)).filter((d) => d && d.status !== "completed");
    if (incompleteDeps.length > 0) {
      const details = incompleteDeps.map((d) => `${d.id} (${d.title}: ${d.status})`).join(", ");
      throw new Error(`Cannot mark task "${item.id}" as in_progress; blocked by incomplete prerequisite(s): ${details}`);
    }
    const owner = effectiveOwner(item);
    const active = inProgressByOwner.get(owner);
    if (active) {
      throw new Error(`Owner "${owner}" already has an in_progress task ("${active.id}": ${active.title}); complete or pause it before starting "${item.id}"`);
    }
    inProgressByOwner.set(owner, item);
  }

  const warnings = items.length > MAX_RECOMMENDED_TODOS
    ? [`Checklist currently has ${items.length} items (recommended <= ${MAX_RECOMMENDED_TODOS}); consider merging granular steps to keep focus sharp.`]
    : [];
  const objective = typeof graph.objective === "string" ? redactWorkspaceText(graph.objective, 512, { singleLine: false }) || undefined : undefined;
  const focus = typeof graph.focus === "string" ? redactWorkspaceText(graph.focus, 256, { singleLine: true }) || undefined : undefined;

  return {
    graph: {
      schemaVersion: TASK_GRAPH_SCHEMA_VERSION,
      sessionId: assertSafeSessionId(graph.sessionId || "default"),
      ...(objective ? { objective } : {}),
      ...(focus ? { focus } : {}),
      items,
      revision: Number.isInteger(graph.revision) && graph.revision >= 0 ? graph.revision : 0,
      updatedAt: ts
    },
    unlockedIds,
    warnings
  };
}

/**
 * 统计任务图各状态计数与可立即执行（ready）任务列表。
 * @param {object} graph
 */
export function summarizeTaskGraph(graph) {
  const items = Array.isArray(graph?.items) ? graph.items : [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const counts = { total: items.length, pending: 0, in_progress: 0, completed: 0, blocked: 0, cancelled: 0, ready: 0 };
  const readyItems = [];
  for (const item of items) {
    if (Object.hasOwn(counts, item.status)) counts[item.status] += 1;
    if (item.status === "pending" && (item.blockedBy ?? []).every((d) => byId.get(d)?.status === "completed")) {
      counts.ready += 1;
      readyItems.push(item);
    }
  }
  return { counts, readyItems };
}

/**
 * 生成供上下文压缩/恢复后尾部追加的 `<equaxis_active_tasks>` 复诵文本（无未完成项时返回 `""`）。
 * @param {object} graph
 * @returns {string}
 */
export function formatTaskRecitation(graph) {
  const items = Array.isArray(graph?.items) ? graph.items : [];
  const active = items.filter((item) => item.status !== "completed" && item.status !== "cancelled");
  if (active.length === 0) return "";
  const { counts } = summarizeTaskGraph(graph);
  const lines = ["<equaxis_active_tasks>"];
  if (graph.objective) lines.push(`Objective: ${graph.objective}`);
  if (graph.focus) lines.push(`Current focus: ${graph.focus}`);
  lines.push(`Progress: ${counts.completed}/${counts.total} completed (${counts.in_progress} in_progress, ${counts.pending} pending, ${counts.blocked} blocked)`);
  for (const item of active) {
    const ownerTag = item.owner && item.owner !== DEFAULT_TASK_OWNER ? ` @${item.owner}` : "";
    const depsTag = item.blockedBy?.length ? ` [blockedBy: ${item.blockedBy.join(", ")}]` : "";
    lines.push(`- [${item.status}] ${item.id}: ${item.title}${ownerTag}${depsTag}`);
  }
  lines.push("</equaxis_active_tasks>");
  return lines.join("\n");
}

function syncActiveGoalSummary(projectRoot, goalRootDir, graph) {
  try {
    const primaryGoalFile = goalStatePath(projectRoot, goalRootDir);
    let goalFile = primaryGoalFile;
    if (!fs.existsSync(goalFile)) {
      for (const dir of listProjectRuntimeCandidateDirs(projectRoot, {
        rawDir: goalRootDir,
        defaultSubdir: "goals"
      })) {
        const candidate = path.join(dir, "goal-state.json");
        if (fs.existsSync(candidate)) {
          goalFile = candidate;
          break;
        }
      }
    }
    assertPathInsideProjectOrRuntime(goalFile, projectRoot, { baseDirForRelative: projectRoot });
    if (!fs.existsSync(goalFile)) return { synced: false, reason: "no_goal_file" };
    const packet = loadGoalState(goalFile);
    const activeId = packet?.activeGoalId;
    const goal = activeId ? packet.goals?.[activeId] : null;
    if (!goal || goal.completedAt) return { synced: false, reason: "no_active_goal" };

    const { counts } = summarizeTaskGraph(graph);
    const activeItem = graph.items.find((it) => it.status === "in_progress");
    const summaryLine = `[tasks] ${counts.completed}/${counts.total} completed${activeItem ? ` · active: ${activeItem.title}` : graph.focus ? ` · focus: ${graph.focus}` : ""}`;
    goal.taskSummary = { sessionId: graph.sessionId, revision: graph.revision, ...(graph.focus ? { focus: graph.focus } : {}), counts, updatedAt: graph.updatedAt };
    if (!goal.nextAction || String(goal.nextAction).startsWith("[tasks]")) goal.nextAction = summaryLine;
    goal.updatedAt = graph.updatedAt;
    saveGoalState(goalFile, packet);
    return { synced: true, goalId: activeId };
  } catch (err) {
    return { synced: false, reason: "sync_failed", error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 创建会话级 Task Graph 持久化存储实例。
 * @param {{ projectRoot: string; sessionId?: string; rootDir?: string; goalRootDir?: string; syncGoal?: boolean; now?: () => string }} options
 */
export function createTaskStore(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const sessionId = assertSafeSessionId(options.sessionId || "default");
  const rootDir = options.rootDir ?? DEFAULT_TASKS_ROOT_DIR;
  const goalRootDir = options.goalRootDir ?? ".equaxis/runtime/goals";
  const syncGoal = options.syncGoal !== false;
  const now = options.now ?? (() => new Date().toISOString());
  const file = taskGraphPath(projectRoot, sessionId, rootDir);
  const candidateFiles = listProjectRuntimeCandidateDirs(projectRoot, {
    rawDir: rootDir,
    defaultSubdir: "tasks"
  }).map((dir) => path.join(dir, `${sessionId}.json`));

  const loadCurrent = () => {
    let onDisk = null;
    for (const candidate of [file, ...candidateFiles]) {
      onDisk = loadTaskGraph(candidate);
      if (onDisk) break;
    }
    if (!onDisk) {
      return { schemaVersion: TASK_GRAPH_SCHEMA_VERSION, sessionId, items: [], revision: 0, updatedAt: nowIso(now) };
    }
    return {
      schemaVersion: TASK_GRAPH_SCHEMA_VERSION,
      sessionId: assertSafeSessionId(onDisk.sessionId || sessionId),
      ...(onDisk.objective ? { objective: onDisk.objective } : {}),
      ...(onDisk.focus ? { focus: onDisk.focus } : {}),
      items: onDisk.items,
      revision: Number.isInteger(onDisk.revision) && onDisk.revision >= 0 ? onDisk.revision : 0,
      updatedAt: onDisk.updatedAt || nowIso(now)
    };
  };

  let cached = loadCurrent();

  const commit = (buildDraft, commitOpts = {}) => {
    const disk = loadCurrent();
    if (commitOpts.expectedRevision !== undefined && disk.revision !== commitOpts.expectedRevision) {
      throw new Error(`Task graph revision conflict: expected ${commitOpts.expectedRevision}, actual ${disk.revision}`);
    }
    const baseRevision = Math.max(disk.revision, cached.revision);
    const { graph, unlockedIds, warnings } = reconcileAndValidateTaskGraph(
      { ...buildDraft(disk), sessionId, revision: baseRevision + 1 },
      { now }
    );
    saveTaskGraph(file, graph);
    cached = graph;
    const goalSync = syncGoal ? syncActiveGoalSummary(projectRoot, goalRootDir, graph) : { synced: false, reason: "disabled" };
    return { graph, unlockedIds, warnings, goalSync };
  };

  return {
    file,
    sessionId,
    load() {
      cached = loadCurrent();
      return cached;
    },
    getGraph() {
      const disk = loadCurrent();
      if (disk.revision >= cached.revision) cached = disk;
      return cached;
    },
    writeTodos({ objective, focus, items, mode = "merge", expectedRevision } = {}) {
      if (!Array.isArray(items)) throw new Error("todo_write requires an items array");
      if (mode !== "merge" && mode !== "replace") throw new Error(`Invalid todo_write mode: "${mode}"`);
      return commit((current) => {
        const ts = nowIso(now);
        const mergedMap = new Map(mode === "merge" ? current.items.map((it) => [it.id, { ...it }]) : []);
        let seq = 1;
        const nextAutoId = () => { while (mergedMap.has(`task-${seq}`)) seq += 1; return `task-${seq++}`; };
        const prepared = items.map((raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Each todo item must be an object");
          const id = (typeof raw.id === "string" ? raw.id.trim() : "") || nextAutoId();
          const prev = mergedMap.get(id);
          const next = {
            id,
            title: raw.title !== undefined ? raw.title : (prev?.title ?? ""),
            status: raw.status !== undefined ? raw.status : prev?.status,
            owner: raw.owner !== undefined ? raw.owner : prev?.owner,
            blockedBy: raw.blockedBy !== undefined ? normalizeBlockedBy(raw.blockedBy) : (prev?.blockedBy ?? []),
            evidence: raw.evidence !== undefined ? raw.evidence : prev?.evidence,
            updatedAt: ts
          };
          mergedMap.set(id, next);
          return next;
        });
        for (const item of prepared) {
          if (!item.status) {
            item.status = item.blockedBy.some((d) => mergedMap.get(d)?.status !== "completed") ? "blocked" : "pending";
          }
        }
        return {
          objective: objective !== undefined ? objective : current.objective,
          focus: focus !== undefined ? focus : current.focus,
          items: [...mergedMap.values()]
        };
      }, { expectedRevision });
    },
    updateTask({ id, status, title, owner, blockedBy, evidence, focus, objective, expectedRevision } = {}) {
      const targetId = String(id ?? "").trim();
      if (!targetId) throw new Error("task_update requires id");
      const result = commit((current) => {
        const ts = nowIso(now);
        const idx = current.items.findIndex((item) => item.id === targetId);
        if (idx === -1) throw new Error(`Unknown task id: "${targetId}"`);
        const nextItems = current.items.slice();
        nextItems[idx] = {
          ...current.items[idx],
          ...(title !== undefined ? { title } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(owner !== undefined ? { owner } : {}),
          ...(blockedBy !== undefined ? { blockedBy } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
          updatedAt: ts
        };
        return {
          objective: objective !== undefined ? objective : current.objective,
          focus: focus !== undefined ? focus : current.focus,
          items: nextItems
        };
      }, { expectedRevision });
      return { ...result, task: result.graph.items.find((item) => item.id === targetId) ?? null };
    },
    listTasks({ status, owner, readyOnly = false } = {}) {
      const graph = this.getGraph();
      const byId = new Map(graph.items.map((item) => [item.id, item]));
      const filterStatus = typeof status === "string" && status.trim() ? status.trim() : null;
      const filterOwner = typeof owner === "string" && owner.trim() ? owner.trim() : null;
      const items = graph.items.filter((item) => {
        if (filterStatus && item.status !== filterStatus) return false;
        if (filterOwner && effectiveOwner(item) !== filterOwner) return false;
        if (readyOnly && (item.status !== "pending" || !item.blockedBy.every((d) => byId.get(d)?.status === "completed"))) {
          return false;
        }
        return true;
      });
      return { graph, items, ...summarizeTaskGraph(graph) };
    },
    restoreSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.items)) return this.clear();
      return commit(() => ({ objective: snapshot.objective, focus: snapshot.focus, items: snapshot.items }));
    },
    clear({ expectedRevision } = {}) {
      return commit(() => ({ objective: undefined, focus: undefined, items: [] }), { expectedRevision });
    }
  };
}
