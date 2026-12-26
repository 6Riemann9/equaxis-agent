import crypto from "node:crypto";
import { Value } from "typebox/value";

function now() {
  return new Date().toISOString();
}

function createId(prefix = "agent") {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function abortError(reason = "cancelled") {
  const error = new Error(String(reason));
  error.code = "ABORT_ERR";
  return error;
}

function timeoutError(timeoutMs) {
  const error = new Error(`subagent timed out after ${timeoutMs}ms`);
  error.code = "TIMEOUT";
  return error;
}

/**
 * No-replay retry classification (cloudflare/computer no-replay boundary,
 * 2026-08 trending). A retry must never double-apply a side effect:
 * - pre_dispatch failures (executor rejected before sending) are safe to retry;
 * - ambiguous transport failures (EPIPE/ECONNRESET/…) may have reached the
 *   peer — report, never replay;
 * - everything else keeps the legacy transient-retry behavior.
 */
export const SAFE_RETRY_CODES = new Set([
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_ARG_VALUE",
  "ERR_BAD_ARG_VALUE",
  "ERR_INVALID_URL",
  "VALIDATION",
  "SCHEMA_ERROR",
  "TASK_REJECTED"
]);

export const AMBIGUOUS_RETRY_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_STREAM_DESTROYED",
  "UND_ERR_SOCKET"
]);

// Post-dispatch deterministic failures: the subagent ran (side effects may
// have applied) but its output failed to satisfy the contract. Retrying
// would replay non-idempotent side effects for a result we already have —
// report, never replay (no-replay boundary).
export const POST_DISPATCH_CODES = new Set([
  "SCHEMA",
  "SUBAGENT_EXIT",
  "SUBAGENT_MODEL_ERROR"
]);

export function classifyRetryFailure(error, { attempt = 0 } = {}) {
  const code = String(error?.code ?? "");
  if (code === "ABORT_ERR" || code === "TIMEOUT" || code === "WORKTREE_REQUIRED") {
    return { retry: false, class: "terminal", reason: "cancelled, budget exhausted, or environment precondition failed" };
  }
  if (SAFE_RETRY_CODES.has(code)) {
    return { retry: true, class: "pre_dispatch", reason: "executor rejected before dispatch; side effects cannot have applied" };
  }
  if (AMBIGUOUS_RETRY_CODES.has(code)) {
    return { retry: false, class: "ambiguous", reason: "transport failure after possible dispatch; refusing to replay non-idempotent side effects" };
  }
  if (POST_DISPATCH_CODES.has(code)) {
    return { retry: false, class: "post_dispatch", reason: "subagent ran but its output failed the contract; refusing to replay side effects" };
  }
  return { retry: true, class: "unclassified", reason: `transient executor failure (attempt ${attempt + 1})` };
}

function boundedInteger(value, fallback, { min, max, field }) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${field} must be an integer between ${min} and ${max}`);
  return value;
}

function validateResultSchema(value, schema) {
  if (!schema) return null;
  // TypeBox's Value library compiles plain JSON Schema objects as well as
  // TypeBox schemas, covering nested objects, arrays (items), enums and
  // unions — beyond the flat type/required checks it replaces.
  try {
    if (Value.Check(schema, value)) return null;
    const first = [...Value.Errors(schema, value)][0];
    return first?.message ? `result does not match schema: ${first.message}` : "result does not match schema";
  } catch (error) {
    return `invalid result schema: ${String(error?.message ?? error)}`;
  }
}

const DEFAULT_SUBAGENT_TIMEOUT_MS = 300_000;
const MAX_UPSTREAM_ITEM_CHARS = 4000;
const MAX_UPSTREAM_TOTAL_CHARS = 12000;

/**
 * 解析子代理文本输出：支持直接 JSON 或 Markdown ```json ... ``` 代码块解包；
 * 普通文本原样裁剪返回。
 */
export function unwrapStructuredOutput(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return trimmed;
  try {
    return JSON.parse(trimmed);
  } catch {
    // catch-ok: 非裸 JSON 时继续尝试提取 Markdown fenced JSON 块
  }
  const matches = [...trimmed.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i][1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // catch-ok: 代码块不是合法 JSON 时继续检查前序代码块
    }
  }
  return trimmed;
}

function formatUpstreamResultsBlock(depTasks) {
  const sections = [];
  let totalChars = 0;
  for (const dep of depTasks) {
    if (!dep || dep.status !== "completed" || dep.result === null || dep.result === undefined) continue;
    const rawBody = typeof dep.result === "string" ? dep.result.trim() : JSON.stringify(dep.result, null, 2);
    if (!rawBody) continue;
    const clipped =
      rawBody.length > MAX_UPSTREAM_ITEM_CHARS
        ? `${rawBody.slice(0, MAX_UPSTREAM_ITEM_CHARS)}\n... [truncated ${rawBody.length - MAX_UPSTREAM_ITEM_CHARS} chars]`
        : rawBody;
    const section = `### [${dep.label}] (${dep.id})\n${clipped}`;
    if (totalChars + section.length > MAX_UPSTREAM_TOTAL_CHARS) {
      const remaining = MAX_UPSTREAM_TOTAL_CHARS - totalChars;
      if (remaining > 120) {
        sections.push(`${section.slice(0, remaining)}\n... [upstream budget reached]`);
      }
      break;
    }
    sections.push(section);
    totalChars += section.length + 2;
  }
  if (sections.length === 0) return "";
  return `<upstream_results>\n${sections.join("\n\n")}\n</upstream_results>`;
}

