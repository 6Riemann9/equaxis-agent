/**
 * Equaxis Swarm 编排器的无闭包纯辅助函数模块（零循环依赖）。
 * 提供受控并发器、Worker 环境变量构造、依赖 DAG 校验、上游摘要拼接与状态快照辅助。
 */

import fs from "node:fs";
import path from "node:path";
import { auditChangedPathsOwnership } from "./path-ownership.mjs";

/** 以限定并发数执行异步任务数组，并在首个异常抛出后中止后续认领 */
export async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  let firstError = null;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (firstError) return;
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
  return results;
}

/** 判断 Swarm 非销毁 Worker 是否已全部退出运行与待启动态 */
export function areAllWorkersIdle(ctx) {
  const workers = ctx.store.listWorkers({ includeKilled: false });
  if (workers.length === 0) return false;
  return workers.every((w) => w.state !== "working" && !w.pendingStart);
}

/** 生成当前活跃 Worker 的名称 -> 运行态快照映射 */
export function snapshotWorkerStates(ctx) {
  return Object.fromEntries(
    ctx.store.listWorkers({ includeKilled: false }).map((w) => [w.name, w.pendingStart ? "pending_start" : w.state])
  );
}

/** 为工具响应裁剪 Swarm 看板近况列表，避免单条长消息撑爆上下文 */
export function compactOverviewForTool(overview) {
  if (!overview || typeof overview !== "object") return overview;
  const board = Array.isArray(overview.recentBoard) ? overview.recentBoard : [];
  const recentBoard = board.slice(-10).map((msg) => {
    if (!msg || typeof msg !== "object" || typeof msg.text !== "string" || msg.text.length <= 400) {
      return msg;
    }
    return { ...msg, text: `${msg.text.slice(0, 400)}…` };
  });
  return { ...overview, recentBoard };
}

/** 构造注入 Swarm Worker 子进程的隔离环境变量 */
export function buildWorkerEnv({ resolvedRoot, hubStateDir }, ctx, member, traceContext = {}) {
  const traceId = String(traceContext?.traceId ?? process.env.EQUAXIS_TRACE_ID ?? "").trim();
  const parentSpanId = String(
    traceContext?.spanId ??
      traceContext?.parentSpanId ??
      process.env.EQUAXIS_PARENT_SPAN_ID ??
      process.env.EQUAXIS_SPAN_ID ??
      ""
  ).trim();
  const cargoTargetDir =
    !process.env.CARGO_TARGET_DIR &&
    member.workspaceMode === "worktree" &&
    fs.existsSync(path.join(resolvedRoot, "Cargo.toml"))
      ? path.join(resolvedRoot, "target")
      : "";
  const taskGraphFile = process.env.EQUAXIS_TASK_GRAPH_FILE?.trim() || "";
  return {
    EQUAXIS_SWARM_ID: ctx.swarmId,
    EQUAXIS_SWARM_AGENT: member.name,
    EQUAXIS_SWARM_PARENT: member.parent ?? "coordinator",
    EQUAXIS_SWARM_DEPTH: String(member.depth),
    EQUAXIS_SWARM_PROJECT_ROOT: resolvedRoot,
    EQUAXIS_REQUIRED_EXTENSIONS: "swarm",
    ...(cargoTargetDir ? { CARGO_TARGET_DIR: cargoTargetDir } : {}),
    ...(taskGraphFile ? { EQUAXIS_TASK_GRAPH_FILE: taskGraphFile } : {}),
    ...(hubStateDir ? { EQUAXIS_HUB_STATE_DIR: hubStateDir } : {}),
    ...(traceId ? { EQUAXIS_TRACE_ID: traceId } : {}),
    ...(parentSpanId ? { EQUAXIS_PARENT_SPAN_ID: parentSpanId } : {})
  };
}

/** 判断指定前置依赖 Worker 是否已完成可激活下游依赖者 */
export function isDependencySatisfied(ctx, depName) {
  const dep = ctx.store.getMember(depName);
  if (!dep || dep.pendingStart) return false;
  if (dep.state === "working") return false;
  if (dep.worktreeMerged === true || dep.completed === true) return true;
  if (dep.state === "killed") return false;
  if (dep.state === "stopped" && dep.stoppedReason && dep.stoppedReason !== "stopped") {
    return false;
  }
  return false;
}

/** 校验待创建 Worker 规范与既有成员的 dependsOn 有向无环图，存在未知依赖或环时抛错 */
export function validateDependsOnGraph(ctx, specs) {
  const specNames = new Set(specs.map((s) => s.name));
  const depsMap = new Map();
  for (const existing of ctx.store.listWorkers({ includeKilled: false })) {
    if (existing.dependsOn?.length) depsMap.set(existing.name, [...existing.dependsOn]);
  }
  for (const spec of specs) {
    if (!spec.dependsOn?.length) continue;
    for (const dep of spec.dependsOn) {
      if (dep === spec.name) {
        throw new Error(`Circular dependency detected in swarm: ${spec.name} -> ${spec.name}`);
      }
      if (!specNames.has(dep) && !ctx.store.getMember(dep)) {
        throw new Error(`Worker "${spec.name}" depends on unknown swarm worker "${dep}"`);
      }
    }
    depsMap.set(spec.name, [...spec.dependsOn]);
  }
  const visit = new Map();
  const stack = [];
  const dfs = (node) => {
    visit.set(node, 1);
    stack.push(node);
    for (const dep of depsMap.get(node) ?? []) {
      const st = visit.get(dep) ?? 0;
      if (st === 1) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep].join(" -> ");
        throw new Error(`Circular dependency detected in swarm: ${cycle}`);
      }
      if (st === 0 && depsMap.has(dep)) dfs(dep);
    }
    stack.pop();
    visit.set(node, 2);
  };
  for (const name of depsMap.keys()) {
    if (!visit.get(name)) dfs(name);
  }
}

/** 聚合前置依赖 Worker 的最近完成摘要，作为下游启动提示词前缀 */
export function buildUpstreamDependencyDigest(ctx, depNames) {
  if (!Array.isArray(depNames) || depNames.length === 0) return "";
  const recent = ctx.board.readBoard({ limit: 200 }).messages ?? [];
  const lines = [];
  for (const depName of depNames) {
    const lastDone = [...recent].reverse().find((m) => m.agent === depName && m.kind === "done");
    const lastAny = lastDone ?? [...recent].reverse().find((m) => m.agent === depName);
    if (lastAny?.text) {
      const clipped = lastAny.text.length > 1500 ? `${lastAny.text.slice(0, 1500)}…` : lastAny.text;
      lines.push(`- @${depName} (#${lastAny.seq}): ${clipped}`);
    }
  }
  if (lines.length === 0) return "";
  return `[Upstream Swarm Dependencies Completed]\n${lines.join("\n")}\n\n`;
}

/** 对单个 Worker 的改动路径执行归属边界与跨成员冲突审计 */
export function auditWorkerChangedPaths(ctx, member, changedFiles) {
  if (!member.ownedPaths?.length) return {};
  const peers = ctx.store.listWorkers().filter((w) => w.state !== "killed");
  const result = auditChangedPathsOwnership({
    workerName: member.name,
    ownedPaths: member.ownedPaths,
    changedFiles,
    peerOwnedPathsMap: Object.fromEntries(peers.map((p) => [p.name, p.ownedPaths]))
  });
  const warnings = [
    ...result.outOfBoundsFiles.map((f) => `out_of_bounds: ${f}`),
    ...result.peerConflictFiles.map((f) => `peer_conflict: ${f}`)
  ];
  return { ...result, warnings };
}
