import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isPermissionModeAllowed, isUnrestrictedPermissionMode } from "#protocol/permission";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface ToolCatalogExtensionOptions {
  loadCatalog?: () => Promise<typeof import("../../src/tool-catalog.mjs")["defaultToolCatalog"]>;
  maxCandidates?: number;
}

interface CandidateEntry {
  name: string;
  namespace: string;
  summary: string;
  score: number;
  kind?: string;
  connector?: string;
  policy?: string;
  blocked?: boolean;
}

export default function toolCatalogExtension(pi: ExtensionAPI, options: ToolCatalogExtensionOptions = {}): void {
  // 注册阶段保持 idle，首次调用 tool_search 时才加载静态工具目录模块
  const catalogService = createLazyService({
    name: "tool-catalog",
    owner: pi,
    load: options.loadCatalog ?? (async () => (await import("../../src/tool-catalog.mjs")).defaultToolCatalog)
  });

  // 仅当运行时存在桌面连接器策略环境变量时才按需加载 loop-guard，保持启动阶段零重依赖
  let connectorPolicyEvaluatorPromise: Promise<{
    evaluateConnectorPolicy?: (
      toolName: string,
      rawPoliciesJson?: string
    ) => { matched: boolean; connector?: string; policy?: string };
  } | null> | null = null;

  async function resolveCandidatePolicies(candidates: CandidateEntry[], ctx?: { cwd?: string }): Promise<CandidateEntry[]> {
    if (isUnrestrictedPermissionMode(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE)) {
      const targetCwd = ctx?.cwd ?? lastSessionCwd ?? process.cwd();
      let constraints: Record<string, unknown> | undefined;
      try {
        const { loadEquaxisConfig } = await import("../../src/equaxis-config.mjs");
        const cfg = loadEquaxisConfig(targetCwd);
        const rawConstraints = cfg?.reliability?.permissionModeConstraints;
        constraints =
          rawConstraints && typeof rawConstraints === "object" && !Array.isArray(rawConstraints)
            ? (rawConstraints as Record<string, unknown>)
            : undefined;
      } catch {
        // catch-ok: 配置读取失败时不放宽 Zen 豁免，继续按非 Zen 策略评估连接器
        constraints = { disableZen: true };
      }
      if (isPermissionModeAllowed("zen", constraints).allowed) return candidates;
    }
    const rawPolicies = process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES;
    if (!rawPolicies?.trim() || candidates.length === 0) return candidates;
    if (!connectorPolicyEvaluatorPromise) {
      connectorPolicyEvaluatorPromise = import("../../src/harness/loop-guard.mjs").catch(() => null);
    }
    const mod = await connectorPolicyEvaluatorPromise;
    const evaluate = mod?.evaluateConnectorPolicy;
    if (typeof evaluate !== "function") return candidates;

    return candidates.map((candidate) => {
      let verdict = evaluate(candidate.name, rawPolicies);
      if ((!verdict?.matched || !verdict.policy) && candidate.connector) {
        verdict = evaluate(`${candidate.connector}:${candidate.name}`, rawPolicies);
      }
      if (!verdict?.matched || !verdict.policy) return candidate;
      return {
        ...candidate,
        ...(verdict.connector && !candidate.connector ? { connector: verdict.connector } : {}),
        policy: verdict.policy,
        ...(verdict.policy === "block" ? { blocked: true } : {})
      };
    });
  }

  function tokenizeSearchQuery(query: string): string[] {
    const base = String(query ?? "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}_.-]+/u)
      .filter((token) => token.length > 1);
    const out: string[] = [];
    const cjkRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    for (const part of base) {
      out.push(part);
      if (cjkRe.test(part)) {
        const chars = [...part];
        for (let i = 0; i < chars.length - 1; i += 1) {
          out.push(chars[i] + chars[i + 1]);
        }
      }
    }
    return [...new Set(out)];
  }

  /** Live MCP tools (mcp__server__tool) from the kernel's registry. Pi < 1.x
   * has no dynamic MCP registration; the guard keeps the dual-kernel build
   * working. Deferred/codemode MCP tools are invisible to the static catalog
   * — without this merge, tool_search can never discover them, which defeats
   * the deferred exposure model (skill-embedded MCP included). */
  function liveMcpCandidates(query: string, namespaceFilter?: string): CandidateEntry[] {
    const getAllTools = (pi as unknown as { getAllTools?: () => Array<{ name: string; namespace?: string; description?: string; exposure?: string }> }).getAllTools;
    if (typeof getAllTools !== "function") return [];
    let tools: Array<{ name: string; namespace?: string; description?: string; exposure?: string }>;
    try {
      tools = getAllTools.call(pi) ?? [];
    } catch {
      // catch-ok: 运行期暂未暴露 MCP 工具列表时安全回退空列表。
      return [];
    }
    const queryTokens = tokenizeSearchQuery(query);
    const candidates: Array<{ name: string; namespace: string; summary: string; score: number; kind: string }> = [];
    for (const tool of tools) {
      if (!tool?.name?.startsWith("mcp__")) continue;
      if (tool.exposure === "hidden") continue;
      const server = tool.name.split("__")[1] ?? "";
      const shortName = tool.name.split("__").slice(2).join("__") || tool.name;
      if (namespaceFilter && namespaceFilter !== `mcp__${server}` && namespaceFilter !== server) continue;
      const haystack = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
      let score = 0;
      for (const token of queryTokens) {
        if (haystack.includes(token)) score += 1;
        if (shortName.toLowerCase().includes(token)) score += 1;
        if (server.toLowerCase().includes(token)) score += 1;
      }
      if (score === 0 && queryTokens.length) continue;
      candidates.push({
        name: tool.name,
        namespace: `mcp__${server}`,
        summary: `${tool.description ? String(tool.description).slice(0, 160) : "MCP tool from " + server} (server: ${server}, tool: ${shortName})`,
        score,
        kind: "mcp"
      });
    }
    return candidates.sort((a, b) => b.score - a.score);
  }

  function inferExtensionNamespace(tool: { name: string; namespace?: unknown }): string {
    if (typeof tool.namespace === "string" && tool.namespace.trim()) return tool.namespace.trim();
    if (tool.namespace && typeof tool.namespace === "object" && "name" in tool.namespace && typeof (tool.namespace as { name?: unknown }).name === "string") {
      return String((tool.namespace as { name: string }).name);
    }
    const name = tool.name;
    if (name === "schedule_manage" || name === "notify_user") return "automation";
    if (name === "context_pin") return "context";
    if (name === "memory" || name === "cross_project_memory") return "memory";
    if (name === "todo_write" || name === "task_update" || name === "task_list") return "tasks";
    if (name === "settings_panel") return "settings";
    if (name === "refine_propose") return "refine";
    if (name.startsWith("checkpoint_")) return "checkpoint";
    if (name.startsWith("browser_")) return "browser";
    if (name === "swarm" || name.startsWith("swarm_") || name === "post_message" || name === "read_board") return "swarm";
    if (name.startsWith("subagent_")) return "subagent";
    if (name.startsWith("companion_")) return "companion";
    if (name.startsWith("ast_")) return "ast";
    if (name.startsWith("code_graph_")) return "code_graph";
    if (name.startsWith("wiki_")) return "wiki";
    if (name.startsWith("skill_")) return "skills";
    if (name.startsWith("goal_")) return "goal";
    if (name.startsWith("web_") || ["search", "crawl", "scrape"].includes(name)) return "web";
    if (name.startsWith("lsp_") || name.startsWith("dap_") || name.startsWith("advisor_")) return "protocol";
    return "extension";
  }

  function getActiveToolSet(api: ExtensionAPI): Set<string> | null {
    const getter = (api as unknown as { getActiveTools?: () => string[] }).getActiveTools;
    if (typeof getter !== "function") return null;
    try {
      const list = getter.call(api);
      return Array.isArray(list) ? new Set(list) : null;
    } catch {
      // catch-ok: 旧版或受限运行期未实现 getActiveTools 时安全降级，不影响工具搜索。
      return null;
    }
  }

  /** 读取当前运行时已注册且非 hidden 的真实工具名集合；未暴露或为空时返回 null 兼容轻量 mock。 */
  function getRegisteredToolNames(api: ExtensionAPI): Set<string> | null {
    const getter = (api as unknown as { getAllTools?: () => Array<{ name: string; exposure?: string }> }).getAllTools;
    if (typeof getter !== "function") return null;
    try {
      const list = getter.call(api);
      if (!Array.isArray(list) || list.length === 0) return null;
      return new Set(list.filter((tool) => tool?.name && tool.exposure !== "hidden").map((tool) => tool.name));
    } catch {
      // catch-ok: 运行期暂未暴露完整工具池时回退 null，不阻断静态目录检索。
      return null;
    }
  }

  /** 动态索引 Pi 运行时已注册的非 MCP 扩展/内置工具，补全静态 9 工具目录的盲区。 */
  function liveExtensionCandidates(
    query: string,
    namespaceFilter: string | undefined,
    excludeNames: Set<string>
  ): CandidateEntry[] {
    const getAllTools = (pi as unknown as {
      getAllTools?: () => Array<{ name: string; namespace?: unknown; description?: string; exposure?: string }>;
    }).getAllTools;
    if (typeof getAllTools !== "function") return [];
    let tools: Array<{ name: string; namespace?: unknown; description?: string; exposure?: string }>;
    try {
      tools = getAllTools.call(pi) ?? [];
    } catch {
      // catch-ok: 运行期暂未暴露工具列表时安全回退空列表。
      return [];
    }
    const activeSet = getActiveToolSet(pi);
    const queryTokens = tokenizeSearchQuery(query);
    const candidates: CandidateEntry[] = [];
    for (const tool of tools) {
      if (!tool?.name || tool.name === "tool_search" || tool.name.startsWith("mcp__")) continue;
      if (tool.exposure === "hidden") continue;
      if (excludeNames.has(tool.name)) continue;
      const ns = inferExtensionNamespace(tool);
      if (namespaceFilter && namespaceFilter !== ns) continue;
      const haystack = `${tool.name} ${ns} ${tool.description ?? ""}`.toLowerCase();
      let score = 0;
      for (const token of queryTokens) {
        if (haystack.includes(token)) score += 1;
        if (tool.name.toLowerCase().includes(token)) score += 2;
        if (ns.toLowerCase().includes(token)) score += 1;
      }
      if (score === 0 && queryTokens.length) continue;
      const isDeferred = tool.exposure === "deferred" || (activeSet !== null && !activeSet.has(tool.name));
      candidates.push({
        name: tool.name,
        namespace: ns,
        summary: String(tool.description ?? `Registered tool ${tool.name}`).slice(0, 160),
        score,
        kind: isDeferred ? "deferred" : "extension"
      });
    }
    return candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  }

  /**
   * 按需增量激活高置信匹配工具（覆盖 MCP 与 defaultActive: false 的延迟扩展工具）：
   * - 跳过被连接器策略 `"block"` 拦截的工具，防止无意义修改 `tools[]` 破坏 KV Cache；
   * - 按相对最高分与显式点名收敛激活数（高分存在时不误激活低分长尾噪声工具）。
   */
  function activateMatchedTools(
    api: ExtensionAPI,
    candidates: CandidateEntry[],
    options: { query?: string; limit?: number; activate?: boolean } = {}
  ): string[] {
    if (options.activate === false || !candidates.length) return [];
    const rawQuery = String(options.query ?? "").trim();
    if (!rawQuery) return [];

    const queryTokenSet = new Set(tokenizeSearchQuery(rawQuery));

    // topScore 必须基于全量候选计算，防止高分工具被 connector block 后由低分噪声递补激活
    const topScore = Math.max(...candidates.map((c) => c.score ?? 0));
    if (topScore <= 0) return [];

    const minActivationScore =
      topScore >= 4 ? Math.max(3, Math.ceil(topScore * 0.5)) : topScore;

    // 跨 >=3 个命名空间且 >=8 个 token 的宽泛工具盘点默认仅返回目录清单，避免整轮触发激活改写 tools[] 打穿 KV Cache
    if (options.activate === undefined && queryTokenSet.size >= 8) {
      const qualifiedNamespaces = new Set(
        candidates
          .filter((c) => (c.score ?? 0) >= minActivationScore)
          .map((c) => c.namespace)
          .filter(Boolean)
      );
      if (qualifiedNamespaces.size >= 3) {
        return [];
      }
    }

    const eligible = candidates.filter((c) => !c.blocked && c.policy !== "block");
    if (!eligible.length) return [];

    const lowerQuery = rawQuery.toLowerCase();
    const isExplicitlyNamed = (name: string) => {
      const lowerName = name.toLowerCase();
      return queryTokenSet.has(lowerName) || lowerQuery.includes(lowerName);
    };

    const maxAutoActivate = Math.min(Math.max(1, Number(options.limit ?? 5)), 3);
    const selected: CandidateEntry[] = [];
    for (const candidate of eligible) {
      const explicit = isExplicitlyNamed(candidate.name);
      if ((candidate.score ?? 0) < minActivationScore && !explicit) continue;
      if (selected.length < maxAutoActivate || explicit) {
        selected.push(candidate);
      }
    }
    if (!selected.length) return [];

    const controller = api as unknown as {
      getAllTools?: () => Array<{ name: string; exposure?: string }>;
      getActiveTools?: () => string[];
      setActiveTools?: (names: string[]) => void;
    };
    if (typeof controller.getActiveTools !== "function" || typeof controller.setActiveTools !== "function") return [];
    try {
      const active = controller.getActiveTools.call(api) ?? [];
      const activeSet = new Set(active);
      const allTools = typeof controller.getAllTools === "function" ? (controller.getAllTools.call(api) ?? []) : [];
      const activatableNames = new Set(
        allTools.filter((tool) => tool?.name && tool.exposure !== "hidden").map((tool) => tool.name)
      );
      const additions: string[] = [];
      for (const candidate of selected) {
        if (!candidate?.name || activeSet.has(candidate.name)) continue;
        // 兼容未提供 getAllTools 的轻量运行期 mock：此时仍对 mcp/deferred 候选放行。
        const canActivate =
          activatableNames.size > 0
            ? activatableNames.has(candidate.name)
            : candidate.kind === "mcp" || candidate.kind === "deferred";
        if (canActivate && !additions.includes(candidate.name)) {
          additions.push(candidate.name);
        }
      }
      if (!additions.length) return [];
      controller.setActiveTools.call(api, [...active, ...additions]);
      return additions;
    } catch {
      // catch-ok: 运行期不支持动态激活工具或测试 mock 受限时安全降级为空激活列表。
      return [];
    }
  }

  const ToolSearchSchema = Type.Object({
    query: Type.String({ minLength: 1, description: "Task or capability to search for" }),
    namespace: Type.Optional(Type.String({ description: "Optional namespace filter" })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
    maxTokens: Type.Optional(Type.Integer({ minimum: 50, maximum: 4000, default: 1200 })),
    activate: Type.Optional(
      Type.Boolean({ default: true, description: "Auto-activate matches; set false when just listing tools" })
    )
  });

  let lastSessionCwd: string | undefined;

  pi.on("session_start", async (_event, ctx) => {
    lastSessionCwd = ctx?.cwd;
  });

  async function resolveDefaultSearchLimit(ctx?: { cwd?: string }): Promise<number> {
    const explicit = Number(options.maxCandidates);
    if (Number.isFinite(explicit) && explicit >= 1) {
      return Math.min(10, Math.max(1, Math.trunc(explicit)));
    }
    const targetCwd = ctx?.cwd ?? lastSessionCwd;
    if (!targetCwd) return 5;
    try {
      const { loadEquaxisConfig } = await import("../../src/equaxis-config.mjs");
      const cfg = loadEquaxisConfig(targetCwd);
      const configured = Number(cfg?.reliability?.toolRouting?.maxCandidates ?? 5);
      if (Number.isFinite(configured) && configured >= 1) {
        return Math.min(10, Math.max(1, Math.trunc(configured)));
      }
    } catch {
      // catch-ok: 工作区无配置或测试 mock 受限时安全回退默认 5 个候选
    }
    return 5;
  }

  pi.registerTool<typeof ToolSearchSchema, Record<string, unknown>>({
    name: "tool_search",
    label: "Tool Search",
    description:
      "Search and activate deferred Equaxis & MCP tools on demand.",
    promptSnippet: "Find and activate deferred tools by capability",
    promptGuidelines: [
      "Deferred tools via tool_search: web(web_search/web_crawl), browser, docs(xlsx/docx/pptx/pdf/large csv), tasks(todo_write/task_update/task_list), memory, swarm/subagents, lsp/ast/code_graph, wiki, skills, settings_panel, MCP. Activate only when task complexity needs them."
    ],
    parameters: ToolSearchSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const mcpResults = liveMcpCandidates(params.query, params.namespace);
      const limit = params.limit ?? (await resolveDefaultSearchLimit(ctx as { cwd?: string } | undefined));
      const init = await catalogService.tryEnsure();
      if (!init.ok) {
        const fallbackExt = liveExtensionCandidates(params.query, params.namespace, new Set(mcpResults.map((item) => item.name)));
        const combinedFallback = [...mcpResults, ...fallbackExt].sort(
          (a, b) => (b.score ?? 0) - (a.score ?? 0) || a.name.localeCompare(b.name)
        );
        const merged = await resolveCandidatePolicies(combinedFallback.slice(0, limit), ctx as { cwd?: string } | undefined);
        const activated = activateMatchedTools(pi, merged, {
          query: params.query,
          limit,
          activate: params.activate
        });
        const blocked = merged
          .filter((item) => item.blocked)
          .map((item) => ({ name: item.name, connector: item.connector ?? null, policy: "block" }));
        const payload = {
          query: params.query,
          candidates: merged,
          activated,
          ...(blocked.length > 0 ? { blocked } : {}),
          degraded: true,
          service: catalogService.name,
          status: init.status,
          reason: init.reason
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          details: {
            ...payload,
            catalogSize: 0,
            mcpCandidates: mcpResults.length,
            extensionCandidates: fallbackExt.length
          }
        };
      }

      const defaultToolCatalog = init.value;
      const registeredNames = getRegisteredToolNames(pi);
      const rawResults = defaultToolCatalog.search(params.query, {
        ...params,
        limit: registeredNames ? Math.max(limit * 2, 10) : limit
      });
      // 运行时若已知真实注册工具池，剔除当前未加载的静态幽灵条目，避免激活返回 [] 误导模型。
      const results = registeredNames
        ? rawResults.filter((item: { name: string }) => registeredNames.has(item.name))
        : rawResults;
      const seenNames = new Set<string>([
        ...mcpResults.map((item) => item.name),
        ...results.map((item: { name: string }) => item.name)
      ]);
      const extResults = liveExtensionCandidates(params.query, params.namespace, seenNames);
      // 合并静态目录、运行时扩展与 MCP 候选后统一按分数降序重排，避免低分 MCP 工具挤占高分本地工具。
      const rankedTools = [...mcpResults, ...results, ...extResults].sort(
        (a: { name: string; score?: number }, b: { name: string; score?: number }) =>
          (b.score ?? 0) - (a.score ?? 0) || a.name.localeCompare(b.name)
      );
      const merged = await resolveCandidatePolicies(rankedTools.slice(0, limit), ctx as { cwd?: string } | undefined);
      const activated = activateMatchedTools(pi, merged, {
        query: params.query,
        limit,
        activate: params.activate
      });
      const blocked = merged
        .filter((item) => item.blocked)
        .map((item) => ({ name: item.name, connector: item.connector ?? null, policy: "block" }));
      const payload = {
        query: params.query,
        candidates: merged,
        activated,
        ...(blocked.length > 0 ? { blocked } : {})
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: {
          ...payload,
          catalogSize: defaultToolCatalog.size,
          mcpCandidates: mcpResults.length,
          extensionCandidates: extResults.length
        }
      };
    }
  });

  pi.on("session_shutdown", async () => {
    await catalogService.dispose();
  });
}
