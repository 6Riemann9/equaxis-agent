import crypto from "node:crypto";
import { PLAN_READ_ONLY_TOOLS } from "#protocol/permission";
import {
  normalizeToolError,
  toolDescriptor,
  wrapToolExecution
} from "./tool-contract.mjs";

const DEFAULT_MAX_CONCURRENCY = 4;
const MUTATING_PLAN_TOOLS = new Set(["todo_write", "task_update", "ask_user"]);

/**
 * 判定任务是否只读：
 * - 显式布尔 `task.readOnly` 优先；
 * - 次之检查 `task.descriptor.sideEffect`；
 * - 未显式声明时仅对协议白名单内的只读工具默认只读，写工具与未知工具默认非只读以防盲目并发。
 */
function resolveTaskReadOnly(task) {
  if (typeof task?.readOnly === "boolean") return task.readOnly;
  const sideEffect = task?.descriptor?.sideEffect;
  if (sideEffect === "read" || sideEffect === "none") return true;
  if (sideEffect === "write" || sideEffect === "side-effect") return false;
  const name = String(task?.toolName ?? "").trim().toLowerCase();
  return PLAN_READ_ONLY_TOOLS.has(name) && !MUTATING_PLAN_TOOLS.has(name);
}

function normalizeTask(task) {
  if (!task || typeof task !== "object") throw new Error("task must be an object");
  const id = String(task.id ?? "").trim();
  const toolName = String(task.toolName ?? "").trim();
  if (!id || !toolName) throw new Error("task id and toolName are required");
  return {
    id,
    toolName,
    dependsOn: [...new Set((task.dependsOn ?? []).map(String))],
    readOnly: resolveTaskReadOnly(task),
    risk: String(task.risk ?? "low"),
    priority: Number.isFinite(Number(task.priority)) ? Number(task.priority) : 0,
    estimatedMs: Math.max(0, Number(task.estimatedMs ?? 0))
  };
}