/** Parse a reviewer result into { status, verdict, issues }. */
export function parseReviewVerdict(value) {
  const verdict = typeof value?.verdict === "string" ? value.verdict.toUpperCase() : null;
  if (verdict === "OKAY") return { status: "okay", verdict: "OKAY", issues: [] };
  if (verdict === "REJECT") {
    const issues = Array.isArray(value?.issues) ? value.issues.map(String).slice(0, 10) : [];
    return { status: "reject", verdict: "REJECT", issues };
  }
  return { status: "error", verdict: null, issues: ["reviewer returned no OKAY/REJECT verdict"] };
}

/**
 * MARC v1 (arXiv 2608.13476) stage-level failure attribution: every failure
 * is attributed to the execution stage it occurred in plus a failure kind,
 * so pipelines can answer "which stage contributes the most failures"
 * instead of treating a multi-agent run as one opaque failure.
 *
 * Stages: scheduling (dependency/queueing), execution (run/retry/timeout),
 * finalization (result-schema validation).
 */
export function classifyFailure(task) {
  const error = String(task?.error ?? "");
  const code = task?.errorCode ?? null;
  const status = task?.status;
  if (status === "cancelled" || code === "ABORT_ERR") return { phase: "execution", kind: "cancelled" };
  if (code === "TIMEOUT") return { phase: "execution", kind: "timeout" };
  if (code === "SUBAGENT_MODEL_ERROR") return { phase: "execution", kind: "model_error" };
  if (code === "SCHEMA") return { phase: "finalization", kind: "schema" };
  if (error.startsWith("dependency did not complete")) return { phase: "scheduling", kind: "dependency" };
  return { phase: "execution", kind: "executor" };
}

export class SubagentRuntime {
  constructor(options = {}) {
    this.executor = options.executor ?? (async () => ({ ok: true }));
    this.verifyEvidence = options.verifyEvidence ?? null;
    this.onTaskComplete = options.onTaskComplete ?? null;
    this.maxConcurrent = options.maxConcurrent ?? 2;
    this.trace = options.trace ?? (() => {});
    this.wisdomPreamble = typeof options.wisdomPreamble === "function" ? options.wisdomPreamble : null;
    this.defaultTimeoutMs = options.defaultTimeoutMs === undefined ? DEFAULT_SUBAGENT_TIMEOUT_MS : options.defaultTimeoutMs;
    this.defaultReviewTimeoutMs = options.defaultReviewTimeoutMs ?? null;
    this.defaultMaxRetries = options.defaultMaxRetries ?? 1;
    this.stateStore = options.stateStore ?? null;
    this.tasks = new Map();
    this.inboxes = new Map();
    this.active = 0;
    this.queue = [];
    // Per-model concurrency buckets (oh-my-opencode inspiration): parallel
    // DAG branches often exceed a single provider's quota; bucket limits let
    // one model saturate its quota while another model's tasks keep running.
    this.defaultModelKey = options.defaultModelKey ?? "default";
    this.modelConcurrency = options.modelConcurrency ?? {};
    // Category routing (oh-my-opencode): schedule/spawn nodes declare a work
    // category ("deep"/"quick"/...) instead of a model; the harness maps the
    // category to a model key via this table. Explicit request.model wins.
    this.categoryRoutes = options.categoryRoutes ?? {};
    // Terminal-task retention: keep the newest N settled tasks so long
    // sessions do not grow this.tasks (and their AbortControllers, and any
    // abort listeners hanging off them) without bound.
    this.terminalRetention = Math.max(1, Number(options.terminalRetention ?? 200));
    this.activeByModel = new Map();
    this._storeEpoch = 0;
    this.#restoreSnapshots();
  }

