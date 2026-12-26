import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertPathInsideBase } from "#protocol/path-safety";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { SubagentRuntime } from "../../src/subagent-runtime.mjs";
import { createPiJsonExecutor } from "../../src/subagent-executor.mjs";
import { SubagentStateStore } from "../../src/subagent-state-store.mjs";
import { buildRolePrompt, roleExtensions, roleTools } from "../../src/role-templates.mjs";
import { createDeferredResultDelivery } from "../../src/deferred-result-delivery.mjs";
import { readDesktopPermissionMode } from "../../src/harness/permission-cli.mjs";
import { resolvePiEntry } from "../../src/extension-compat.mjs";

interface SubagentEngineConfig {
  enabled: boolean;
  maxConcurrent: number;
  piEntry: string;
  jsonArgs: string[];
  budgets?: {
    timeoutMs?: number | null;
    maxRetries?: number;
  };
  modelConcurrency?: Record<string, number>;
  categoryRoutes?: Record<string, { model?: string }>;
  persistence?: {
    enabled?: boolean;
    rootDir?: string;
  };
  evidence?: {
    enabled?: boolean;
  };
  isolation?: {
    enabled?: boolean;
    tier?: string;
    fallbackAllowed?: boolean;
    network?: string;
    allowedHosts?: string[];
    protectedPaths?: string[];
    containerImage?: string;
    ssh?: Record<string, unknown>;
    scrubEnv?: boolean;
    outputRoot?: string;
    extraEnvAllowlist?: string[];
    worktree?: boolean;
  };
  extensions?: string[];
}

const resultSchemaParameter = Type.Optional(Type.Object({}, {
  additionalProperties: true,
  description: "Optional JSON result schema checked after the subagent finishes"
}));

// packageRoot: resolves the bundled Pi CLI entry point (always from this file's location).
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fallbackPiEntry = path.join(
  packageRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "cli.js"
);
const defaultPiEntry = resolvePiEntry({ packageRoot }) ?? fallbackPiEntry;

// Content truncation limit matching vendored subagent extension.
const RESULT_OUTPUT_MAX_BYTES = 24000;

interface SubagentResultSnap {
  id: string;
  label: string;
  status: string;
  sessionKey?: string;
  error?: string | null;
  result?: unknown;
  evidence?: unknown;
  review?: unknown;
}

function truncateOutput(text: string | null | undefined): string {
  if (!text) return "";
  return text.length > RESULT_OUTPUT_MAX_BYTES
    ? `${text.slice(0, RESULT_OUTPUT_MAX_BYTES)}\n... [truncated, ${text.length} chars total]`
    : text;
}

function buildResultContent(snap: { label: string; status: string; error?: string | null; result?: unknown }): string {
  const statusLine = `Subagent "${snap.label}" ${snap.status}.`;
  const errorLine = snap.status === "failed" && snap.error ? `\nError: ${snap.error}` : "";
  const output = snap.result != null
    ? truncateOutput(typeof snap.result === "string" ? snap.result : JSON.stringify(snap.result, null, 2))
    : "";
  return `${statusLine}${errorLine}${output ? `\n${output}` : ""}`;
}

