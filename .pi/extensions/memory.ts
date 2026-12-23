import { executeCrossProjectCommand, recallCrossProject } from "../../src/cross-project-memory.mjs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createFileMemoryPort, createNullMemoryPort } from "#memory";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartText, isBeforeAgentStartUserRun, stripEquaxisControlBlocks } from "../../src/pi-event-utils.mjs";
import {
  collectBranchLineageContext,
  extractTextContent,
  extractTurnSummary,
  formatDreamHistorySummary,
  formatDreamRollbackOutcome,
  formatMemoryTextSummary,
  parseJsonBlock,
  projectMemoryContextMessages
} from "../../src/memory-extension-helpers.mjs";

export { projectMemoryContextMessages };

const MemoryCommandSchema = Type.Union([
  Type.Literal("view"),
  Type.Literal("create"),
  Type.Literal("str_replace"),
  Type.Literal("insert"),
  Type.Literal("delete"),
  Type.Literal("rename")
]);

const MEMORY_TOOL_PARAMETERS = Type.Object({
  command: MemoryCommandSchema,
  path: Type.Optional(Type.String({ description: "Relative path inside project memory (or /memories/...)" })),
  view_range: Type.Optional(
    Type.Array(Type.Integer(), {
      minItems: 2,
      maxItems: 2,
      description: "Optional 1-based [start, end] line range for view (end=-1 means EOF)"
    })
  ),
  file_text: Type.Optional(Type.String({ description: "Full file content for create" })),
  old_str: Type.Optional(Type.String({ description: "Unique target snippet for str_replace" })),
  new_str: Type.Optional(Type.String({ description: "Replacement text for str_replace" })),
  insert_line: Type.Optional(Type.Integer({ minimum: 0, description: "0-based insertion offset for insert" })),
  insert_text: Type.Optional(Type.String({ description: "Text to insert for insert" })),
  old_path: Type.Optional(Type.String({ description: "Source path for rename" })),
  new_path: Type.Optional(Type.String({ description: "Destination path for rename" }))
});

interface MemoryExtensionConfig {
  enabled?: boolean;
  backend?: "file" | "native" | "unconfigured";
  storage?: "project-global" | "workspace";
  rootDir?: string;
  autoRecall?: boolean;
  recallLimit?: number;
  maxContextChars?: number;
  maxStoredMessageChars?: number;
  sideQuery?: {
    enabled?: boolean;
    provider?: string;
    model?: string;
  };
  dream?: {
    enabled?: boolean;
    onShutdown?: boolean;
    minIntervalHours?: number;
    minNewSessions?: number;
    provider?: string;
    model?: string;
  };
}

interface MemorySearchHit {
  path: string;
  type: string;
  score: number;
  description?: string;
  age?: { label?: string };
}

interface DreamOutcome {
  ok?: boolean;
  ran: boolean;
  skippedReason?: string;
  stats?: unknown;
}

type ProjectionMsg = { role?: unknown; customType?: unknown; content?: unknown; [k: string]: unknown };

/**
 * Equaxis 文件式长期记忆扩展（对齐 Anthropic Engineering 四层架构 + memory_20250818 六命令）。
 */
