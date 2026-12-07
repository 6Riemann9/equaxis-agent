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
import { buildRolePrompt, roleTools } from "../../src/role-templates.mjs";
import { createDeferredResultDelivery } from "../../src/deferred-result-delivery.mjs";
import { readDesktopPermissionMode } from "../../src/harness/permission-cli.mjs";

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
const defaultPiEntry = path.join(
  packageRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "cli.js"
);

// Content truncation limit matching vendored subagent extension.
const RESULT_OUTPUT_MAX_BYTES = 24000;

interface SubagentResultSnap {
  id: string;
  label: string;
  status: string;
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
  const resultDelivery = createDeferredResultDelivery();
  let sessionCtx: ExtensionContext | null = null;

  function buildStateStore(root: string, cfg: SubagentEngineConfig | undefined) {
    if (cfg?.persistence?.enabled === false) return null;
    return new SubagentStateStore({
      projectRoot: root,
      rootDir: cfg?.persistence?.rootDir ?? ".pi/runtime/subagents"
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
    // 默认跑在宿主机以访问 ~/.pi/agent 锁/凭据与模型 API，同时通过受控安全扩展（sandbox + reliability-harness）约束 bash 与文件边界。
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
      "PI_CODING_AGENT_DIR",
      "EQUAXIS_HOME",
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
        parentSpanId: svc.telemetry.getActiveSpan?.("active-turn")?.spanId,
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

  const verifyClaimedEvidence = (_task: unknown, result: unknown) => {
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
    const issues: string[] = [];
    for (const rel of candidates) {
      try {
        const checked = assertPathInsideBase(rel, workspaceRoot, { allowAbsolute: false, rejectTraversal: true });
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
    maxConcurrent: config?.maxConcurrent ?? 2,
    defaultTimeoutMs: config?.budgets?.timeoutMs === undefined ? undefined : config.budgets.timeoutMs,
    defaultMaxRetries: config?.budgets?.maxRetries ?? 1,
    modelConcurrency: config?.modelConcurrency,
    categoryRoutes: config?.categoryRoutes,
    stateStore,
    verifyEvidence: config?.evidence?.enabled === false ? null : verifyClaimedEvidence,
    onTaskComplete: (task: { id: string; label: string; status: string; result?: unknown; error?: string | null; evidence?: unknown; review?: unknown }) => {
      // Publish settled event for goal-state integration (Step 3).
      try {
        pi.events.emit("subagent:settled", { id: task.id, label: task.label, status: task.status, error: task.error ?? null, evidence: task.evidence ?? null });
      } catch {
        // best effort
      }
      // Buffer result for automatic delivery to the main agent (Step 2).
      try {
        const snap = {
          id: task.id,
          label: task.label,
          status: task.status,
          error: task.error ?? null,
          result: task.result ?? null,
          evidence: task.evidence ?? null,
          review: task.review ?? null,
        };
        resultDelivery.defer(snap);
        if (sessionCtx?.isIdle?.()) flushResults();
      } catch {
        // best effort — delivery failure must not break task finalization
      }
    },
    executor: buildExecutor(workspaceRoot, services),
    trace: (event: string, data: Record<string, unknown>) => services.trace.record(sessionCtx ?? ({} as ExtensionContext), `subagent_${event}`, data)
  });

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  /** Deliver a single result to the parent agent as a follow-up message. */
  function deliverResult(snap: SubagentResultSnap): void {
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
    } catch {
      // Session may be shutting down — swallow.
    }
  }

  /** Flush all buffered results to the parent agent. */
  function flushResults(): void {
    for (const snap of resultDelivery.drain() as SubagentResultSnap[]) {
      deliverResult(snap);
    }
  }

  // --- Lifecycle hooks ---

  pi.on("session_start", (_event, ctx) => {
    const previousWorkspace = workspaceRoot;
    services.configure(ctx.cwd);
    sessionCtx = ctx;
    config = services.config.subagents as SubagentEngineConfig | undefined;
    workspaceRoot = services.paths.workspace;
    const workspaceChanged = path.resolve(previousWorkspace) !== path.resolve(workspaceRoot);
    if (workspaceChanged) {
      stateStore = buildStateStore(workspaceRoot, config);
    }
    runtime.reconfigure({
      ...(workspaceChanged ? { stateStore } : {}),
      executor: buildExecutor(workspaceRoot, services),
      maxConcurrent: config?.maxConcurrent ?? 2,
      defaultTimeoutMs: config?.budgets?.timeoutMs === undefined ? undefined : config.budgets.timeoutMs,
      defaultMaxRetries: config?.budgets?.maxRetries ?? 1,
      modelConcurrency: config?.modelConcurrency,
      categoryRoutes: config?.categoryRoutes
    });
  });

  pi.on("agent_settled", () => {
    flushResults();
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
      // best effort
    } finally {
      if (timer) clearTimeout(timer);
    }
    sessionCtx = null;
    resultDelivery.clear();
  });

  // --- Tools ---

  const applyRoleRouting = <T extends { role?: string; prompt: string; allowedTools?: string[] }>(node: T): T => {
    if (!node.role) return node;
    const allowed = roleTools(node.role) as string[];
    const roleDirective = allowed.length > 0
      ? `\n\n[Role Tool Policy (${node.role})]: Allowed tools are restricted to: ${allowed.join(", ")}.`
      : "";
    return {
      ...node,
      prompt: `${buildRolePrompt(node.role, node.prompt)}${roleDirective}`,
      ...(allowed.length > 0 ? { allowedTools: allowed } : {})
    };
  };

  pi.registerTool({
    name: "subagent_schedule",
    label: "Subagent Schedule",
    defaultActive: false,
    description: "Declaratively schedule a DAG of subagents; independent nodes run in parallel, dependent nodes wait on their dependencies.",
    promptSnippet: "Schedule a graph of subagents with dependencies",
    promptGuidelines: [
      "Use subagent_schedule when multiple subagents should run, some in parallel and some depending on others.",
      "Each node has a name, prompt, and optional dependsOn referencing sibling names. Children run in isolated Equaxis JSON subprocesses.",
      "Dependent nodes wait until their dependency nodes complete; independent nodes run concurrently (bounded by maxConcurrent).",
      "Results are delivered automatically when the parent agent is idle. Use subagent_check to peek at progress, or subagent_wait to block until done."
    ],
    parameters: Type.Object({
      nodes: Type.Array(Type.Object({
        name: Type.String({ description: "Stable node name referenced by dependsOn" }),
        prompt: Type.String({ minLength: 1, description: "Self-contained subagent prompt" }),
        dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Node names this node waits for" })),
        model: Type.Optional(Type.String({ description: "Model bucket key for per-model concurrency limits (optional)" })),
        category: Type.Optional(Type.String({ description: "Work category routed to a model via the category table (optional)" })),
        role: Type.Optional(Type.String({ description: "Role template (architect/analyst/engineer/expert) wrapping the prompt (optional)" })),
        workspace: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("worktree")], { description: "Optional git worktree isolation mode" })),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 600000, description: "Per-node timeout in milliseconds" })),
        maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "Per-node retry count after failures" })),
        traceId: Type.Optional(Type.String({ description: "Optional trace correlation id" })),
        schema: resultSchemaParameter
      }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const routedNodes = params.nodes.map(applyRoleRouting);
      const spawned = runtime.schedule(routedNodes, { wisdomRoot: workspaceRoot }).map((status) => status!);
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
    promptSnippet: "Spawn one subagent",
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
      schema: resultSchemaParameter
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(params.id)) {
        throw new Error(`subagent id must be alphanumeric with . _ - (got ${JSON.stringify(params.id)})`);
      }
      const routed = applyRoleRouting({ prompt: params.prompt, role: params.role } as {
        prompt: string;
        role?: string;
        allowedTools?: string[];
      });
      const spawned = runtime.spawn({
        id: params.id,
        label: params.label,
        prompt: routed.prompt,
        dependencies: params.dependsOn,
        role: params.role,
        model: params.model,
        category: params.category,
        workspace: params.workspace,
        ...(routed.allowedTools ? { allowedTools: routed.allowedTools } : {}),
        timeoutMs: params.timeoutMs,
        maxRetries: params.maxRetries,
        traceId: params.traceId,
        schema: params.schema
      })!;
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
    description: "Wait for one or more subagents to settle and return their final statuses and results. Consumes buffered auto-delivery so results are not delivered twice.",
    promptSnippet: "Wait for subagents to finish",
    parameters: Type.Object({
      ids: Type.Array(Type.String({ minLength: 1 }), { description: "Subagent ids to wait for" })
    }),
    async execute(_toolCallId, params) {
      const statuses = (await runtime.waitAll(params.ids)).map((status) => status!);
      // Consume from delivery buffer so agent_settled won't re-deliver.
      resultDelivery.consume(params.ids);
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
    promptSnippet: "Cancel subagents",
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
    promptSnippet: "Message a subagent",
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
    promptSnippet: "Read a subagent's inbox",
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
    promptSnippet: "Check subagent progress",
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
