import path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKSPACE_EVENT_STATUS_KEY, encodeWorkspaceEvent } from "#protocol/workspace-events";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { readDesktopPermissionMode } from "../../src/harness/permission-cli.mjs";
import { disposeLazyServices } from "../../src/lazy-lifecycle.mjs";
import { createSwarmClient } from "../../src/swarm/swarm-client.mjs";

const SWARM_OWNER = "equaxis-swarm-extension";

interface SwarmWorkerView {
  name: string;
  state: "working" | "waiting" | "stopped" | "killed";
  sessionId?: string | null;
  modelLabel?: string | null;
  model?: { provider?: string; modelId?: string } | null;
  workspaceMode?: string | null;
  taskSummary?: string | null;
  updatedAt?: string | null;
}

interface SwarmOverviewView {
  swarmId: string;
  cwd?: string | null;
  title?: string | null;
  headSeq?: number;
  totalCostUsd?: number;
  maxCostUsd?: number | null;
  budgetUsd?: number | null;
  costBrakeTriggered?: boolean;
  workers?: SwarmWorkerView[];
}

function buildSwarmUpdatePayload(overview: SwarmOverviewView, fallbackCwd?: string) {
  const workers = Array.isArray(overview.workers)
    ? overview.workers.map((w) => ({
        name: w.name,
        state: w.state,
        ...(w.sessionId ? { sessionId: w.sessionId } : {}),
        ...(w.modelLabel ? { model: w.modelLabel } : w.model?.modelId ? { model: w.model.modelId } : {}),
        ...(w.workspaceMode ? { workspace: w.workspaceMode } : {}),
        ...(w.taskSummary ? { taskSummary: w.taskSummary.slice(0, 256) } : {}),
        ...(w.updatedAt ? { updatedAt: w.updatedAt } : {})
      }))
    : [];
  const cwd = (typeof overview.cwd === "string" && overview.cwd.trim()) || fallbackCwd || undefined;
  const budgetUsd =
    typeof overview.budgetUsd === "number"
      ? overview.budgetUsd
      : typeof overview.maxCostUsd === "number"
        ? overview.maxCostUsd
        : undefined;
  return {
    kind: "swarm.update" as const,
    swarmId: overview.swarmId || "default",
    ...(cwd ? { cwd } : {}),
    ...(overview.title ? { title: overview.title } : {}),
    ...(overview.costBrakeTriggered ? { status: "paused" } : {}),
    ...(typeof overview.headSeq === "number" ? { headSeq: overview.headSeq } : {}),
    ...(typeof overview.totalCostUsd === "number" ? { totalCostUsd: overview.totalCostUsd } : {}),
    ...(typeof budgetUsd === "number" ? { budgetUsd } : {}),
    workers
  };
}

function textResult<T>(payload: unknown, details: T): AgentToolResult<T> {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text", text }], details };
}

/**
 * Equaxis 原生 Swarm 扩展：
 * - 提供 `swarm`、`post_message`、`read_board`、`swarm_wait` 四个协作原语；
 * - 通过 `createSwarmClient` 复用外部 Hub 或按需惰性拉起 CLI 进程内 Hub 控制面；
 * - 每次状态或公告板变更通过 `equaxis.event:v1:` 广播 `swarm.update` 与 `swarm.board_message`。
 */