export default function subagentEngine(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "subagent-engine", pi });
  let config = services.config.subagents as SubagentEngineConfig | undefined;

  // workspaceRoot: resolved at session_start from the actual working directory.
  // Used for stateStore, evidence, wisdom, and goal integration — never for
  // locating the bundled Pi CLI (that's packageRoot).
  let workspaceRoot = services.paths.workspace;
  let sessionCounter = 0;
  let activeSessionKey = "default";
  const deliveriesBySession = new Map<string, ReturnType<typeof createDeferredResultDelivery>>();
  const taskSessionScope = new Map<string, string>();
  let sessionCtx: ExtensionContext | null = null;

  function resolveSessionKey(ctx: ExtensionContext | null | undefined): string {
    const sid = ctx?.sessionManager?.getSessionId?.();
    if (typeof sid === "string" && sid.trim()) return sid.trim();
    return activeSessionKey;
  }

  function getDeliveryForSession(sessionKey: string) {
    let delivery = deliveriesBySession.get(sessionKey);
    if (!delivery) {
      delivery = createDeferredResultDelivery();
      deliveriesBySession.set(sessionKey, delivery);
    }
    return delivery;
  }

  function buildStateStore(root: string, cfg: SubagentEngineConfig | undefined) {
    if (cfg?.persistence?.enabled === false) return null;
    return new SubagentStateStore({
      projectRoot: root,
      rootDir: cfg?.persistence?.rootDir ?? ".equaxis/runtime/subagents"
    });
  }

  function buildExecutor(root: string, svc: ReturnType<typeof createExtensionRuntimeServices>) {
    const cfg = svc.config.subagents as SubagentEngineConfig | undefined;
    const sbxCfg = (svc.config.sandbox ?? {}) as {
      enabled?: boolean;
      defaultTier?: string;
      fallbackAllowed?: boolean;
      network?: { policy?: string; allowedHosts?: string[] };
      container?: { image?: string };
      ssh?: { host?: string; remoteCwd?: string; connectTimeoutSec?: number; controlPersistSec?: number };
    };
    const protectPaths = Array.isArray(svc.config.reliability?.protectPaths)
      ? svc.config.reliability.protectPaths
      : [];
    const iso = cfg?.isolation ?? {};
    // 方案 A：仅当配置显式指定 subagents.isolation.tier 时才将外层 pi 进程套入沙箱；
    // 默认跑在宿主机以访问 ~/.equaxis/agent 锁/凭据与模型 API，同时通过受控安全扩展（sandbox + reliability-harness）约束 bash 与文件边界。
    const explicitTier = typeof iso.tier === "string" && iso.tier.trim() ? iso.tier.trim() : "";
    const resolvedTier = explicitTier || "host";
    const configuredExts = Array.isArray(cfg?.extensions)
      ? cfg.extensions
          .map((item) => String(item ?? "").trim())
          .filter(Boolean)
          .map((item) => assertPathInsideBase(item, packageRoot, { allowAbsolute: true, rejectTraversal: true }).absPath)
      : [];
    const defaultHostSecurityExts =
      resolvedTier === "host" && iso.enabled !== false
        ? [
            ...(sbxCfg.enabled !== false
              ? [path.join(packageRoot, ".pi", "extensions", "sandbox.ts")]
              : []),
            path.join(packageRoot, ".pi", "extensions", "reliability-harness.ts")
          ]
        : [];
    const controlledExts = [...new Set([...defaultHostSecurityExts, ...configuredExts])];
    const defaultEnvAllowlist = [
      "EQUAXIS_AGENT_DIR",
      "PI_CODING_AGENT_DIR",
      "EQUAXIS_HOME",
      "EQUAXIS_E2E_HOME",
      "EQUAXIS_DESKTOP_PERMISSION_MODE",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy"
    ];
    const mergedEnvAllowlist = [
      ...new Set([
        ...(Array.isArray(iso.extraEnvAllowlist) ? iso.extraEnvAllowlist : []),
        ...defaultEnvAllowlist
      ])
    ];
    return createPiJsonExecutor({
      piEntry: cfg?.piEntry || defaultPiEntry,
      args: cfg?.jsonArgs ?? [],
      noExtensions: true,
      extensions: controlledExts,
      projectRoot: root,
      traceContext: () => ({
        traceId: svc.telemetry.defaultTraceId,
        parentSpanId:
          svc.telemetry.getActiveSpan?.("active-turn")?.spanId ??
          (process.env.EQUAXIS_PARENT_SPAN_ID?.trim() || undefined),
        sessionId: sessionCtx?.sessionManager?.getSessionId?.()
      }),
      isolation: {
        enabled: iso.enabled !== false,
        tier: resolvedTier,
        fallbackAllowed: iso.fallbackAllowed ?? sbxCfg.fallbackAllowed ?? false,
        network: iso.network ?? sbxCfg.network?.policy ?? "allowlist",
        allowedHosts: iso.allowedHosts ?? sbxCfg.network?.allowedHosts ?? [],
        protectedPaths: iso.protectedPaths ?? protectPaths,
        containerImage: iso.containerImage ?? sbxCfg.container?.image,
        ssh: iso.ssh ?? (sbxCfg.ssh?.host ? sbxCfg.ssh : undefined),
        scrubEnv: iso.scrubEnv,
        outputRoot: iso.outputRoot,
        extraEnvAllowlist: mergedEnvAllowlist,
        extraEnv: () => {
          const liveMode = readDesktopPermissionMode();
          return liveMode ? { EQUAXIS_DESKTOP_PERMISSION_MODE: liveMode } : {};
        },
        worktree: iso.worktree === true
      }
    });
  }

  let stateStore = buildStateStore(workspaceRoot, config);

  const verifyClaimedEvidence = (task: unknown, result: unknown) => {
    if (config?.evidence?.enabled === false) return { ok: true };
    if (!result || typeof result !== "object") return { ok: true };
    const record = result as { artifact?: unknown; artifacts?: unknown };
    const candidates: string[] = [];
    if (typeof record.artifact === "string" && record.artifact.trim()) {
      candidates.push(record.artifact.trim());
    }
    if (Array.isArray(record.artifacts)) {
      for (const item of record.artifacts) {
        if (typeof item === "string" && item.trim()) candidates.push(item.trim());
      }
    }
    if (!candidates.length) return { ok: true };
    const rawWorktreePath = (task as { worktree?: { worktreePath?: unknown } } | null | undefined)?.worktree?.worktreePath;
    const evidenceRoot =
      typeof rawWorktreePath === "string" && rawWorktreePath.trim()
        ? rawWorktreePath.trim()
        : workspaceRoot;
    const issues: string[] = [];
    for (const rel of candidates) {
      try {
        const checked = assertPathInsideBase(rel, evidenceRoot, { allowAbsolute: false, rejectTraversal: true });
        if (!fs.existsSync(checked.realPath)) {
          issues.push(`claimed artifact missing: ${rel}`);
        }
      } catch (err) {
        issues.push(`invalid artifact path (${rel}): ${(err as Error).message}`);
      }
    }
    return issues.length ? { ok: false, issues } : { ok: true };
  };

  const runtime = new SubagentRuntime({
    maxConcurrent: config?.maxConcurrent ?? 4,
    defaultTimeoutMs: config?.budgets?.timeoutMs === undefined ? undefined : config.budgets.timeoutMs,
    defaultMaxRetries: config?.budgets?.maxRetries ?? 1,
    modelConcurrency: config?.modelConcurrency,
    categoryRoutes: config?.categoryRoutes,
    stateStore,
    verifyEvidence: config?.evidence?.enabled === false ? null : verifyClaimedEvidence,
    onTaskComplete: (task: { id: string; label: string; status: string; sessionId?: string | null; taskId?: string | null; result?: unknown; error?: string | null; evidence?: unknown; review?: unknown }) => {
      const originSessionKey = (typeof task.sessionId === "string" && task.sessionId.trim())
        || taskSessionScope.get(task.id)
        || activeSessionKey;
      // Publish settled event for goal-state and task-graph integration.
      try {
        pi.events.emit("subagent:settled", {
          id: task.id,
          label: task.label,
          status: task.status,
          sessionId: originSessionKey,
          ...(task.taskId ? { taskId: task.taskId } : {}),
          error: task.error ?? null,
          evidence: task.evidence ?? null
        });
      } catch {
        // catch-ok: 事件广播失败不得阻断子代理结果收尾
      }
      // Buffer result scoped to the originating session; never inject into a different active session.
      try {
        const snap: SubagentResultSnap = {
          id: task.id,
          label: task.label,
          status: task.status,
          sessionKey: originSessionKey,
          error: task.error ?? null,
          result: task.result ?? null,
          evidence: task.evidence ?? null,
          review: task.review ?? null,
        };
        getDeliveryForSession(originSessionKey).defer(snap);
        if (originSessionKey === activeSessionKey && sessionCtx?.isIdle?.()) {
          flushResults(originSessionKey);
        }
      } catch {
        // catch-ok: 结果投递缓冲异常不得破坏子代理终态结算
      }
    },
    executor: buildExecutor(workspaceRoot, services),
    trace: (event: string, data: Record<string, unknown>) => {
      const normalizedEvent = String(event ?? "").startsWith("subagent_") ? String(event) : `subagent_${event}`;
      return services.trace.record(sessionCtx ?? ({} as ExtensionContext), normalizedEvent, data);
    }
  });

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  /** Deliver a single result to the parent agent as a follow-up message. */
  function deliverResult(snap: SubagentResultSnap): boolean {
    try {
      pi.sendMessage(
        {
          customType: "subagent-result",
          content: buildResultContent(snap),
          display: true,
          details: { id: snap.id, label: snap.label, status: snap.status },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
      return true;
    } catch (err) {
      trace(sessionCtx ?? ({} as ExtensionContext), "subagent_result_delivery_failed", {
        id: snap.id,
        label: snap.label,
        error: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  }

  /** Flush all buffered results scoped to the active session without dropping undelivered items on send error. */
  function flushResults(targetSessionKey = activeSessionKey): void {
    if (!sessionCtx || targetSessionKey !== activeSessionKey) return;
    const delivery = deliveriesBySession.get(targetSessionKey);
    if (!delivery) return;
    const items = delivery.drain() as SubagentResultSnap[];
    for (let i = 0; i < items.length; i += 1) {
      const snap = items[i];
      const snapScope = snap.sessionKey ?? targetSessionKey;
      if (snapScope !== activeSessionKey) {
        getDeliveryForSession(snapScope).defer(snap);
        continue;
      }
      if (!deliverResult(snap)) {
        for (let j = i; j < items.length; j += 1) {
          const remaining = items[j];
          const remScope = remaining.sessionKey ?? targetSessionKey;
          getDeliveryForSession(remScope).defer(remaining);
        }
        break;
      }
      taskSessionScope.delete(snap.id);
    }
  }

  function sameFsPath(a: string, b: string): boolean {
    const normA = path.resolve(a);
    const normB = path.resolve(b);
    return process.platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
  }

  function syncWorkspaceFromContext(ctx: ExtensionContext | null | undefined, { forceReconfigure = false } = {}): void {
    const rawCwd = ctx?.cwd;
    if (!rawCwd && !forceReconfigure) return;
    const previousWorkspace = workspaceRoot;
    const targetCwd = rawCwd ? path.resolve(rawCwd) : services.paths.workspace;
    const workspaceChanged = !sameFsPath(previousWorkspace, targetCwd);
    if (!workspaceChanged && !forceReconfigure) return;
    services.configure(targetCwd);
    config = services.config.subagents as SubagentEngineConfig | undefined;
    workspaceRoot = services.paths.workspace;
    if (workspaceChanged) {
      stateStore = buildStateStore(workspaceRoot, config);
    }
    runtime.reconfigure({
      ...(workspaceChanged ? { stateStore } : {}),
      executor: buildExecutor(workspaceRoot, services),
      maxConcurrent: config?.maxConcurrent ?? 4,
      defaultTimeoutMs: config?.budgets?.timeoutMs === undefined ? undefined : config.budgets.timeoutMs,
      defaultMaxRetries: config?.budgets?.maxRetries ?? 1,
      modelConcurrency: config?.modelConcurrency,
      categoryRoutes: config?.categoryRoutes
    });
  }

  // --- Lifecycle hooks ---

  pi.on("session_start", (_event, ctx) => {
    sessionCtx = ctx;
    const rawSid = ctx?.sessionManager?.getSessionId?.();
    activeSessionKey =
      typeof rawSid === "string" && rawSid.trim()
        ? rawSid.trim()
        : `session-${++sessionCounter}`;
    syncWorkspaceFromContext(ctx, { forceReconfigure: true });
  });

  pi.on("agent_settled", () => {
    flushResults(activeSessionKey);
  });

  pi.on("session_shutdown", async () => {
    // 取消全部在途/阻塞/排队子代理并等待其进程清理完成，避免残留孤儿进程
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const tasks = runtime.list();
      const cancellable = tasks.filter((t) => t && ["running", "blocked", "queued"].includes(t.status));
      const promises: Promise<unknown>[] = [];
      for (const task of cancellable) {
        if (!task) continue;
        runtime.cancel(task.id, "session ended");
        promises.push(runtime.wait(task.id).catch(() => {}));
      }
      if (promises.length > 0) {
        await Promise.race([
          Promise.allSettled(promises),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3000);
          }),
        ]);
      }
    } catch {
      // catch-ok: 会话关闭清理在途子代理尽力而为
    } finally {
      if (timer) clearTimeout(timer);
    }
    sessionCtx = null;
    for (const delivery of deliveriesBySession.values()) delivery.clear();
    deliveriesBySession.clear();
    taskSessionScope.clear();
  });

  // --- Tools ---

  const applyRoleRouting = <T extends { role?: string; prompt: string; allowedTools?: string[]; extraExtensions?: string[] }>(node: T): T => {
    if (!node.role) return node;
    const allowed = roleTools(node.role) as string[];
    const extraExts = (roleExtensions(node.role) as string[])
      .map((entry) => {
        try {
          return assertPathInsideBase(path.join(packageRoot, ".pi", "extensions", entry), packageRoot, {
            allowAbsolute: true,
            rejectTraversal: true
          }).absPath;
        } catch {
          return null;
        }
      })
      .filter((item): item is string => Boolean(item));
    const roleDirective = allowed.length > 0
      ? `\n\n[Role Tool Policy (${node.role})]: Allowed tools are restricted to: ${allowed.join(", ")}.`
      : "";
    return {
      ...node,
      prompt: `${buildRolePrompt(node.role, node.prompt)}${roleDirective}`,
      ...(allowed.length > 0 ? { allowedTools: allowed } : {}),
      ...(extraExts.length > 0 ? { extraExtensions: extraExts } : {})
    };
  };

  pi.registerTool({
    name: "subagent_schedule",
    label: "Subagent Schedule",
    defaultActive: false,
    description:
      "Declaratively schedule a DAG of subagents running in isolated Equaxis JSON subprocesses (each node takes name, prompt, and optional dependsOn). Dependent nodes wait for dependencies while independent nodes run concurrently up to maxConcurrent; results auto-deliver when parent is idle (use subagent_check to peek or subagent_wait to block).",
    parameters: Type.Object({
      nodes: Type.Array(Type.Object({
        name: Type.String({ description: "Stable node name referenced by dependsOn" }),
        prompt: Type.String({ minLength: 1, description: "Self-contained subagent prompt" }),
        dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Node names this node waits for" })),
        model: Type.Optional(Type.String({ description: "Model bucket key for per-model concurrency limits (optional)" })),
        category: Type.Optional(Type.String({ description: "Work category routed to a model via the category table (optional)" })),
        role: Type.Optional(Type.String({ description: "Role template (architect/analyst/engineer/expert/researcher/writer/data_analyst/reviewer) wrapping the prompt and mounting role extensions (optional)" })),
        workspace: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("worktree")], { description: "Optional git worktree isolation mode" })),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 600000, description: "Per-node timeout in milliseconds" })),
        maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "Per-node retry count after failures" })),
        traceId: Type.Optional(Type.String({ description: "Optional trace correlation id" })),
        taskId: Type.Optional(Type.String({ description: "Optional linked session task-graph id" })),
        reviewPrompt: Type.Optional(Type.String({ description: "Optional independent reviewer prompt for dual-review gate" })),
        schema: resultSchemaParameter
      }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (ctx) syncWorkspaceFromContext(ctx);
      const originSessionKey = resolveSessionKey(ctx ?? sessionCtx);
      const routedNodes = params.nodes.map(applyRoleRouting);
      const spawned = runtime.schedule(routedNodes, { wisdomRoot: workspaceRoot, sessionId: originSessionKey }).map((status) => status!);
      for (const s of spawned) taskSessionScope.set(s.id, originSessionKey);
      trace(ctx ?? sessionCtx ?? ({} as ExtensionContext), "subagent_schedule", { count: spawned.length });
      return {
        content: [{ type: "text", text: JSON.stringify(spawned, null, 2) }],
        details: { scheduled: spawned.length, nodes: spawned.map((s) => ({ name: s.label, id: s.id, status: s.status })) }
      };
    }
  });

  pi.registerTool({
    name: "subagent_spawn",
    label: "Spawn Subagent",
    defaultActive: false,
    description: "Spawn a single subagent in an isolated Equaxis JSON subprocess, optionally depending on other subagent ids.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "Optional explicit subagent id" })),
      label: Type.Optional(Type.String({ description: "Human-readable label" })),
      prompt: Type.String({ minLength: 1, description: "Self-contained prompt" }),
      dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Subagent ids this waits for" })),
      role: Type.Optional(Type.String({ description: "Role template (architect/analyst/engineer/expert) wrapping the prompt (optional)" })),
      model: Type.Optional(Type.String({ description: "Model selector (<provider>/<modelId> or alias)" })),
      category: Type.Optional(Type.String({ description: "Work category routed via category table (optional)" })),
      workspace: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("worktree")], { description: "Optional git worktree isolation mode" })),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 600000, description: "Per-subagent timeout in milliseconds" })),
      maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "Retry count after failures" })),
      traceId: Type.Optional(Type.String({ description: "Optional trace correlation id" })),
      taskId: Type.Optional(Type.String({ description: "Optional linked session task-graph id" })),
      reviewPrompt: Type.Optional(Type.String({ description: "Optional independent reviewer prompt for dual-review gate" })),
      schema: resultSchemaParameter
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (ctx) syncWorkspaceFromContext(ctx);
      if (params.id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(params.id)) {
        throw new Error(`subagent id must be alphanumeric with . _ - (got ${JSON.stringify(params.id)})`);
      }
      const routed = applyRoleRouting({ prompt: params.prompt, role: params.role } as {
        prompt: string;
        role?: string;
        allowedTools?: string[];
        extraExtensions?: string[];
      });
      const originSessionKey = resolveSessionKey(ctx ?? sessionCtx);
      const spawned = runtime.spawn({
        id: params.id,
        label: params.label,
        prompt: routed.prompt,
        dependencies: params.dependsOn,
        sessionId: originSessionKey,
        role: params.role,
        model: params.model,
        category: params.category,
        workspace: params.workspace,
        ...(routed.allowedTools ? { allowedTools: routed.allowedTools } : {}),
        ...(routed.extraExtensions ? { extraExtensions: routed.extraExtensions } : {}),
        timeoutMs: params.timeoutMs,
        maxRetries: params.maxRetries,
        traceId: params.traceId,
        taskId: params.taskId,
        reviewPrompt: params.reviewPrompt,
        schema: params.schema
      })!;
      taskSessionScope.set(spawned.id, originSessionKey);
      trace(ctx ?? sessionCtx ?? ({} as ExtensionContext), "subagent_spawn", { id: spawned.id, label: spawned.label, role: params.role, model: params.model, workspace: params.workspace });
      return {
        content: [{ type: "text", text: JSON.stringify(spawned, null, 2) }],
        details: spawned
      };
    }
  });

  pi.registerTool({
    name: "subagent_wait",
    label: "Wait for Subagents",
    defaultActive: false,
    description: "Wait for one or more subagents to settle and return their final statuses and results. Supports optional timeoutMs and honours cancellation signal without killing running subagents.",
    parameters: Type.Object({
      ids: Type.Array(Type.String({ minLength: 1 }), { description: "Subagent ids to wait for" }),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 600000, description: "Optional max wait duration before returning a progress snapshot" }))
    }),
    async execute(_toolCallId, params, signal) {
      type WaitStatus = NonNullable<ReturnType<typeof runtime.status>> & { waitTimedOut?: boolean };
      let statuses: WaitStatus[];
      try {
        statuses = (await runtime.waitAll(params.ids, { signal, timeoutMs: params.timeoutMs }))
          .filter(Boolean) as WaitStatus[];
      } catch (err) {
        if (signal?.aborted || (err && typeof err === "object" && (err as { code?: string }).code === "ABORT_ERR")) {
          const snapshots = params.ids.map((id) => runtime.status(id)).filter(Boolean) as WaitStatus[];
          const payload = { aborted: true, statuses: snapshots };
          return {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            details: snapshots
          };
        }
        throw err;
      }
      // 仅消费已进入终态的子代理自动投递缓存，超时仍在运行的任务保留后续自动投递能力
      const settledIds = statuses
        .filter((s) => ["completed", "failed", "cancelled"].includes(String(s.status ?? "")))
        .map((s) => String(s.id));
      if (settledIds.length > 0) {
        const buckets = new Set<string>([activeSessionKey]);
        for (const id of settledIds) {
          const scope = taskSessionScope.get(id);
          if (scope) buckets.add(scope);
          taskSessionScope.delete(id);
        }
        for (const bucketKey of buckets) {
          deliveriesBySession.get(bucketKey)?.consume(settledIds);
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(statuses, null, 2) }],
        details: statuses
      };
    }
  });

  pi.registerTool({
    name: "subagent_list",
    label: "List Subagents",
    defaultActive: false,
    description: "List all spawned subagents with their current status.",
    parameters: Type.Object({}),
    async execute() {
      const list = runtime.list().map((status) => status!);
      return {
        content: [{ type: "text", text: JSON.stringify(list, null, 2) }],
        details: list
      };
    }
  });

  pi.registerTool({
    name: "subagent_cancel",
    label: "Cancel Subagents",
    defaultActive: false,
    description: "Cancel one or more queued, blocked, or running subagents.",
    parameters: Type.Object({
      ids: Type.Array(Type.String({ minLength: 1 }), { description: "Subagent ids to cancel" }),
      reason: Type.Optional(Type.String({ description: "Optional cancel reason" }))
    }),
    async execute(_toolCallId, params) {
      const cancelled = params.ids.map((id) => runtime.cancel(id, params.reason)!).filter(Boolean);
      return {
        content: [{ type: "text", text: JSON.stringify(cancelled, null, 2) }],
        details: cancelled
      };
    }
  });

  pi.registerTool({
    name: "subagent_message",
    label: "Send Subagent Message",
    defaultActive: false,
    description: "Deliver a message to another subagent's inbox (peer messaging).",
    parameters: Type.Object({
      to: Type.String({ minLength: 1, description: "Subagent id to message" }),
      message: Type.String({ minLength: 1, description: "Message body" })
    }),
    async execute(_toolCallId, params) {
      runtime.send(params.to, params.message);
      return {
        content: [{ type: "text", text: `message delivered to ${params.to}` }],
        details: { to: params.to }
      };
    }
  });

  pi.registerTool({
    name: "subagent_messages",
    label: "Read Subagent Messages",
    defaultActive: false,
    description: "Read and drain messages queued for a subagent.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Subagent id whose inbox to read" })
    }),
    async execute(_toolCallId, params) {
      const messages = runtime.messages(params.id);
      return {
        content: [{ type: "text", text: JSON.stringify(messages, null, 2) }],
        details: { id: params.id, messages }
      };
    }
  });

  pi.registerTool({
    name: "subagent_check",
    label: "Check Subagent",
    defaultActive: false,
    description: "Non-blocking check on a subagent's current status, attempts, and recent error. Use this to peek at progress without blocking on subagent_wait.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Subagent id to check" })
    }),
    async execute(_toolCallId, params) {
      const status = runtime.status(params.id);
      if (!status) {
        return {
          content: [{ type: "text", text: `Unknown subagent: ${params.id}` }],
          details: { id: params.id, found: false, status: null as unknown }
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        details: { id: params.id, found: true, status: status as unknown }
      };
    }
  });
}