  #notifyComplete(task) {
    if (!task || task._completeNotified) return;
    if (task._storeEpoch !== undefined && task._storeEpoch !== this._storeEpoch) {
      task._completeNotified = true;
      return;
    }
    task._completeNotified = true;
    if (this.onTaskComplete) {
      try {
        this.onTaskComplete(task);
      } catch {
        // catch-ok: 完成回调/通知属于尽力而为扩展点，绝不阻断任务收尾与队列排空
      }
    }
  }

  /** 运行期按新工作区重配置状态库、执行器与并发预算。 */
  reconfigure(options = {}) {
    if ("stateStore" in options) {
      const nextStore = options.stateStore ?? null;
      const storeChanged = nextStore !== this.stateStore;
      if (storeChanged) {
        const oldStore = this.stateStore;
        this._storeEpoch += 1;
        // 切工作区时清理旧工作区任务映射与队列，并中止旧在途任务防止污染新状态库
        for (const prevTask of this.tasks.values()) {
          if (!["completed", "failed", "cancelled"].includes(prevTask.status)) {
            if (prevTask.status === "running") {
              prevTask.controller.abort("workspace switched");
            } else {
              prevTask.status = "cancelled";
              prevTask.completedAt = now();
              prevTask.error = "workspace switched";
              prevTask.failurePhase = "execution";
              prevTask.failureKind = "cancelled";
              try {
                oldStore?.record?.("cancelled", prevTask);
              } catch {
                // catch-ok: 切换工作区时向旧状态库补记取消状态失败不阻断重配置
              }
              prevTask.resolve?.();
            }
          }
        }
        this.queue = [];
        this.tasks.clear();
        this.inboxes.clear();
      }
      this.stateStore = nextStore;
      if ((storeChanged || this.tasks.size === 0) && this.stateStore) {
        this.#restoreSnapshots();
      }
    }
    if (typeof options.executor === "function") {
      this.executor = options.executor;
    }
    if (options.maxConcurrent !== undefined) {
      this.maxConcurrent = options.maxConcurrent;
    }
    if ("defaultTimeoutMs" in options) {
      this.defaultTimeoutMs = options.defaultTimeoutMs === undefined ? DEFAULT_SUBAGENT_TIMEOUT_MS : options.defaultTimeoutMs;
    }
    if ("defaultReviewTimeoutMs" in options) {
      this.defaultReviewTimeoutMs = options.defaultReviewTimeoutMs ?? null;
    }
    if (options.defaultMaxRetries !== undefined) {
      this.defaultMaxRetries = options.defaultMaxRetries;
    }
    if (options.modelConcurrency !== undefined) {
      this.modelConcurrency = options.modelConcurrency ?? {};
    }
    if (options.categoryRoutes !== undefined) {
      this.categoryRoutes = options.categoryRoutes ?? {};
    }
    this.#drain();
  }

  #restoreSnapshots() {
    const snapshots = this.stateStore?.loadSnapshots?.() ?? [];
    for (const snapshot of snapshots) {
      if (!snapshot?.id || this.tasks.has(snapshot.id)) continue;
      // In-flight work cannot be resumed after a restart: keep it visible as
      // failed (with the reason) instead of dropping it silently. Blocked
      // dependents of a failed task are failed by #releaseBlocked, so nothing
      // becomes an orphan.
      const terminal = ["completed", "failed", "cancelled"].includes(snapshot.status);
      const status = terminal ? snapshot.status : "failed";
      const task = {
        id: snapshot.id,
        label: snapshot.label ?? snapshot.id,
        prompt: "",
        schema: null,
        dependencies: [...(snapshot.dependencies ?? [])],
        traceId: snapshot.traceId,
        timeoutMs: snapshot.timeoutMs ?? null,
        maxRetries: snapshot.maxRetries ?? 0,
        attempts: snapshot.attempts ?? 0,
        status,
        createdAt: snapshot.createdAt ?? now(),
        startedAt: snapshot.startedAt ?? null,
        completedAt: terminal ? snapshot.completedAt ?? null : now(),
        result: snapshot.result ?? null,
        error: terminal ? snapshot.error ?? null : `interrupted by restart (was ${snapshot.status})`,
        controller: new AbortController(),
        promise: null,
        restored: true
      };
      task.promise = Promise.resolve();
      task.resolve = () => {};
      this.tasks.set(task.id, task);
      if (!terminal) {
        // Persist the interrupted-by-restart failure so the snapshot no
        // longer claims the task is running/queued on every restart.
        task.failurePhase = "execution";
        task.failureKind = "interrupted";
        try {
          this.stateStore?.record?.("failed", task);
        } catch {
          // catch-ok: 重启修复中断任务状态时持久化失败不阻断恢复加载
        }
      }
    }
  }

  #record(event, task) {
    if (task._storeEpoch !== undefined && task._storeEpoch !== this._storeEpoch) {
      return;
    }
    try {
      if (event === "failed" || event === "cancelled") {
        if (!task.failurePhase || !task.failureKind) {
          const attribution = classifyFailure(task);
          task.failurePhase = attribution.phase;
          task.failureKind = attribution.kind;
        }
      }
      this.stateStore?.record?.(event, task);
    } catch (error) {
      this.trace("subagent_persistence_failed", { id: task.id, traceId: task.traceId, error: String(error?.message ?? error) });
    }
  }

  /** Deliver a message to another subagent's inbox (peer messaging). */
  send(toId, message) {
    if (!this.tasks.has(toId)) throw new Error(`unknown subagent: ${toId}`);
    if (!this.inboxes.has(toId)) this.inboxes.set(toId, []);
    this.inboxes.get(toId).push({ from: "parent", ts: now(), message });
    this.trace("subagent_message_sent", { to: toId });
  }

  /** Read and drain a subagent's queued messages. */
  messages(id) {
    const inbox = this.inboxes.get(id) ?? [];
    this.inboxes.set(id, []);
    return inbox;
  }

  /** True when the task is finished and may be depended on by later tasks. */
  #isSettled(id) {
    const task = this.tasks.get(id);
    return task ? ["completed", "failed", "cancelled"].includes(task.status) : false;
  }

  #dependenciesSatisfied(task) {
    return (task.dependencies ?? []).every((dep) => {
      const depTask = this.tasks.get(dep);
      return depTask && depTask.status === "completed";
    });
  }

  spawn(request = {}) {
    if (!request.prompt || typeof request.prompt !== "string") throw new Error("subagent prompt is required");
    const id = request.id ?? createId("subagent");
    if (this.tasks.has(id)) throw new Error(`subagent already exists: ${id}`);
    const dependencies = [...(request.dependencies ?? [])];
    for (const dep of dependencies) {
      if (!this.tasks.has(dep)) throw new Error(`unknown dependency: ${dep}`);
    }
    // Wisdom accumulation (oh-my-opencode): when this task depends on
    // already-finished tasks and a wisdom root is given, prepend their
    // persisted summaries so serial batches reuse lessons. Best-effort.
    let prompt = request.prompt;
    if (this.wisdomPreamble && request.wisdomRoot && dependencies.length) {
      try {
        const preamble = this.wisdomPreamble({ projectRoot: request.wisdomRoot, taskIds: dependencies });
        if (preamble) prompt = `${preamble}\n\n${prompt}`;
      } catch {
        // catch-ok: 读取前置任务智慧摘要尽力而为，失败时不阻断子代理派生
      }
    }
    const controller = new AbortController();
    const timeoutMs = request.timeoutMs === null || (request.timeoutMs === undefined && this.defaultTimeoutMs === null)
      ? null // explicit "no default timeout" (config allows budgets.timeoutMs: null)
      : boundedInteger(request.timeoutMs, this.defaultTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS, { min: 100, max: 600_000, field: "subagent timeoutMs" });
    const maxRetries = boundedInteger(request.maxRetries, this.defaultMaxRetries, { min: 0, max: 5, field: "subagent maxRetries" });
    const traceId = request.traceId ?? createId("trace");
    const task = {
      id,
      label: request.label ?? id,
      prompt,
      category: request.category ?? null,
      role: request.role ?? null,
      model: request.model ?? this.categoryRoutes[request.category]?.model ?? null,
      provider: request.provider ?? null,
      workspace: request.workspace ?? null,
      worktree: null,
      sessionId: request.sessionId ?? null,
      taskId: request.taskId ?? null,
      _storeEpoch: this._storeEpoch,
      _completeNotified: false,
      reviewPrompt: request.reviewPrompt ?? null,
      reviewTimeoutMs: Number.isFinite(Number(request.reviewTimeoutMs)) && Number(request.reviewTimeoutMs) > 0
        ? Math.floor(Number(request.reviewTimeoutMs))
        : null,
      review: null,
      upstreamInjected: false,
      modelKey: request.model ?? this.categoryRoutes[request.category]?.model ?? this.defaultModelKey,
      allowedTools: Array.isArray(request.allowedTools) ? [...request.allowedTools] : null,
      extraExtensions: Array.isArray(request.extraExtensions) ? [...request.extraExtensions] : null,
      schema: request.schema ?? null,
      dependencies,
      traceId,
      timeoutMs,
      maxRetries,
      attempts: 0,
      status: dependencies.length ? "blocked" : "queued",
      createdAt: now(),
      startedAt: null,
      completedAt: null,
      result: null,
      error: null,
      controller,
      promise: null
    };
    task.promise = new Promise((resolve) => {
      task.resolve = resolve;
    });
    this.tasks.set(id, task);
    if (task.status === "blocked") {
      this.trace("subagent_blocked", { id, traceId, dependencies: task.dependencies });
      this.#record("blocked", task);
    } else {
      this.queue.push(task);
      this.trace("subagent_queued", { id, traceId, label: task.label });
      this.#record("queued", task);
    }
    this.#releaseBlocked();
    this.#drain();
    return this.status(id);
  }

  status(id) {
    const task = this.tasks.get(id);
    if (!task) return null;
    return {
      id: task.id,
      label: task.label,
      role: task.role ?? null,
      model: task.model ?? null,
      modelKey: task.modelKey ?? null,
      category: task.category ?? null,
      workspace: task.workspace ?? null,
      worktree: task.worktree ?? null,
      status: task.status,
      dependencies: [...(task.dependencies ?? [])],
      traceId: task.traceId,
      timeoutMs: task.timeoutMs,
      maxRetries: task.maxRetries,
      attempts: task.attempts,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      result: task.result,
      error: task.error,
      errorCode: task.errorCode ?? null,
      failurePhase: task.failurePhase ?? null,
      failureKind: task.failureKind ?? null,
      evidence: task.evidence ?? null,
      review: task.review ?? null,
      ...(task.taskId ? { taskId: task.taskId } : {}),
      ...(task.usage ? { usage: task.usage } : {})
    };
  }

  async wait(id, options = {}) {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`unknown subagent: ${id}`);
    const signal = options?.signal;
    const rawTimeout = options?.timeoutMs;
    const hasTimeout = rawTimeout !== undefined && rawTimeout !== null && Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0;
    if (!signal && !hasTimeout) {
      await task.promise;
      return this.status(id);
    }
    if (this.#isSettled(id)) {
      return this.status(id);
    }
    if (signal?.aborted) {
      throw abortError(signal.reason ?? "wait aborted");
    }
    let timer = null;
    let onAbort = null;
    try {
      const outcome = await new Promise((resolve, reject) => {
        let finished = false;
        const finish = (fn, value) => {
          if (finished) return;
          finished = true;
          fn(value);
        };
        task.promise.then(
          () => finish(resolve, { timedOut: false }),
          (err) => finish(reject, err)
        );
        if (signal) {
          onAbort = () => finish(reject, abortError(signal.reason ?? "wait aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
        }
        if (hasTimeout) {
          timer = setTimeout(() => finish(resolve, { timedOut: true }), Math.max(1, Number(rawTimeout)));
        }
      });
      const snap = this.status(id);
      return outcome?.timedOut ? { ...snap, waitTimedOut: true } : snap;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  cancel(id, reason = "cancelled") {
    const task = this.tasks.get(id);
    if (!task) return null;
    if (["completed", "failed", "cancelled"].includes(task.status)) return this.status(id);
    if (task.status === "queued" || task.status === "blocked") {
      const wasQueued = task.status === "queued";
      this.queue = this.queue.filter((item) => item.id !== id);
      task.status = "cancelled";
      task.completedAt = now();
      task.error = String(reason);
      this.trace("subagent_cancelled", { id, traceId: task.traceId, reason: String(reason), queued: wasQueued });
      this.#record("cancelled", task);
      this.#notifyComplete(task);
      task.resolve();
      this.#pruneTerminal();
      this.#drain();
      return this.status(id);
    }
    task.controller.abort(reason);
    return this.status(id);
  }

  list() {
    return [...this.tasks.values()].map((task) => this.status(task.id));
  }

  /**
   * Declaratively schedule a DAG of subagents. Each node is a spawn request
   * with an optional `dependsOn` array of sibling node names. Nodes may be
   * declared in any order: Kahn topological sort validates acyclicity and
   * spawns upstream nodes first, while returning statuses in the input order.
   */
  schedule(nodes, options = {}) {
    if (!Array.isArray(nodes)) throw new Error("schedule requires a node array");
    const ids = new Map();
    const nodeByName = new Map();
    for (const node of nodes) {
      if (!node?.name || typeof node.name !== "string") throw new Error("each schedule node requires a name");
      if (nodeByName.has(node.name)) throw new Error(`duplicate schedule node name: ${node.name}`);
      nodeByName.set(node.name, node);
      ids.set(node.name, createId(node.name));
    }

    // Kahn 拓扑排序 + 环路检测：允许调用方以任意声明顺序编排 DAG
    const inDegree = new Map();
    const dependents = new Map();
    for (const node of nodes) {
      inDegree.set(node.name, 0);
      dependents.set(node.name, []);
    }
    for (const node of nodes) {
      const uniqueDeps = [...new Set(node.dependsOn ?? [])];
      for (const dep of uniqueDeps) {
        if (!ids.has(dep)) throw new Error(`schedule node ${node.name} depends on unknown ${dep}`);
        if (dep === node.name) {
          throw new Error(`Circular dependency detected in subagent schedule: ${node.name} -> ${node.name}`);
        }
        inDegree.set(node.name, (inDegree.get(node.name) ?? 0) + 1);
        dependents.get(dep).push(node.name);
      }
    }
    const readyQueue = [];
    for (const node of nodes) {
      if (inDegree.get(node.name) === 0) readyQueue.push(node.name);
    }
    const topoNames = [];
    while (readyQueue.length > 0) {
      const current = readyQueue.shift();
      topoNames.push(current);
      for (const nextName of dependents.get(current) ?? []) {
        const nextDeg = (inDegree.get(nextName) ?? 1) - 1;
        inDegree.set(nextName, nextDeg);
        if (nextDeg === 0) readyQueue.push(nextName);
      }
    }
    if (topoNames.length < nodes.length) {
      const cyclic = nodes.map((n) => n.name).filter((name) => !topoNames.includes(name));
      throw new Error(`Circular dependency detected in subagent schedule: ${cyclic.join(" -> ")}`);
    }

    const spawnedByName = new Map();
    for (const name of topoNames) {
      const node = nodeByName.get(name);
      const id = ids.get(name);
      const dependencies = [...new Set(node.dependsOn ?? [])].map((dep) => ids.get(dep));
      // Wisdom accumulation (oh-my-opencode): prepend the wisdom of finished
      // dependencies so serial batches reuse lessons instead of re-tripping
      // the same pitfalls. Best-effort; missing wisdom adds nothing.
      let prompt = node.prompt;
      if (this.wisdomPreamble && options.wisdomRoot && dependencies.length) {
        try {
          const preamble = this.wisdomPreamble({ projectRoot: options.wisdomRoot, taskIds: dependencies });
          if (preamble) prompt = `${preamble}\n\n${prompt}`;
        } catch {
          // catch-ok: 读取编排依赖智慧摘要尽力而为，缺失时直接运行原提示词
        }
      }
      spawnedByName.set(
        name,
        this.spawn({
          id,
          label: node.name,
          prompt,
          schema: node.schema,
          model: node.model,
          provider: node.provider,
          category: node.category,
          role: node.role,
          workspace: node.workspace,
          allowedTools: node.allowedTools,
          extraExtensions: node.extraExtensions,
          timeoutMs: node.timeoutMs,
          maxRetries: node.maxRetries,
          traceId: node.traceId,
          sessionId: node.sessionId ?? options.sessionId ?? null,
          taskId: node.taskId,
          reviewPrompt: node.reviewPrompt,
          dependencies
        })
      );
    }
    return nodes.map((node) => spawnedByName.get(node.name));
  }

  /** Wait for every listed subagent (sharing optional timeoutMs/signal) and return their statuses. */
  async waitAll(ids, options = {}) {
    const signal = options?.signal;
    const rawTimeout = options?.timeoutMs;
    const hasTimeout = rawTimeout !== undefined && rawTimeout !== null && Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0;
    if (!signal && !hasTimeout) {
      const statuses = [];
      for (const id of ids) statuses.push(await this.wait(id));
      return statuses;
    }
    const deadline = hasTimeout ? Date.now() + Math.max(1, Number(rawTimeout)) : null;
    return await Promise.all(
      ids.map((id) => {
        const remaining = deadline !== null ? Math.max(1, deadline - Date.now()) : undefined;
        return this.wait(id, { signal, ...(remaining !== undefined ? { timeoutMs: remaining } : {}) });
      })
    );
  }

  /** Promote blocked tasks whose dependencies have all completed into the queue. */
  #releaseBlocked() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const task of this.tasks.values()) {
        if (task.status !== "blocked") continue;
        const failedDependency = (task.dependencies ?? []).find((dep) => {
          const depTask = this.tasks.get(dep);
          return depTask && ["failed", "cancelled"].includes(depTask.status);
        });
        if (failedDependency) {
          task.status = "failed";
          task.completedAt = now();
          task.error = `dependency did not complete: ${failedDependency}`;
          task.failurePhase = "scheduling";
          task.failureKind = "dependency";
          this.trace("subagent_failed", { id: task.id, traceId: task.traceId, error: task.error });
          this.#record("failed", task);
          this.#notifyComplete(task);
          task.resolve();
          progressed = true;
          continue;
        }
        if (this.#dependenciesSatisfied(task)) {
          if (!task.upstreamInjected && (task.dependencies?.length ?? 0) > 0) {
            const depTasks = task.dependencies.map((depId) => this.tasks.get(depId)).filter(Boolean);
            const upstreamBlock = formatUpstreamResultsBlock(depTasks);
            if (upstreamBlock) {
              task.prompt = `${upstreamBlock}\n\n${task.prompt}`;
            }
            task.upstreamInjected = true;
          }
          task.status = "queued";
          this.queue.push(task);
          this.trace("subagent_unblocked", { id: task.id, traceId: task.traceId, dependencies: task.dependencies });
          this.#record("queued", task);
          progressed = true;
        }
      }
    }
  }

  #drain() {
    this.#releaseBlocked();
    while (this.active < this.maxConcurrent && this.queue.length) {
      // Pick the first queued task whose model bucket has capacity; tasks
      // behind a saturated bucket wait but never block other buckets.
      let picked = -1;
      for (let index = 0; index < this.queue.length; index += 1) {
        const candidate = this.queue[index];
        const bucketLimit = this.modelConcurrency[candidate.modelKey] ?? Infinity;
        const bucketActive = this.activeByModel.get(candidate.modelKey) ?? 0;
        if (bucketActive < bucketLimit) {
          picked = index;
          break;
        }
      }
      if (picked === -1) break;
      const [task] = this.queue.splice(picked, 1);
      this.#run(task);
    }
  }

  /** Keep the newest terminal tasks; drop the oldest settled ones. */
  #pruneTerminal() {
    if (this.tasks.size <= this.terminalRetention) return;
    const terminal = [...this.tasks.entries()]
      .filter(([, task]) => ["completed", "failed", "cancelled"].includes(task.status))
      .sort((a, b) => {
        const byTime = String(a[1].completedAt ?? "").localeCompare(String(b[1].completedAt ?? ""));
        return byTime !== 0 ? byTime : a[0].localeCompare(b[0]);
      });
    const excess = this.tasks.size - this.terminalRetention;
    for (let index = 0; index < Math.min(excess, terminal.length); index += 1) {
      const [id] = terminal[index];
      // Never drop tasks other tasks still depend on (dependencies are
      // settled before dependents run, so this is a safety net only).
      const dependedOn = [...this.tasks.values()].some((task) => (task.dependencies ?? []).includes(id));
      if (!dependedOn) this.tasks.delete(id);
    }
  }

  /** Independent reviewer pass (oh-my-opencode dual-review gate). */
  async #runReview(task, result) {
    const reviewTask = {
      id: `review-${task.id}`,
      label: `review:${task.label}`,
      prompt: `${task.reviewPrompt}\n\n--- result to review ---\n${String(typeof result === "string" ? result : JSON.stringify(result)).slice(0, 12000)}`,
      schema: null,
      traceId: task.traceId,
      attempt: 1,
      timeoutMs: task.reviewTimeoutMs ?? this.defaultReviewTimeoutMs ?? Math.max(10000, task.timeoutMs ?? 60000),
      isReview: true
    };
    // The review runs under its own timeout (a hung reviewer must not hold
    // the concurrency slot or block wait() forever) and honors cancellation.
    // The reviewer child is aborted on timeout so it cannot linger as an
    // orphan after the race is lost.
    if (task.controller.signal.aborted) {
      throw abortError(task.controller.signal.reason);
    }
    const reviewController = new AbortController();
    const onParentAbort = () => reviewController.abort(task.controller.signal.reason);
    task.controller.signal.addEventListener("abort", onParentAbort, { once: true });
    const reviewTimeoutMs = reviewTask.timeoutMs;
    let timeoutHandle = null;
    let reviewSettled = false;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reviewController.abort("review timed out");
        reject(new Error("review timed out"));
      }, reviewTimeoutMs);
    });
    // 预挂空错误处理器防止超时/竞态败方在 race 返回后异步 reject 引发 UnhandledPromiseRejection
    timeoutPromise.catch(() => {});
    const reviewExecPromise = Promise.resolve().then(() =>
      this.executor(reviewTask, { signal: reviewController.signal })
    );
    reviewExecPromise.catch(() => {});
    try {
      // 复用当前任务已持有的执行槽位（attempt 已完成，串行进入 review），
      // 避免对同一运行中的子任务重复累加 this.active 并绕过 maxConcurrent。
      const reviewResult = await Promise.race([reviewExecPromise, timeoutPromise]);
      reviewSettled = true;
      // Production executor resolves the transport wrapper {ok, output, ...};
      // unwrap the reviewer's stdout (including fenced JSON blocks) before parsing the verdict.
      const payload = reviewResult && typeof reviewResult === "object" && "output" in reviewResult
        ? unwrapStructuredOutput(reviewResult.output)
        : reviewResult;
      if (task.controller.signal.aborted) throw abortError(task.controller.signal.reason);
      return parseReviewVerdict(payload);
    } catch (error) {
      if (!reviewController.signal.aborted) {
        reviewController.abort(error instanceof Error ? error.message : "review failed");
      }
      if (task.controller.signal.aborted) throw abortError(task.controller.signal.reason);
      return { status: "error", verdict: null, issues: [`review failed: ${String(error?.message ?? error)}`] };
    } finally {
      clearTimeout(timeoutHandle);
      task.controller.signal.removeEventListener("abort", onParentAbort);
      if (!reviewSettled && !reviewController.signal.aborted) {
        reviewController.abort("review cleanup");
      }
    }
  }

  async #run(task) {
    this.active += 1;
    const modelKey = task.modelKey ?? this.defaultModelKey;
    this.activeByModel.set(modelKey, (this.activeByModel.get(modelKey) ?? 0) + 1);
    task.status = "running";
    task.startedAt = now();
    this.trace("subagent_started", { id: task.id, traceId: task.traceId, label: task.label });
    this.#record("started", task);
    try {
      while (true) {
        task.attempts += 1;
        try {
          const result = await this.#executeAttempt(task);
          if (task.controller.signal.aborted) throw abortError(task.controller.signal.reason);
          const schemaError = validateResultSchema(result, task.schema);
          if (schemaError) {
            const error = new Error(schemaError);
            error.code = "SCHEMA";
            throw error;
          }
          // Vero (arXiv 2608.13522) audit principle: completion claims must be
          // machine-checkable. When a verifier is configured, the subagent's
          // claimed evidence (files, artifacts) is checked and the outcome is
          // recorded on the task — audit, not a gate: a failed verification
          // flags the claim without failing the run.
          if (this.verifyEvidence) {
            try {
              const verdict = await this.verifyEvidence(task, result);
              task.evidence = verdict?.ok === false
                ? { status: "unverified", issues: Array.isArray(verdict.issues) ? verdict.issues : [String(verdict.reason ?? "evidence check failed")] }
                : { status: "verified", issues: [] };
            } catch (error) {
              task.evidence = { status: "unverified", issues: [`evidence verifier error: ${String(error?.message ?? error)}`] };
            }
            this.trace(task.evidence.status === "verified" ? "subagent_evidence_verified" : "subagent_evidence_unverified", { id: task.id, traceId: task.traceId, issues: task.evidence.issues });
          }
          // Dual-review gate (oh-my-opencode Momus+Oracle): when a review
          // prompt is configured, an independent reviewer pass runs against
          // the result. The verdict (OKAY/REJECT) is recorded on the task —
          // the run stays completed; the caller decides what REJECT means.
          if (task.reviewPrompt) {
            task.review = await this.#runReview(task, result);
            this.trace(task.review.status === "okay" ? "subagent_review_okay" : "subagent_review_reject", { id: task.id, traceId: task.traceId, issues: task.review.issues });
          }
          task.status = "completed";
          task.result = result;
          task.error = null; // a retried task that eventually succeeds must not carry stale failure text
          task.errorCode = null;
          this.trace("subagent_completed", { id: task.id, traceId: task.traceId, attempts: task.attempts });
          break;
        } catch (error) {
          // Timeouts are terminal: the budget is exhausted, so retrying with
          // the same timeout would only double the wait. Retries are for
          // transient executor failures, not for budget exhaustion.
          const cancelled = task.controller.signal.aborted || error?.code === "ABORT_ERR" || error?.code === "TIMEOUT";
          if (cancelled || task.attempts > task.maxRetries) throw error;
          // No-replay boundary (cloudflare/computer): an ambiguous transport
          // failure may have reached the executor, so a retry could double-apply
          // non-idempotent side effects — report instead of replaying.
          const policy = classifyRetryFailure(error, { attempt: task.attempts });
          if (!policy.retry) {
            const annotated = new Error(`${String(error?.message ?? error)} [no-replay: ${policy.reason}]`, { cause: error });
            annotated.code = String(error?.code ?? "NO_REPLAY");
            this.trace("subagent_retry_skipped", { id: task.id, traceId: task.traceId, attempt: task.attempts, class: policy.class, reason: policy.reason, code: annotated.code });
            throw annotated;
          }
          task.error = String(error?.message ?? error);
          this.trace("subagent_retry", { id: task.id, traceId: task.traceId, attempt: task.attempts, error: task.error });
          this.#record("retry", task);
        }
      }
    } catch (error) {
      const cancelled = task.controller.signal.aborted || error?.code === "ABORT_ERR";
      task.status = cancelled ? "cancelled" : "failed";
      task.error = String(error?.message ?? error);
      task.errorCode = error?.code ?? null;
      this.trace(cancelled ? "subagent_cancelled" : "subagent_failed", { id: task.id, traceId: task.traceId, attempts: task.attempts, error: task.error, code: task.errorCode });
    } finally {
      task.completedAt = now();
      this.#record(task.status, task);
      this.active -= 1;
      this.activeByModel.set(modelKey, Math.max(0, (this.activeByModel.get(modelKey) ?? 1) - 1));
      this.#notifyComplete(task);
      task.resolve();
      this.#pruneTerminal();
      this.#drain();
    }
  }

  #executeAttempt(task) {
    const attemptController = new AbortController();
    const relayAbort = () => attemptController.abort(task.controller.signal.reason);
    task.controller.signal.addEventListener("abort", relayAbort, { once: true });
    let timedOut = false;
    const timer = task.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          attemptController.abort(`timeout after ${task.timeoutMs}ms`);
        }, task.timeoutMs)
      : null;
    return Promise.resolve()
      .then(() => {
        if (attemptController.signal.aborted) throw abortError(attemptController.signal.reason);
        return this.executor({
        id: task.id,
        label: task.label,
        prompt: task.prompt,
        schema: task.schema,
        role: task.role ?? null,
        model: task.model ?? null,
        provider: task.provider ?? null,
        workspace: task.workspace ?? null,
        allowedTools: task.allowedTools ?? null,
        ...(Array.isArray(task.extraExtensions) && task.extraExtensions.length > 0
          ? { extraExtensions: [...task.extraExtensions] }
          : {}),
        traceId: task.traceId,
        attempt: task.attempts,
        timeoutMs: task.timeoutMs
      }, { signal: attemptController.signal });
      })
      .then((value) => {
        if (value && typeof value === "object" && value.worktree) {
          task.worktree = value.worktree;
        }
        if (value && typeof value === "object" && value.usage) {
          task.usage = value.usage;
        }
        // Unwrap the transport envelope: production executors resolve
        // { ok, id, label, output, stderr } where output is the subagent's
        // reply text (possibly fenced ```json ... ```). Downstream consumers
        // (schema validation, evidence verification, review, wisdom) must see
        // the actual parsed value rather than the envelope.
        if (value && typeof value === "object" && typeof value.output === "string" && value.output.trim()) {
          return unwrapStructuredOutput(value.output);
        }
        return value;
      })
      .catch((error) => {
        if (error && typeof error === "object" && error.worktree) {
          task.worktree = error.worktree;
        }
        if (timedOut) throw timeoutError(task.timeoutMs);
        throw error;
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
        task.controller.signal.removeEventListener("abort", relayAbort);
      });
  }
}