function assertAcyclic(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) throw new Error(`unknown dependency: ${dependency}`);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error(`dependency cycle detected at: ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  }
  for (const task of tasks) visit(task.id);
}

/** Create deterministic execution waves from a dependency graph. */
export function scheduleTools(input, options = {}) {
  const tasks = input.map(normalizeTask);
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) throw new Error("duplicate task id");
  assertAcyclic(tasks);
  const maxConcurrency = Math.max(1, Math.floor(Number(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const completed = new Set();
  const remaining = new Set(tasks.map((task) => task.id));
  const waves = [];

  while (remaining.size) {
    const ready = [...remaining]
      .map((id) => byId.get(id))
      .filter((task) => task.dependsOn.every((dependency) => completed.has(dependency)))
      .sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id));
    if (!ready.length) throw new Error("unable to make scheduling progress");

    const wave = [];
    // Gather reversible evidence first; isolate writes and high-risk work in their own wave.
    const safeReads = ready.filter((task) => task.readOnly && task.risk !== "high" && task.risk !== "blocked");
    const sideEffect = ready.find((task) => !task.readOnly || task.risk === "high" || task.risk === "blocked");
    if (safeReads.length) wave.push(...safeReads.slice(0, maxConcurrency));
    else if (sideEffect) wave.push(sideEffect);
    for (const task of wave) {
      remaining.delete(task.id);
      completed.add(task.id);
    }
    waves.push(wave);
  }

  return {
    waves: waves.map((wave, index) => ({ wave: index, tasks: wave })),
    waveCount: waves.length,
    maxParallelism: Math.max(0, ...waves.map((wave) => wave.length)),
    estimatedCriticalPathMs: waves.reduce((total, wave) => total + Math.max(...wave.map((task) => task.estimatedMs), 0), 0)
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const body = Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value);
}

/**
 * 为工具执行计划生成稳定的幂等去重键。
 */
export function idempotencyKey(task) {
  if (task.idempotencyKey) return String(task.idempotencyKey);
  const payload = { toolName: task.toolName, args: task.args ?? {}, id: task.id };
  return `eqx-${crypto.createHash("sha256").update(stableJson(payload)).digest("hex").slice(0, 24)}`;
}

/**
 * 内存幂等状态存储，用于重放保护与已完成任务去重。
 */
export class IdempotencyStore {
  constructor() {
    this.values = new Map();
  }

  get(key) { return this.values.get(key); }
  set(key, value) { this.values.set(key, value); }
  clear() { this.values.clear(); }
}

function abortError(reason = "cancelled") {
  const error = new Error(String(reason));
  error.code = "CANCELLED";
  return error;
}

function linkAbort(parentSignal, controller) {
  if (!parentSignal) return () => {};
  const onAbort = () => controller.abort(parentSignal.reason ?? "parent cancelled");
  if (parentSignal.aborted) onAbort();
  else parentSignal.addEventListener("abort", onAbort, { once: true });
  return () => parentSignal.removeEventListener("abort", onAbort);
}

async function runOne(task, executor, options) {
  const key = idempotencyKey(task);
  const cached = options.idempotency.get(key);
  if (cached?.status === "completed") {
    return {
      task,
      status: "deduplicated",
      key,
      result: cached.result,
      ...(cached.outcome ? { outcome: cached.outcome } : {})
    };
  }

  // 同波次并发到达相同 idempotencyKey 时复用在途单飞 Promise，杜绝重复执行
  const existingInFlight = options.inFlight?.get(key);
  if (existingInFlight) {
    const leader = await existingInFlight;
    if (leader.status === "completed") {
      return {
        task,
        status: "deduplicated",
        key,
        result: leader.result,
        ...(leader.outcome ? { outcome: leader.outcome } : {})
      };
    }
    return {
      task,
      status: leader.status,
      key,
      error: leader.error,
      ...(leader.outcome ? { outcome: leader.outcome } : {})
    };
  }

  const executeLeader = async () => {
    const controller = new AbortController();
    const unlink = linkAbort(options.signal, controller);
    const timeout = options.timeoutMs > 0
      ? setTimeout(() => controller.abort(`task timeout after ${options.timeoutMs}ms`), options.timeoutMs)
      : undefined;
    timeout?.unref?.();
    options.controllers.add(controller);

    const isReadOnly = resolveTaskReadOnly(task);
    const descriptor = task.descriptor ?? toolDescriptor({
      name: task.toolName,
      namespace: task.namespace ?? null,
      risk: task.risk ?? "medium",
      sideEffect: isReadOnly ? "read" : "write",
      resultContract: task.resultContract ?? options.resultContracts?.[task.toolName] ?? null
    });

    const wrapped = wrapToolExecution(descriptor, async (_invocation, contractContext) => {
      if (controller.signal.aborted) throw abortError(controller.signal.reason);
      const rawResult = await executor({ ...task, idempotencyKey: key }, {
        signal: contractContext.signal,
        idempotencyKey: key,
        invocation: contractContext.invocation,
        descriptor: contractContext.descriptor
      });
      if (options.resultMiddleware && !descriptor.resultContract) {
        return options.resultMiddleware(task, rawResult, contractContext);
      }
      return rawResult;
    });

    let onAbortReject = null;
    const abortPromise = new Promise((_resolve, reject) => {
      onAbortReject = () => reject(abortError(controller.signal.reason ?? "cancelled"));
      if (controller.signal.aborted) {
        onAbortReject();
      } else {
        controller.signal.addEventListener("abort", onAbortReject, { once: true });
      }
    });
    abortPromise.catch(() => {
      // catch-ok: abortPromise rejection is handled by Promise.race
    });

    try {
      const wrappedPromise = wrapped({
        invocationId: task.invocationId ?? String(task.id ?? key),
        toolName: task.toolName,
        arguments: task.args ?? task.arguments ?? {},
        source: task.source ?? "scheduler",
        risk: task.risk ?? descriptor.risk,
        reason: task.reason ?? null,
        traceRef: key
      }, { signal: controller.signal });
      wrappedPromise.catch(() => {
        // catch-ok: ignore late rejection if a non-cooperative executor settles after timeout/cancel race
      });

      const outcome = await Promise.race([wrappedPromise, abortPromise]);

      if (!outcome.ok) {
        const normalized = normalizeToolError(outcome.error, { aborted: controller.signal.aborted });
        const cancelled = controller.signal.aborted || normalized.cancelled;
        return { task, status: cancelled ? "cancelled" : "failed", key, error: outcome.error, outcome };
      }

      options.idempotency.set(key, { status: "completed", result: outcome.result, outcome });
      return { task, status: "completed", key, result: outcome.result, outcome };
    } catch (error) {
      const normalized = normalizeToolError(error, { aborted: controller.signal.aborted });
      const cancelled = controller.signal.aborted || normalized.cancelled;
      return { task, status: cancelled ? "cancelled" : "failed", key, error: normalized.message };
    } finally {
      if (onAbortReject) controller.signal.removeEventListener("abort", onAbortReject);
      if (timeout) clearTimeout(timeout);
      unlink();
      options.controllers.delete(controller);
    }
  };

  const leaderPromise = executeLeader();
  options.inFlight?.set(key, leaderPromise);
  try {
    return await leaderPromise;
  } finally {
    if (options.inFlight?.get(key) === leaderPromise) {
      options.inFlight.delete(key);
    }
  }
}

async function runWave(tasks, executor, options) {
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length && !options.signal?.aborted) {
      const task = tasks[cursor++];
      results.push(await runOne(task, executor, options));
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.maxConcurrency, tasks.length) }, worker));
  if (options.signal?.aborted) {
    for (const task of tasks.filter((item) => !results.some((result) => result.task.id === item.id))) {
      results.push({ task, status: "cancelled", key: idempotencyKey(task), error: "parent cancelled" });
    }
  }
  return results.sort((left, right) => left.task.id.localeCompare(right.task.id));
}

function readyTasks(tasks, completed) {
  return tasks.filter((task) => (task.dependsOn ?? []).every((dependency) => completed.has(dependency)));
}

/**
 * Execute a plan with bounded workers, cancellation, idempotency, compensation and replanning.
 */
export async function executeToolPlan(initialTasks, executor, options = {}) {
  const settings = {
    maxConcurrency: Math.max(1, Math.floor(options.maxConcurrency ?? 4)),
    timeoutMs: Math.max(0, Number(options.timeoutMs ?? 30000)),
    signal: options.signal,
    idempotency: options.idempotency ?? new IdempotencyStore(),
    inFlight: new Map(),
    controllers: new Set(),
    resultMiddleware: options.resultMiddleware,
    resultContracts: options.resultContracts,
    compensateOnFailure: options.compensateOnFailure !== false,
    compensators: options.compensators ?? {}
  };
  const tasks = new Map(initialTasks.map((task) => [task.id, { ...task, dependsOn: [...(task.dependsOn ?? [])] }]));
  const completed = new Map();
  const failed = new Map();
  const skipped = new Map();
  const executed = [];
  const compensation = [];
  let compensationRan = false;
  let waves = 0;

  const rollback = async () => {
    if (compensationRan || !settings.compensateOnFailure) return compensation;
    compensationRan = true;
    for (const result of [...executed].reverse()) {
      const key = result.task.compensationKey;
      if (!key || typeof settings.compensators[key] !== "function") continue;
      try {
        await settings.compensators[key](
          { ...result.task, idempotencyKey: idempotencyKey(result.task) },
          { signal: settings.signal }
        );
        compensation.push({ taskId: result.task.id, status: "completed" });
      } catch (error) {
        compensation.push({ taskId: result.task.id, status: "failed", error: String(error) });
      }
    }
    return compensation;
  };

  const onAbort = () => settings.controllers.forEach((controller) => controller.abort(settings.signal.reason ?? "parent cancelled"));
  settings.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    try {
      while (true) {
        const remaining = [...tasks.values()].filter((task) => !completed.has(task.id) && !failed.has(task.id) && !skipped.has(task.id));
        if (!remaining.length || settings.signal?.aborted) break;
        const ready = readyTasks(remaining, new Set(completed.keys())).sort((left, right) => {
          const lp = Number.isFinite(Number(left.priority)) ? Number(left.priority) : 0;
          const rp = Number.isFinite(Number(right.priority)) ? Number(right.priority) : 0;
          return rp - lp || String(left.id).localeCompare(String(right.id));
        });
        const blocked = remaining.filter((task) => (task.dependsOn ?? []).some((dependency) => failed.has(dependency) || skipped.has(dependency)));
        for (const task of blocked) skipped.set(task.id, "dependency_failed");
        if (!ready.length) {
          if (blocked.length) continue;
          throw new Error("dynamic plan cannot make progress; check dependencies");
        }
        const safe = ready.filter((task) => resolveTaskReadOnly(task) && task.risk !== "high" && task.risk !== "blocked");
        const wave = safe.length
          ? safe.slice(0, settings.maxConcurrency)
          : [ready.find((task) => !resolveTaskReadOnly(task) || ["high", "blocked"].includes(task.risk)) ?? ready[0]];
        waves += 1;
        const results = await runWave(wave, executor, settings);
        for (const result of results) {
          if (result.status === "completed" || result.status === "deduplicated") {
            completed.set(result.task.id, result);
            if (result.status === "completed") executed.push(result);
          } else failed.set(result.task.id, result);
        }
        if (options.replan) {
          const additions = await options.replan({ completed, failed, skipped, wave: results });
          for (const task of additions ?? []) {
            if (tasks.has(task.id)) throw new Error(`dynamic plan duplicate task: ${task.id}`);
            tasks.set(task.id, { ...task, dependsOn: [...(task.dependsOn ?? [])] });
          }
        }
        if (
          results.some((result) => result.status === "failed" || result.status === "cancelled") &&
          settings.compensateOnFailure
        ) {
          break;
        }
      }
    } catch (planError) {
      await rollback();
      if (planError && typeof planError === "object") {
        planError.compensation = compensation;
      }
      throw planError;
    }

    const cancelled =
      Boolean(settings.signal?.aborted) ||
      (failed.size > 0 && [...failed.values()].every((item) => item.status === "cancelled"));
    if (failed.size > 0 && settings.compensateOnFailure) {
      await rollback();
    }
    return {
      status: cancelled ? "cancelled" : failed.size ? "failed" : "completed",
      waves,
      completed: [...completed.values()],
      failed: [...failed.values()],
      skipped: [...skipped.entries()].map(([taskId, reason]) => ({ taskId, reason })),
      compensation
    };
  } finally {
    settings.signal?.removeEventListener("abort", onAbort);
  }
}
