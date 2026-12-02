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

  /** Deferred-load semantics: activate matched MCP tools (additive only) so
   * the model can call them on the next turn. Unknown/hidden names are
   * ignored by the kernel; failures degrade to a no-op. */
  function activateMatchedMcpTools(api: ExtensionAPI, candidates: Array<{ name: string; kind: string }>): string[] {
    if (!candidates.length) return [];
    const controller = api as unknown as { getActiveTools?: () => string[]; setActiveTools?: (names: string[]) => void };
    if (typeof controller.getActiveTools !== "function" || typeof controller.setActiveTools !== "function") return [];
    try {
      const active = controller.getActiveTools.call(api) ?? [];
      const additions = candidates.map((candidate) => candidate.name).filter((name) => !active.includes(name));
      if (!additions.length) return [];
      controller.setActiveTools.call(api, [...active, ...additions]);
      return additions;
    } catch {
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
    description: "Search the smallest relevant set of available tools before choosing an unfamiliar tool.",
    promptSnippet: "Find candidate tools by task, namespace, or capability",
    promptGuidelines: [
      "Use tool_search when more than one tool could satisfy the request or the required tool is unfamiliar.",
      "Prefer the highest-scoring candidate, then inspect its full schema before execution."
    ],
    parameters: ToolSearchSchema,
    async execute(_toolCallId, params) {
      const mcpResults = liveMcpCandidates(params.query, params.namespace);
      const activated = activateMatchedMcpTools(pi, mcpResults);
      const init = await catalogService.tryEnsure();
      if (!init.ok) {
        const merged = mcpResults.slice(0, params.limit ?? 5);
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
            degraded: true,
            service: catalogService.name,
            status: init.status,
            reason: init.reason
          }
        };
      }

      const defaultToolCatalog = init.value;
      const results = defaultToolCatalog.search(params.query, params);
      // Merge: MCP candidates first (they are the live, session-specific
      // surface the static catalog cannot know), then static catalog hits.
      const merged = [...mcpResults, ...results].slice(0, params.limit ?? 5);
      return {
        content: [{ type: "text", text: JSON.stringify({ query: params.query, candidates: merged, activated }, null, 2) }],
        details: { query: params.query, candidates: merged, activated, catalogSize: defaultToolCatalog.size, mcpCandidates: mcpResults.length }
      };
    }
  });

  pi.on("session_shutdown", async () => {
    await catalogService.dispose();
  });
}
