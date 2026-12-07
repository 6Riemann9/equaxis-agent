import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface ToolCatalogExtensionOptions {
  loadCatalog?: () => Promise<typeof import("../../src/tool-catalog.mjs")["defaultToolCatalog"]>;
}

export default function toolCatalogExtension(pi: ExtensionAPI, options: ToolCatalogExtensionOptions = {}): void {
  // 注册阶段保持 idle，首次调用 tool_search 时才加载静态工具目录模块
  const catalogService = createLazyService({
    name: "tool-catalog",
    owner: pi,
    load: options.loadCatalog ?? (async () => (await import("../../src/tool-catalog.mjs")).defaultToolCatalog)
  });

  /** Live MCP tools (mcp__server__tool) from the kernel's registry. Pi < 1.x
   * has no dynamic MCP registration; the guard keeps the dual-kernel build
   * working. Deferred/codemode MCP tools are invisible to the static catalog
   * — without this merge, tool_search can never discover them, which defeats
   * the deferred exposure model (skill-embedded MCP included). */
  function liveMcpCandidates(query: string, namespaceFilter?: string): Array<{ name: string; namespace: string; summary: string; score: number; kind: string }> {
    const getAllTools = (pi as unknown as { getAllTools?: () => Array<{ name: string; namespace?: string; description?: string; exposure?: string }> }).getAllTools;
    if (typeof getAllTools !== "function") return [];
    let tools: Array<{ name: string; namespace?: string; description?: string; exposure?: string }>;
    try {
      tools = getAllTools.call(pi) ?? [];
    } catch {
      // catch-ok: 运行期暂未暴露 MCP 工具列表时安全回退空列表。
      return [];
    }
    const queryTokens = String(query ?? "").toLowerCase().split(/[^a-z0-9_.-]+/).filter((token) => token.length > 1);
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
  ): Array<{ name: string; namespace: string; summary: string; score: number; kind: string }> {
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
    const queryTokens = String(query ?? "").toLowerCase().split(/[^a-z0-9_.-]+/).filter((token) => token.length > 1);
    const candidates: Array<{ name: string; namespace: string; summary: string; score: number; kind: string }> = [];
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
   * 按需增量激活匹配的工具（覆盖 MCP 与 defaultActive: false 的延迟扩展工具）：
   * 仅对存在于 getAllTools()、非 hidden 且尚未激活的工具调用 setActiveTools。
   */
  function activateMatchedTools(api: ExtensionAPI, candidates: Array<{ name: string; kind: string }>): string[] {
    if (!candidates.length) return [];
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
      for (const candidate of candidates) {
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
    namespace: Type.Optional(Type.String({ description: "Optional namespace such as workspace, memory, web, or execution" })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
    maxTokens: Type.Optional(Type.Integer({ minimum: 50, maximum: 4000, default: 1200 }))
  });

  pi.registerTool<typeof ToolSearchSchema, Record<string, unknown>>({
    name: "tool_search",
    label: "Tool Search",
    description:
      "Search and auto-activate deferred Equaxis & MCP tools on demand (including web_search, web_crawl, browser_action, swarm, subagent_*, companion_*, wiki_*, lsp_query, skill_*, settings_panel, ast_*, code_graph_*, and MCP tools).",
    promptSnippet: "Find and activate deferred Equaxis/MCP tools by task or capability",
    promptGuidelines: [
      "Specialty tools (web_search, web_crawl, browser_action, swarm, subagent_*, companion_*, wiki_*, lsp_query, skill_*, settings_panel, ast_*, code_graph_*, MCP tools) start deferred to keep context slim; call tool_search to activate them before use.",
      "Prefer the highest-scoring candidate, then call the newly activated tool on the next turn."
    ],
    parameters: ToolSearchSchema,
    async execute(_toolCallId, params) {
      const mcpResults = liveMcpCandidates(params.query, params.namespace);
      const limit = params.limit ?? 5;
      const init = await catalogService.tryEnsure();
      if (!init.ok) {
        const fallbackExt = liveExtensionCandidates(params.query, params.namespace, new Set(mcpResults.map((item) => item.name)));
        const merged = [...mcpResults, ...fallbackExt].slice(0, limit);
        const activated = activateMatchedTools(pi, merged);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              query: params.query,
              candidates: merged,
              activated,
              degraded: true,
              service: catalogService.name,
              status: init.status,
              reason: init.reason
            }, null, 2)
          }],
          details: {
            query: params.query,
            candidates: merged,
            activated,
            catalogSize: 0,
            mcpCandidates: mcpResults.length,
            extensionCandidates: fallbackExt.length,
            degraded: true,
            service: catalogService.name,
            status: init.status,
            reason: init.reason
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
      // 合并静态目录与运行时扩展工具后统一按分数重排，避免低分静态词命中挤占高分扩展工具。
      const rankedTools = [...results, ...extResults].sort(
        (a: { name: string; score?: number }, b: { name: string; score?: number }) =>
          (b.score ?? 0) - (a.score ?? 0) || a.name.localeCompare(b.name)
      );
      const merged = [...mcpResults, ...rankedTools].slice(0, limit);
      const activated = activateMatchedTools(pi, merged);
      return {
        content: [{ type: "text", text: JSON.stringify({ query: params.query, candidates: merged, activated }, null, 2) }],
        details: {
          query: params.query,
          candidates: merged,
          activated,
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