export default function equaxisMemory(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "memory",
    pi
  });

  let activePrompt = "";
  let lastRunWasUser = false;
  let inFlightDream: Promise<unknown> | null = null;
  let latestCtx: ExtensionContext | null = null;
  const loadedMemoryPaths = new Set<string>();
  let injectedIndexHash = "";
  let pendingMidTurnCompactReinject = false;
  let midTurnCompactMemoryText: string | null = null;

  function hydrateMemoryStateFromBranch(ctx?: Pick<ExtensionContext, "sessionManager"> | null): void {
    loadedMemoryPaths.clear();
    injectedIndexHash = "";
    const entries = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(entries) || entries.length === 0) return;

    let startIndex = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if ((entries[i] as { type?: unknown })?.type === "compaction") {
        startIndex = i + 1;
        break;
      }
    }

    for (let i = startIndex; i < entries.length; i += 1) {
      const entry = entries[i] as {
        type?: unknown;
        customType?: unknown;
        content?: unknown;
        details?: { relevantPaths?: unknown; indexHash?: unknown; indexIncluded?: unknown };
      };
      if (entry?.type !== "custom_message" || entry?.customType !== "equaxis-memory") continue;

      const relPaths = entry.details?.relevantPaths;
      if (Array.isArray(relPaths)) {
        for (const rel of relPaths) {
          if (typeof rel === "string" && rel.trim()) {
            loadedMemoryPaths.add(rel.trim());
          }
        }
      }

      if (typeof entry.details?.indexHash === "string" && entry.details.indexHash.trim()) {
        injectedIndexHash = entry.details.indexHash.trim();
      } else if (!injectedIndexHash && extractTextContent(entry.content).includes("## MEMORY.md")) {
        injectedIndexHash = "__legacy_injected__";
      }
    }
  }

  function memoryConfig(): MemoryExtensionConfig {
    return (services.config?.memory ?? {}) as MemoryExtensionConfig;
  }

  function resolveModelForSlot(
    ctx: ExtensionContext | null,
    slot?: { provider?: string; model?: string }
  ) {
    if (!ctx?.modelRegistry || typeof ctx.modelRegistry.complete !== "function") {
      return null;
    }
    const provider = String(slot?.provider ?? "").trim();
    const modelId = String(slot?.model ?? "").trim();
    const candidate =
      provider && modelId
        ? (ctx.modelRegistry.find(provider, modelId) ?? ctx.model)
        : ctx.model;
    if (!candidate) return null;
    if (typeof ctx.modelRegistry.hasConfiguredAuth === "function" && !ctx.modelRegistry.hasConfiguredAuth(candidate)) {
      return null;
    }
    return candidate;
  }

  function createSideQueryHandler() {
    return async ({
      query,
      manifest,
      maxFiles
    }: {
      query: string;
      manifest: Array<{ path: string; name: string; type: string; area: string; description: string; age: string }>;
      maxFiles: number;
    }): Promise<string[] | null> => {
      const cfg = memoryConfig();
      const ctx = latestCtx;
      if (cfg.sideQuery?.enabled !== true) return null;
      const model = resolveModelForSlot(ctx, cfg.sideQuery);
      if (!ctx?.modelRegistry || !model) return null;

      try {
        const res = await ctx.modelRegistry.complete(model, {
          systemPrompt:
            `Select up to ${maxFiles} most relevant memory paths for the user's query from the JSON manifest. Reply strictly with a JSON array of path strings.`,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: JSON.stringify({ query, maxFiles, manifest }) }],
              timestamp: Date.now()
            }
          ]
        });
        const text = extractTextContent((res as { content?: unknown })?.content);
        const parsed = parseJsonBlock(text);
        if (!Array.isArray(parsed)) return null;
        return parsed.filter((item): item is string => typeof item === "string");
      } catch {
        return null;
      }
    };
  }

  function createDreamModelHandler() {
    return async ({
      orient,
      files,
      transcripts,
      executeCommand
    }: {
      orient: Record<string, unknown>;
      files: Array<Record<string, unknown>>;
      transcripts: Array<Record<string, unknown>>;
      executeCommand: (cmd: Record<string, unknown>) => { ok: boolean };
    }): Promise<{ actions: number } | null> => {
      const cfg = memoryConfig();
      const ctx = latestCtx;
      if (!transcripts.length) return null;
      const model = resolveModelForSlot(ctx, cfg.dream);
      if (!ctx?.modelRegistry || !model) return null;

      try {
        const res = await ctx.modelRegistry.complete(model, {
          systemPrompt:
            "Consolidate durable facts and cross-linked notes using memory_20250818 commands (create/str_replace/insert/delete/rename). Always preserve valid YAML frontmatter (name, description, type, updatedAt). Cite ONLY real existing workspace paths in relatedFiles (never invent or guess paths), never fabricate sourceSessions, and never delete or overwrite pinned: true or sourceKind: human notes (enforced deterministically by dream-guard.mjs). Inspect files[].backlinks, files[].bodyPreview, files[].hasFrontmatter, and orient.brokenLinkDetails: whenever deleting, renaming, or superseding an outdated note, update any referencing notes via str_replace as well. Reply strictly with a JSON array of command objects.",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    orient,
                    files: files.slice(0, 60),
                    transcripts
                  })
                }
              ],
              timestamp: Date.now()
            }
          ]
        });
        const text = extractTextContent((res as { content?: unknown })?.content);
        const parsed = parseJsonBlock(text);
        if (!Array.isArray(parsed)) return null;
        let actions = 0;
        for (const cmd of parsed) {
          if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) continue;
          const cmdObj = cmd as Record<string, unknown>;
          if (cmdObj.command === "view") continue;
          const outcome = executeCommand(cmdObj);
          if (outcome?.ok) actions += 1;
        }
        return { actions };
      } catch {
        return null;
      }
    };
  }

  function buildPort(cwd?: string) {
    if (cwd) services.configure(cwd);
    const cfg = memoryConfig();
    if (cfg.backend === "unconfigured") {
      return createNullMemoryPort({ rootDir: cfg.rootDir ?? "" });
    }
    return createFileMemoryPort({
      cwd: services.cwd,
      storage: cfg.storage ?? "project-global",
      rootDir: cfg.rootDir ?? ".equaxis/memory",
      minIntervalHours: cfg.dream?.minIntervalHours ?? 24,
      minNewSessions: cfg.dream?.minNewSessions ?? 5,
      sideQuery: createSideQueryHandler(),
      consolidateModel: createDreamModelHandler()
    });
  }

  let memoryPort = buildPort();

  function updateStatus(ctx: ExtensionContext): void {
    const cfg = memoryConfig();
    if (cfg.enabled === false || cfg.backend === "unconfigured") {
      services.status.set(ctx, "equaxis-memory", "off");
      return;
    }
    const status = memoryPort.status() as { notesCount?: number; wikiCount?: number };
    services.status.set(
      ctx,
      "equaxis-memory",
      `${status.notesCount ?? 0} notes · ${status.wikiCount ?? 0} wiki`
    );
  }

  pi.registerTool({
    name: "cross_project_memory", label: "Cross-project experience", defaultActive: false,
    description: "Search, list, share or forget grounded experience in user-authorized projects. For share include category, title, content and premise.",
    parameters: Type.Object({
      command: Type.Union(["search","list","share","forget"].map(c => Type.Literal(c))),
      query: Type.Optional(Type.String()), id: Type.Optional(Type.String()),
      category: Type.Optional(Type.Union(["architecture_constraint","team_preference","failure_root_cause"].map(c => Type.Literal(c)))),
      title: Type.Optional(Type.String({maxLength:160})), content: Type.Optional(Type.String({maxLength:4096})),
      premise: Type.Optional(Type.String({maxLength:240}))
    }, {additionalProperties:false}),
    async execute(_id, input, _signal, _update, ctx) {
      const details = await executeCrossProjectCommand({ cwd:ctx.cwd, sessionId:ctx.sessionManager.getSessionId() },input);
      return {content:[{type:"text" as const,text:JSON.stringify(details)}],details};
    }
  });

  pi.registerTool({
    name: "memory",
    label: "Project Memory",
    description:
      "Read and maintain persistent project memory files under MEMORY.md, notes/, and wiki/. Keep notes focused with brief YAML frontmatter (name, description, type: user|feedback|project|reference) and optional relatedFiles JSON array, anchorCommit hex SHA and rationale to detect drift for durable user preferences, workflow feedback, project architecture/decisions, and external references across sessions, and maintain concise links in MEMORY.md.",
    promptSnippet: "Inspect or update persistent project memory files (MEMORY.md, notes/, wiki/)",
    promptGuidelines: [
      "Treat memory as a hint about past sessions — verify cited files, symbols, and behavior against live code."
    ],
    parameters: MEMORY_TOOL_PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      latestCtx = ctx;
      const cfg = memoryConfig();
      if (cfg.enabled === false || cfg.backend === "unconfigured") {
        return {
          content: [{ type: "text", text: "Equaxis memory is disabled or unconfigured in .equaxis/equaxis.json." }],
          details: { ok: false, disabled: true }
        };
      }
      if (ctx?.cwd && ctx.cwd !== services.cwd) {
        memoryPort = buildPort(ctx.cwd);
      }
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "";
      const sourceEntryId =
        (ctx?.sessionManager as { getLeafId?: () => string | null } | undefined)?.getLeafId?.() ?? "";
      const result = memoryPort.executeToolCommand(params, {
        provenance: {
          sourceSession: sessionId,
          sourceEntryId,
          sourceKind: "human"
        }
      });
      if (result.ok && params.command !== "view") {
        midTurnCompactMemoryText = null;
        if (params.command === "create") {
          try {
            pi.appendEntry?.("equaxis-memory-mutation", {
              command: "create",
              relPath: result.relPath,
              sessionId
            });
          } catch (err: unknown) {
            // catch-ok: standalone extension tests or early tool invocations may not have an initialized Pi ExtensionRunner; note & provenance are already persisted on disk
            const msg = err instanceof Error ? err.message : String(err ?? "");
            if (!msg.includes("Extension runtime not initialized")) {
              services.trace.record(ctx, "memory_mutation_entry_failed", {
                level: "debug",
                error: msg
              });
            }
          }
        }
        services.trace.record(ctx, "memory_mutated", { command: params.command, path: result.relPath ?? result.path ?? result.newPath });
        updateStatus(ctx);
      }
      return {
        content: [
          {
            type: "text",
            text: result.ok
              ? String(result.output ?? "OK")
              : `Memory error (${result.code ?? "ERROR"}): ${result.error}`
          }
        ],
        details: result
      };
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    pendingMidTurnCompactReinject = false;
    midTurnCompactMemoryText = null;
    hydrateMemoryStateFromBranch(ctx);
    memoryPort = buildPort(ctx.cwd);
    const status = memoryPort.status() as Record<string, unknown>;
    services.trace.record(ctx, "memory_status", {
      level: "debug",
      backend: status.backend,
      initialized: status.initialized,
      totalMemories: status.totalMemories,
      notesCount: status.notesCount,
      wikiCount: status.wikiCount
    });
    updateStatus(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    latestCtx = ctx;
    pendingMidTurnCompactReinject = false;
    midTurnCompactMemoryText = null;
    hydrateMemoryStateFromBranch(ctx);
  });

  pi.on("session_compact", async () => {
    // 压缩上下文后重置已加载笔记清单与索引指纹，并标记 mid-turn 持续补注（临时投影不污染持久化去重状态）
    loadedMemoryPaths.clear();
    injectedIndexHash = "";
    pendingMidTurnCompactReinject = true;
    midTurnCompactMemoryText = null;
  });

  pi.on("context", async (event, ctx) => {
    let working = Array.isArray(event.messages) ? event.messages : [];
    let mutated = false;
    if (pendingMidTurnCompactReinject) {
      const hasInjectedCustom = working.some((m: any) => m?.role === "custom" && m?.customType === "equaxis-memory" && m?.details?.midTurnCompactReinject);
      if (!hasInjectedCustom) {
        if (midTurnCompactMemoryText === null) {
          const cfg = memoryConfig();
          if (cfg.enabled !== false && cfg.autoRecall !== false && cfg.backend !== "unconfigured") {
            if (ctx?.cwd && ctx.cwd !== services.cwd) memoryPort = buildPort(ctx.cwd);
            const { sessionId, branchEntryIds } = collectBranchLineageContext(ctx);
            const injected = (await memoryPort.loadInjectedContext({
              prompt: activePrompt,
              maxRelevant: Math.min(3, cfg.recallLimit ?? 5),
              maxChars: Math.min(4000, cfg.maxContextChars ?? 8000),
              alreadyLoaded: [...loadedMemoryPaths],
              previousIndexHash: injectedIndexHash,
              sessionId,
              branchEntryIds
            })) as { empty: boolean; text: string };
            midTurnCompactMemoryText = !injected.empty && injected.text ? injected.text : "";
          } else midTurnCompactMemoryText = "";
        }
        const lastMsg = working[working.length - 1] as ProjectionMsg | undefined;
        const alreadyInUser = Boolean(midTurnCompactMemoryText && lastMsg?.role === "user" && extractTextContent(lastMsg.content).includes(midTurnCompactMemoryText));
        if (midTurnCompactMemoryText && !alreadyInUser) {
          working = [...working, { role: "custom" as const, customType: "equaxis-memory", display: false, timestamp: Date.now(), content: midTurnCompactMemoryText, details: { midTurnCompactReinject: true } }];
          mutated = true;
        }
      }
    }
    const projected = projectMemoryContextMessages(working);
    return projected !== working ? { messages: projected } : mutated ? { messages: working } : undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    latestCtx = ctx;
    pendingMidTurnCompactReinject = false;
    midTurnCompactMemoryText = null;
    const cfg = memoryConfig();
    if (!isBeforeAgentStartUserRun(event)) {
      lastRunWasUser = false;
      activePrompt = "";
      return;
    }

    lastRunWasUser = true;
    const promptText = beforeAgentStartText(event);
    const cleanPrompt = stripEquaxisControlBlocks(promptText);
    activePrompt = cleanPrompt;
    if (cfg.enabled === false || cfg.autoRecall === false || cfg.backend === "unconfigured") return;

    if (ctx?.cwd && ctx.cwd !== services.cwd) {
      memoryPort = buildPort(ctx.cwd);
    }

    let crossProjectText = "";
    try {
      crossProjectText = recallCrossProject({cwd:services.cwd},cleanPrompt,cfg.maxContextChars ?? 8000);
    } catch {
      services.trace.record(ctx,"cross_project_recall_skipped",{reason:"invalid_config_or_graph"});
    }
    const { sessionId, branchEntryIds } = collectBranchLineageContext(ctx);
    const injected = (await memoryPort.loadInjectedContext({
      crossProjectText, prompt: cleanPrompt, maxRelevant: cfg.recallLimit ?? 5, maxChars: cfg.maxContextChars ?? 8000,
      alreadyLoaded: [...loadedMemoryPaths], previousIndexHash: injectedIndexHash,
      sessionId, branchEntryIds
    })) as { empty: boolean; indexHash?: string; indexIncluded?: boolean; text: string; chars: number; truncated: boolean; relevant: Array<{ path: string; drift?: { status: string } }> };
    if (injected.empty || !injected.text) return;

    for (const item of injected.relevant ?? []) if (item?.path) loadedMemoryPaths.add(item.path);
    if (injected.indexIncluded && injected.indexHash) injectedIndexHash = injected.indexHash;

    services.trace.record(ctx, "memory_context_injected", {
      chars: injected.chars,
      relevantCount: injected.relevant.length,
      driftedCount: injected.relevant.filter(n=>["drifted","missing"].includes(n.drift?.status ?? "")).length,
      verifiedCount: injected.relevant.filter(n=>n.drift?.status==="verified").length,
      truncated: injected.truncated,
      indexIncluded: Boolean(injected.indexIncluded)
    });

    // 通过独立上下文消息返回动态记忆而非改写 systemPrompt，保护服务端 KV Prefix Cache 稳定命中
    return {
      message: {
        customType: "equaxis-memory",
        content: injected.text,
        display: false,
        details: {
          relevantPaths: injected.relevant.map((item) => item.path),
          truncated: injected.truncated,
          chars: injected.chars,
          indexHash: injected.indexHash ?? "",
          indexIncluded: Boolean(injected.indexIncluded)
        }
      }
    };
  });

  pi.on("agent_end", async (event, ctx) => {
    latestCtx = ctx;
    if ((event as { willRetry?: boolean } | undefined)?.willRetry === true) return;
    const cfg = memoryConfig();
    if (cfg.enabled === false || cfg.backend === "unconfigured" || !lastRunWasUser) {
      activePrompt = "";
      lastRunWasUser = false;
      return;
    }

    try {
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      const summary = extractTurnSummary(messages, activePrompt);
      if (summary.userPrompt || summary.assistantSummary) {
        const entryId =
          (ctx?.sessionManager as { getLeafId?: () => string | null } | undefined)?.getLeafId?.() ?? "";
        memoryPort.recordTurn({
          sessionId: ctx?.sessionManager?.getSessionId?.() ?? "session",
          entryId,
          userPrompt: summary.userPrompt,
          assistantSummary: summary.assistantSummary,
          toolsUsed: summary.toolsUsed,
          maxChars: cfg.maxStoredMessageChars ?? 24000
        });
      }

      if (cfg.dream?.enabled !== false && !inFlightDream) {
        const gates = memoryPort.checkDreamGates() as { shouldRun?: boolean };
        if (gates.shouldRun) {
          inFlightDream = memoryPort
            .dream({ force: false })
            .then((outcome: DreamOutcome) => {
              services.trace.record(ctx, "memory_dream_auto", {
                ran: outcome.ran,
                stats: outcome.stats ?? null
              });
              updateStatus(ctx);
            })
            .catch((err: unknown) => {
              services.trace.record(ctx, "memory_dream_failed", {
                level: "warn",
                error: services.diagnostics.message(err)
              });
            })
            .finally(() => {
              inFlightDream = null;
            });
        }
      }
    } catch (err: unknown) {
      services.trace.record(ctx, "memory_transcript_failed", {
        level: "warn",
        error: services.diagnostics.message(err)
      });
    } finally {
      activePrompt = "";
      lastRunWasUser = false;
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    latestCtx = ctx;
    const cfg = memoryConfig();
    try {
      if (inFlightDream) {
        await inFlightDream;
      } else if (
        cfg.enabled !== false &&
        cfg.backend !== "unconfigured" &&
        cfg.dream?.enabled !== false &&
        cfg.dream?.onShutdown === true
      ) {
        await memoryPort.dream({ force: false });
      }
    } catch (err: unknown) {
      services.trace.record(ctx, "memory_shutdown_dream_failed", {
        level: "warn",
        error: services.diagnostics.message(err)
      });
    }
    loadedMemoryPaths.clear();
    injectedIndexHash = "";
    pendingMidTurnCompactReinject = false;
    midTurnCompactMemoryText = null;
    await memoryPort.dispose();
    await services.dispose();
  });

  async function loadMemoryPanelSnapshot() {
    const status = memoryPort.status() as Record<string, unknown>;
    const health = memoryPort.inspectHealth() as Record<string, unknown>;
    const hits = (await memoryPort.search("", { limit: 50 })) as Array<Record<string, unknown>>;
    const items = [...hits];
    const idxView = memoryPort.executeToolCommand({ command: "view", path: "MEMORY.md" }) as {
      ok?: boolean;
      kind?: string;
      content?: string;
      age?: { label?: string };
    };
    if (idxView?.ok && idxView.kind === "file" && typeof idxView.content === "string") {
      items.unshift({
        id: "MEMORY.md",
        path: "MEMORY.md",
        name: "MEMORY.md（长期记忆索引）",
        type: "index",
        area: "index",
        description: "项目持久化记忆总览索引",
        content: idxView.content,
        age: idxView.age,
        score: 1
      });
    }
    return { status, health, items };
  }

  pi.registerCommand("memory", {
    description: "Show Equaxis file-based memory status, promote note (/memory promote <relPath>), search, and dream panel",
    handler: async (args, ctx: ExtensionContext) => {
      latestCtx = ctx;
      if (ctx?.cwd && ctx.cwd !== services.cwd) {
        memoryPort = buildPort(ctx.cwd);
      }
      const trimmed = String(args ?? "").trim();
      const promoteMatch = trimmed.match(/^promote(?:\s+(.+))?$/i);
      if (promoteMatch) {
        const relPath = String(promoteMatch[1] ?? "").trim();
        if (!relPath) {
          ctx.ui.notify("Usage: /memory promote <relPath>", "warning");
          return;
        }
        const promoted = memoryPort.promoteNote(relPath) as {
          ok?: boolean;
          relPath?: string;
          error?: string;
        };
        if (promoted?.ok) {
          updateStatus(ctx);
          ctx.ui.notify(`Promoted /memories/${promoted.relPath ?? relPath} to project-shared memory.`, "info");
        } else {
          ctx.ui.notify(`Failed to promote ${relPath}: ${promoted?.error ?? "unknown error"}`, "warning");
        }
        return;
      }
      if (!trimmed && (ctx as { mode?: string }).mode === "tui" && ctx.hasUI && typeof ctx.ui.custom === "function") {
        // 路由级懒加载记忆与知识浮层
        const { MemoryOverlayPanel } = await import("../../src/tui/memory-panel.mjs");
        const initial = await loadMemoryPanelSnapshot();
        await ctx.ui.custom<void>(
          (tui, theme, _keybindings, done) =>
            new MemoryOverlayPanel({
              ...initial,
              theme,
              done,
              requestRender: () => tui.requestRender(),
              onSearch: async (query: string) => (await memoryPort.search(query, { limit: 50 })) as MemorySearchHit[],
              onTriggerDream: async () => {
                const outcome = (await memoryPort.dream({ force: true })) as DreamOutcome;
                updateStatus(ctx);
                const snap = await loadMemoryPanelSnapshot();
                return { outcome, ...snap };
              },
              onRefresh: loadMemoryPanelSnapshot
            }),
          { overlay: true, overlayOptions: { anchor: "center", width: "88%", minWidth: 64, maxHeight: "86%" } }
        );
        return;
      }

      const health = memoryPort.inspectHealth() as Record<string, unknown>;
      const status = memoryPort.status() as Record<string, unknown>;
      ctx.ui.notify(formatMemoryTextSummary(status, health), "info");
    }
  });

  pi.registerCommand("memory-search", {
    description: "Search Equaxis project memory notes and wiki: /memory-search <query>",
    handler: async (args, ctx: ExtensionContext) => {
      latestCtx = ctx;
      const query = args.trim();
      if (!query) {
        ctx.ui.notify("Usage: /memory-search <query>", "warning");
        return;
      }
      const matches = (await memoryPort.search(query, { limit: 10 })) as MemorySearchHit[];
      if (!matches.length) {
        ctx.ui.notify(`No matching memory notes found for "${query}".`, "info");
        return;
      }
      const summary = matches
        .map((m) => `- [${m.type}] ${m.path} (${m.age?.label ?? "today"}, score=${m.score}): ${m.description ?? ""}`)
        .join("\n");
      ctx.ui.notify(summary, "info");
    }
  });

  pi.registerCommand("memory-dream", {
    description: "Consolidate transcripts, notes, and wiki into MEMORY.md (/memory-dream [--if-due | history | rollback [cycleId]])",
    handler: async (args, ctx: ExtensionContext) => {
      latestCtx = ctx;
      if (ctx?.cwd && ctx.cwd !== services.cwd) {
        memoryPort = buildPort(ctx.cwd);
      }
      const trimmed = String(args ?? "").trim();
      const tokens = trimmed ? trimmed.split(/\s+/) : [];
      const subcommand = tokens[0]?.toLowerCase() ?? "";

      if (subcommand === "rollback") {
        const rawCycle = tokens[1];
        let cycleId: number | undefined;
        if (rawCycle !== undefined) {
          if (!/^\d+$/.test(rawCycle) || Number(rawCycle) <= 0) {
            ctx.ui.notify(`Invalid Dream cycleId: "${rawCycle}". Usage: /memory-dream rollback [cycleId]`, "warning");
            return;
          }
          cycleId = Number(rawCycle);
        }
        const rollback = memoryPort.rollbackDream(cycleId !== undefined ? { cycleId } : {}) as {
          ok?: boolean;
          rolledBackCycleId?: number;
          restoredFiles?: string[];
          removedFiles?: string[];
          error?: string;
        };
        updateStatus(ctx);
        const outcome = formatDreamRollbackOutcome(rollback);
        ctx.ui.notify(outcome.message, outcome.level);
        return;
      }

      if (subcommand === "history") {
        const entries = memoryPort.dreamHistory({ limit: 10 }) as Array<Record<string, unknown>>;
        ctx.ui.notify(formatDreamHistorySummary(entries), "info");
        return;
      }

      const ifDue = tokens.includes("--if-due");
      const result = (await memoryPort.dream({ force: !ifDue })) as DreamOutcome;
      updateStatus(ctx);
      const { formatDreamFeedbackText } = await import("../../src/tui/memory-panel.mjs");
      ctx.ui.notify(formatDreamFeedbackText(result), result.ran ? "info" : "warning");
    }
  });
}