export default function equaxisSwarmExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "swarm", pi });
  const envAgent = process.env.EQUAXIS_SWARM_AGENT?.trim() || "coordinator";

  function resolveSwarmId(
    explicitSwarmId: string | undefined,
    ctx?: Pick<ExtensionContext, "sessionManager">
  ): string {
    const explicit = typeof explicitSwarmId === "string" ? explicitSwarmId.trim() : "";
    if (explicit) return explicit;
    const fromEnv = process.env.EQUAXIS_SWARM_ID?.trim();
    if (fromEnv) return fromEnv;
    if (envAgent === "coordinator") {
      const sid = ctx?.sessionManager?.getSessionId?.();
      if (typeof sid === "string" && sid.trim()) {
        const cleaned = sid.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
        if (cleaned) return `s-${cleaned.slice(0, 12)}`;
      }
    }
    return "default";
  }

  let client: ReturnType<typeof createSwarmClient> | null = null;
  let clientRoot = "";

  function activateSwarmBoardTools(): void {
    try {
      const controller = pi as unknown as {
        getActiveTools?: () => string[];
        setActiveTools?: (names: string[]) => void;
      };
      if (typeof controller.getActiveTools === "function" && typeof controller.setActiveTools === "function") {
        const active = controller.getActiveTools.call(pi) ?? [];
        const activeSet = new Set(active);
        const boardTools = ["post_message", "read_board", "swarm_wait"];
        const additions = boardTools.filter((name) => !activeSet.has(name));
        if (additions.length > 0) {
          controller.setActiveTools.call(pi, [...active, ...additions]);
        }
      }
    } catch {
      // catch-ok: 旧版运行期或受限上下文未实现 setActiveTools 时安全降级，仍可通过 tool_search 激活
    }
  }

  function sameFsPath(a: string, b: string): boolean {
    const normA = path.resolve(a);
    const normB = path.resolve(b);
    return process.platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
  }

  function ensureClient(ctx?: Pick<ExtensionContext, "cwd">) {
    const cwd = ctx?.cwd ? path.resolve(ctx.cwd) : services.paths.workspace;
    if (!sameFsPath(cwd, services.cwd)) services.configure(cwd);
    const envProjectRoot = process.env.EQUAXIS_SWARM_PROJECT_ROOT?.trim();
    const swarmRoot = envProjectRoot ? path.resolve(envProjectRoot) : cwd;
    if (client && !sameFsPath(clientRoot, swarmRoot)) {
      void client.dispose().catch(() => null);
      client = null;
    }
    if (!client) {
      client = createSwarmClient({ projectRoot: swarmRoot, owner: SWARM_OWNER });
      clientRoot = swarmRoot;
    }
    return client;
  }

  function emitStatusEvent(ctx: ExtensionContext | undefined, eventPayload: Record<string, unknown>): void {
    if (services.config.runtime?.services?.status === false || !ctx?.ui?.setStatus) return;
    ctx.ui.setStatus(WORKSPACE_EVENT_STATUS_KEY, encodeWorkspaceEvent(eventPayload));
  }

  function broadcastOverview(ctx: ExtensionContext | undefined, overview: SwarmOverviewView | undefined): void {
    if (!overview) return;
    const fallbackCwd = clientRoot || (ctx?.cwd ? path.resolve(ctx.cwd) : services.paths.workspace);
    emitStatusEvent(ctx, buildSwarmUpdatePayload(overview, fallbackCwd));
  }

  function broadcastBoardMessage(
    ctx: ExtensionContext | undefined,
    swarmId: string,
    msg: { seq: number; agent: string; text: string; mentions?: string[]; kind?: string } | undefined
  ): void {
    if (!msg) return;
    emitStatusEvent(ctx, {
      kind: "swarm.board_message",
      swarmId,
      seq: msg.seq,
      agent: msg.agent,
      text: msg.text,
      ...(Array.isArray(msg.mentions) ? { mentions: msg.mentions } : {}),
      ...(msg.kind ? { msgKind: msg.kind } : {})
    });
  }

  async function applyLocalModelIfMatching(ctx: ExtensionContext, modelSpec?: { provider?: string; modelId?: string }) {
    if (!modelSpec?.provider || !modelSpec?.modelId || !ctx.modelRegistry?.find) return;
    const target = ctx.modelRegistry.find(modelSpec.provider, modelSpec.modelId);
    if (target) await pi.setModel(target);
  }

  pi.registerTool({
    name: "swarm",
    label: "Swarm Control",
    defaultActive: false,
    description:
      "Coordinate multi-agent swarm workers sharing a message board: status, models, add (single/pool/tasks/fork/worktree), model (in-place hot switch), kill (guarded against unmerged worktree), title, diff, conflicts (read-only 3-way conflict diagnostics), sync (prechecked rebase/merge), and conflict-prechecked merge. Wait for worker replies with swarm_wait / read_board (do NOT poll with bash sleep), and pass autoCommit: true on merge to commit worktree edits cleanly.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("status"),
        Type.Literal("models"),
        Type.Literal("add"),
        Type.Literal("model"),
        Type.Literal("kill"),
        Type.Literal("title"),
        Type.Literal("diff"),
        Type.Literal("conflicts"),
        Type.Literal("sync"),
        Type.Literal("merge")
      ]),
      swarmId: Type.Optional(Type.String({ description: "Swarm namespace id (defaults to active swarm)" })),
      name: Type.Optional(Type.String({ description: "Worker name or pool base name" })),
      brief: Type.Optional(Type.String({ description: "Public assignment brief posted on the board" })),
      n: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, description: "Spawn n homogeneous copies <name>-1..n" })),
      ownedPaths: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
      ownershipPolicy: Type.Optional(Type.Union([Type.Literal("warn"),Type.Literal("strict")])),
      dependsOn: Type.Optional(Type.Array(Type.String(), { maxItems: 16, description: "Upstream worker names that must finish before starting this worker" })),
      workerMaxCostUsd: Type.Optional(Type.Number({ minimum: 0.01, description: "Optional per-worker USD budget brake" })),
      tasks: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Object({
        task: Type.String(),
        ownedPaths: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
        dependsOn: Type.Optional(Type.Array(Type.String(), { maxItems: 16 })),
        maxCostUsd: Type.Optional(Type.Number({ minimum: 0.01 }))
      })]), { description: "Per-worker task and optional workspace-relative paths, dependencies, and budget" })),
      workspace: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("worktree")])),
      fork: Type.Optional(Type.String({ description: "Fork conversation history from 'coordinator' or an existing member" })),
      model: Type.Optional(Type.String({ description: "Model selector (<provider>/<modelId> or alias)" })),
      reason: Type.Optional(Type.String({ description: "Reason for model switch" })),
      title: Type.Optional(Type.String({ description: "Swarm title (coordinator only)" })),
      plan: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Optional plan metadata object" })),
      force: Type.Optional(Type.Boolean({ description: "Force kill even if worktree has uncommitted/unmerged changes" })),
      maxCostUsd: Type.Optional(Type.Number({ minimum: 0.01, description: "Optional swarm USD budget brake" })),
      targetBranch: Type.Optional(Type.String({ description: "Target git branch for merge/sync/conflicts" })),
      mode: Type.Optional(Type.Union([Type.Literal("merge"), Type.Literal("rebase"), Type.Literal("squash"), Type.Literal("ff-only")])),
      strategy: Type.Optional(Type.Union([Type.Literal("rebase"), Type.Literal("merge")], { description: "Sync strategy for action=\"sync\" (default rebase)" })),
      dryRun: Type.Optional(Type.Boolean({ description: "Precheck merge conflicts without mutating target branch" })),
      autoCommit: Type.Optional(Type.Boolean({ description: "Stage and commit worktree changes on worker branch before merge/sync (or ephemeral inspection on conflicts)" })),
      commitMessage: Type.Optional(Type.String({ description: "Commit message used when autoCommit is enabled" })),
      notifyOnConflict: Type.Optional(Type.Boolean({ description: "Post redacted conflict resolution prompt to the swarm board when conflicts are detected" })),
      enforceOwnership: Type.Optional(Type.Boolean({ description: "Reject merge with 409 if worker modified files outside ownedPaths or conflicted with peer ownedPaths" })),
      verifyCommands: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 8, description: "Delivery Evidence Gate commands to run inside the worktree before merging" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const swarmClient = ensureClient(ctx);
      const swarmId = resolveSwarmId(params.swarmId, ctx);
      let result: Record<string, unknown>;

      switch (params.action) {
        case "status": {
          result = await swarmClient.statusWithOwnership(swarmId);
          broadcastOverview(ctx, result.overview as SwarmOverviewView | undefined);
          activateSwarmBoardTools();
          break;
        }
        case "models": {
          result = await swarmClient.models();
          break;
        }
        case "add": {
          const callerSessionId = ctx.sessionManager?.getSessionId?.() ?? undefined;
          const callerSessionFile = ctx.sessionManager?.getSessionFile?.() ?? undefined;
          const callerModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
          const callerPermissionMode = readDesktopPermissionMode() ?? undefined;
          const activeSpan =
            services.telemetry?.getActiveSpan?.("active-turn") ??
            services.telemetry?.getActiveSpan?.("turn") ??
            null;
          const traceId =
            activeSpan?.traceId ??
            process.env.EQUAXIS_TRACE_ID?.trim() ??
            services.hub?.defaultTraceId;
          const spanId =
            activeSpan?.spanId ??
            process.env.EQUAXIS_PARENT_SPAN_ID?.trim() ??
            process.env.EQUAXIS_SPAN_ID?.trim();
          result = await swarmClient.add({
            swarmId,
            callerAgent: envAgent,
            callerSessionId,
            callerSessionFile,
            callerModel,
            ...(callerPermissionMode ? { callerPermissionMode } : {}),
            sourceSessionFile: params.fork === "coordinator" ? callerSessionFile : undefined,
            name: params.name,
            brief: params.brief,
            n: params.n,
            tasks: params.tasks,
            ownedPaths: params.ownedPaths,
            ownershipPolicy: params.ownershipPolicy,
            dependsOn: params.dependsOn,
            workerMaxCostUsd: params.workerMaxCostUsd,
            workspace: params.workspace,
            fork: params.fork,
            model: params.model,
            title: params.title,
            maxCostUsd: params.maxCostUsd,
            ...(traceId || spanId ? { traceContext: { ...(traceId ? { traceId } : {}), ...(spanId ? { spanId } : {}) } } : {})
          });
          broadcastOverview(ctx, result.overview as SwarmOverviewView | undefined);
          activateSwarmBoardTools();
          break;
        }
        case "model": {
          const targetName = params.name?.trim() || envAgent;
          result = await swarmClient.switchModel({
            swarmId,
            callerAgent: envAgent,
            name: targetName,
            model: params.model,
            reason: params.reason
          });
          if (targetName === envAgent) {
            await applyLocalModelIfMatching(ctx, result.model as { provider?: string; modelId?: string });
          }
          broadcastOverview(ctx, result.overview as SwarmOverviewView | undefined);
          activateSwarmBoardTools();
          break;
        }
        case "kill": {
          result = await swarmClient.kill({
            swarmId,
            callerAgent: envAgent,
            name: params.name,
            force: params.force
          });
          broadcastOverview(ctx, result.overview as SwarmOverviewView | undefined);
          activateSwarmBoardTools();
          break;
        }
        case "title": {
          result = await swarmClient.setTitle({
            swarmId,
            callerAgent: envAgent,
            title: params.title,
            plan: params.plan
          });
          broadcastOverview(ctx, result.overview as SwarmOverviewView | undefined);
          activateSwarmBoardTools();
          break;
        }
        case "diff": {
          result = await swarmClient.worktreeDiff({ swarmId, name: params.name });
          break;
        }
        case "conflicts": {
          result = await swarmClient.worktreeConflicts({
            swarmId,
            name: params.name,
            targetBranch: params.targetBranch,
            autoCommit: params.autoCommit
          });
          break;
        }
        case "sync": {
          result = await swarmClient.worktreeSync({
            swarmId,
            name: params.name,
            targetBranch: params.targetBranch,
            strategy: params.strategy,
            autoCommit: params.autoCommit,
            commitMessage: params.commitMessage,
            notifyOnConflict: params.notifyOnConflict
          });
          if (result.synced) broadcastOverview(ctx, (await swarmClient.overview(swarmId)).overview as SwarmOverviewView);
          break;
        }
        case "merge": {
          result = await swarmClient.worktreeMerge({
            swarmId,
            name: params.name,
            targetBranch: params.targetBranch,
            mode: params.mode,
            dryRun: params.dryRun,
            autoCommit: params.autoCommit,
            commitMessage: params.commitMessage,
            notifyOnConflict: params.notifyOnConflict,
            enforceOwnership: params.enforceOwnership,
            verifyCommands: params.verifyCommands
          });
          if (result.merged) broadcastOverview(ctx, (await swarmClient.overview(swarmId)).overview as SwarmOverviewView);
          break;
        }
      }

      services.trace.record(ctx, `swarm_${params.action}`, { swarmId, agent: envAgent });
      return textResult(result, result);
    }
  });

  pi.registerTool({
    name: "post_message",
    label: "Post Board Message",
    defaultActive: false,
    description: "Post a message onto the shared swarm board. Mention peers with @name or @all to wake them like a doorbell.",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, description: "Message content (use @name or @all to wake sleeping agents)" }),
      swarmId: Type.Optional(Type.String({ description: "Swarm namespace id" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const swarmClient = ensureClient(ctx);
      const swarmId = resolveSwarmId(params.swarmId, ctx);
      const res = await swarmClient.post({ swarmId, agent: envAgent, text: params.text });
      broadcastBoardMessage(ctx, swarmId, res.message);
      if (Array.isArray(res.wokeAgents) && res.wokeAgents.length > 0) {
        const ov = await swarmClient.overview(swarmId);
        broadcastOverview(ctx, ov.overview as SwarmOverviewView | undefined);
      }
      services.trace.record(ctx, "swarm_post_message", { swarmId, agent: envAgent, seq: res.message?.seq });
      return textResult(res, res);
    }
  });

  pi.registerTool({
    name: "read_board",
    label: "Read Board",
    defaultActive: false,
    description: "Read swarm message board entries oldest first (supports since cursor or explicit seqs).",
    parameters: Type.Object({
      swarmId: Type.Optional(Type.String({ description: "Swarm namespace id" })),
      since: Type.Optional(Type.Integer({ minimum: 0, description: "Return entries with seq > since" })),
      seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "Specific sequence numbers to fetch" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max entries to return" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const swarmClient = ensureClient(ctx);
      const swarmId = resolveSwarmId(params.swarmId, ctx);
      const res = await swarmClient.readBoard({ swarmId, since: params.since, seqs: params.seqs, limit: params.limit });
      return textResult(res, res);
    }
  });

  pi.registerTool({
    name: "swarm_wait",
    label: "Swarm Wait",
    defaultActive: false,
    description: "Park cleanly until a board message arrives after `since` (zero-token wait). Set mentions_only=false to listen to all posts.",
    parameters: Type.Object({
      since: Type.Integer({ minimum: 0, description: "Highest board seq seen so far (messages with seq > since wake you)" }),
      mentions_only: Type.Optional(Type.Boolean({ description: "Wake only for @name / @all mentions (default true)" })),
      block: Type.Optional(Type.Boolean({ description: "Wait synchronously until a matching message arrives or timeout (default true)" })),
      wake_on_all_idle: Type.Optional(Type.Boolean({ description: "Wake immediately when all active workers leave working state (default true for coordinator)" })),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 300000, description: "Wait timeout in ms" })),
      swarmId: Type.Optional(Type.String({ description: "Swarm namespace id" }))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const swarmClient = ensureClient(ctx);
      const swarmId = resolveSwarmId(params.swarmId, ctx);
      let res: unknown;
      try {
        res = await swarmClient.wait(
          {
            swarmId,
            agent: envAgent,
            since: params.since,
            mentionsOnly: params.mentions_only ?? true,
            block: params.block ?? true,
            wakeOnAllIdle: params.wake_on_all_idle ?? (envAgent === "coordinator"),
            timeoutMs: params.timeoutMs
          },
          { signal }
        );
      } catch (err) {
        if (signal?.aborted || (err && typeof err === "object" && (err as { name?: string }).name === "AbortError")) {
          const abortedPayload = { ok: true, aborted: true, swarmId, messages: [] };
          return textResult(abortedPayload, abortedPayload);
        }
        throw err;
      }
      if (ctx?.ui) {
        const ov = await swarmClient.overview(swarmId).catch(() => null);
        if (ov?.overview) broadcastOverview(ctx, ov.overview as SwarmOverviewView);
      }
      return textResult(res, res);
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    services.configure(ctx?.cwd);
    const workerAgent = process.env.EQUAXIS_SWARM_AGENT?.trim();
    if (!workerAgent) return;
    const activeSwarmId = resolveSwarmId(undefined, ctx);
    // 仅在 Swarm Worker 子进程预激活公告板协作工具，保持主会话 KV 前缀稳定
    activateSwarmBoardTools();
    services.status.set(ctx, "swarm-worker", `swarm:${activeSwarmId}/${workerAgent}`);
    services.trace.record(ctx, "swarm_worker_session_start", {
      kind: "lifecycle",
      swarmId: activeSwarmId,
      agentName: workerAgent,
      parent: process.env.EQUAXIS_SWARM_PARENT?.trim() || "coordinator",
      depth: Number(process.env.EQUAXIS_SWARM_DEPTH || 1),
      ...(process.env.EQUAXIS_TRACE_ID?.trim() ? { traceId: process.env.EQUAXIS_TRACE_ID.trim() } : {}),
      ...(process.env.EQUAXIS_PARENT_SPAN_ID?.trim()
        ? { parentSpanId: process.env.EQUAXIS_PARENT_SPAN_ID.trim() }
        : {}),
      cwd: ctx?.cwd
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!process.env.EQUAXIS_SWARM_AGENT) return;
    const costTotal = Number((event.message as { usage?: { cost?: { total?: unknown } } })?.usage?.cost?.total ?? 0);
    if (!Number.isFinite(costTotal) || costTotal <= 0) return;
    if (!client?.ready && !process.env.EQUAXIS_HUB_STATE_DIR) return;
    try {
      await ensureClient(ctx).recordUsage({ swarmId: resolveSwarmId(undefined, ctx), agent: envAgent, costUsd: costTotal });
    } catch {
      // catch-ok: Swarm 成本上报失败不得中断 Pi 正常回合结算
    }
  });

  pi.registerCommand?.("swarm", {
    description: "Inspect Equaxis Swarm overview/workers or update swarm title: [status] | title <name>",
    handler: async (args, ctx) => {
      const swarmClient = ensureClient(ctx);
      const cmdSwarmId = resolveSwarmId(undefined, ctx);
      const trimmed = args.trim();
      if (trimmed.toLowerCase().startsWith("title ")) {
        const nextTitle = trimmed.slice(6).trim();
        if (!nextTitle) {
          ctx.ui.notify("Usage: /swarm title <new title>", "warning");
          return;
        }
        const res = await swarmClient.setTitle({ swarmId: cmdSwarmId, title: nextTitle });
        broadcastOverview(ctx, (res as { overview?: SwarmOverviewView }).overview);
        ctx.ui.notify(`Swarm title updated to: ${nextTitle}`, "info");
        return;
      }

      if (!trimmed && (ctx as { mode?: string }).mode === "tui" && ctx.hasUI && typeof ctx.ui.custom === "function") {
        // 路由级懒加载 Swarm 协同浮层，确保扩展注册阶段零额外开销
        const { SwarmOverlayPanel } = await import("../../src/tui/swarm-panel.mjs");
        const fetchSnapshot = async () => {
          const [ovRes, boardRes] = await Promise.all([
            swarmClient.overview(cmdSwarmId),
            swarmClient.readBoard({ swarmId: cmdSwarmId, limit: 50 }).catch(() => ({ messages: [] }))
          ]);
          const overview = (ovRes as { overview?: SwarmOverviewView & { recentBoard?: unknown[] } }).overview;
          broadcastOverview(ctx, overview);
          const board = Array.isArray((boardRes as { messages?: unknown[] })?.messages)
            ? (boardRes as { messages: unknown[] }).messages
            : (overview?.recentBoard ?? []);
          return { overview, board };
        };
        const initial = await fetchSnapshot();
        await ctx.ui.custom<void>(
          (tui, theme, _keybindings, done) =>
            new SwarmOverlayPanel({
              overview: initial.overview,
              board: initial.board,
              swarmId: cmdSwarmId,
              theme,
              done,
              requestRender: () => tui.requestRender(),
              onRefresh: fetchSnapshot,
              onSendMessage: async (text: string) => {
                const postRes = await swarmClient.post({ swarmId: cmdSwarmId, agent: envAgent, text });
                broadcastBoardMessage(ctx, cmdSwarmId, postRes.message);
                const snap = await fetchSnapshot();
                return { ...snap, wokeAgents: postRes.wokeAgents };
              },
              onWakeWorker: async (workerName: string) => {
                const postRes = await swarmClient.post({
                  swarmId: cmdSwarmId,
                  agent: envAgent,
                  text: `@${workerName} 请恢复当前协同任务并汇报进展`
                });
                broadcastBoardMessage(ctx, cmdSwarmId, postRes.message);
                return await fetchSnapshot();
              },
              onKillWorker: async (workerName: string, force: boolean) => {
                await swarmClient.kill({ swarmId: cmdSwarmId, callerAgent: envAgent, name: workerName, force });
                return await fetchSnapshot();
              }
            }),
          { overlay: true, overlayOptions: { anchor: "center", width: "86%", minWidth: 64, maxHeight: "85%" } }
        );
        return;
      }

      const ov = await swarmClient.overview(cmdSwarmId);
      const overview = (ov as { overview?: SwarmOverviewView & { headSeq?: number; totalCostUsd?: number } }).overview;
      broadcastOverview(ctx, overview);
      const workers = overview?.workers ?? [];
      const activeCount = workers.filter((w) => w.state === "working" || w.state === "waiting").length;
      const summary = overview
        ? `Swarm "${overview.title || overview.swarmId}": ${activeCount}/${workers.length} active, headSeq #${overview.headSeq ?? 0}`
        : `Swarm "${cmdSwarmId}" ready.`;
      ctx.ui.notify(
        trimmed && trimmed.toLowerCase() !== "status"
          ? `${summary} — Send "/swarm ${trimmed}" in chat to dispatch worker bees.`
          : summary,
        "info"
      );
    }
  });

  pi.on("session_shutdown", async () => {
    if (client) {
      await client.dispose().catch(() => null);
      client = null;
      clientRoot = "";
    }
    await disposeLazyServices(SWARM_OWNER).catch(() => null);
  });
}
