import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface WebCrawlerExtensionOptions {
  loadCrawler?: () => Promise<typeof import("../../src/web-crawler.mjs")>;
}

const WEB_SEARCH_PARAMS = Type.Object({
  query: Type.String({ minLength: 1, description: "Search query" }),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5, description: "Max results" })),
  domains: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: "Domain allowlist" })),
  freshness: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")], { description: "Recency filter" })),
  fetchTop: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, default: 0, description: "Fetch Markdown for top N results" })),
  provider: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("tavily"), Type.Literal("brave"), Type.Literal("serper"), Type.Literal("exa"), Type.Literal("duckduckgo"), Type.Literal("bing"), Type.Literal("wikipedia")], { default: "auto" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000, default: 12000, description: "Timeout (ms)" }))
});

const WEB_CRAWL_PARAMS = Type.Object({
  url: Type.Optional(Type.String({ description: "Single HTTP(S) URL" })),
  urls: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 5, description: "Batch HTTP(S) URLs (up to 5)" })),
  format: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text")], { default: "markdown", description: "Output format" })),
  maxPages: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 1, description: "Max pages" })),
  maxDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, default: 0, description: "Link depth" })),
  sameOrigin: Type.Optional(Type.Boolean({ default: true, description: "Stay on start origin" })),
  includeLinks: Type.Optional(Type.Boolean({ default: false, description: "Include extracted links" })),
  maxCharsPerPage: Type.Optional(Type.Integer({ minimum: 500, maximum: 30000, default: 10000, description: "Max chars per page" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000, default: 12000, description: "Timeout (ms)" }))
});

export default function webCrawlerExtension(pi: ExtensionAPI, options: WebCrawlerExtensionOptions = {}): void {
  // 注册阶段仅声明惰性服务（状态保持 idle），首次执行 web_search / web_crawl / 斜杠命令时才动态加载模块
  const crawlerService = createLazyService({
    name: "web-crawler",
    owner: pi,
    load: options.loadCrawler ?? (() => import("../../src/web-crawler.mjs"))
  });

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    defaultActive: true,
    description: "Search public web content via zero-config multi-engine cascade (DuckDuckGo/Bing/Wikipedia + configured APIs). Use fetchTop=1..3 or web_crawl for page bodies.",
    parameters: WEB_SEARCH_PARAMS,
    async execute(_toolCallId, params, signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: `Searching web: ${params.query}` }], details: undefined });
      const init = await crawlerService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text", text: `Web search unavailable (${init.status}): ${init.reason}` }],
          details: { ok: false, degraded: true, service: crawlerService.name, status: init.status, reason: init.reason }
        };
      }
      const { searchWeb, formatSearchResult } = init.value;
      const result = await searchWeb(params, { signal });
      return {
        content: [{ type: "text", text: formatSearchResult(result) }],
        details: result
      };
    }
  });

  pi.registerTool({
    name: "web_crawl",
    label: "Web Crawl",
    defaultActive: true,
    description: "Fetch 1..5 public HTTP(S) pages as clean Markdown/text with SSRF checks (use browser_action for localhost/JS-rendered pages).",
    parameters: WEB_CRAWL_PARAMS,
    async execute(_toolCallId, params, signal, onUpdate) {
      const targetLabel = params.url ?? params.urls?.join(", ") ?? "";
      onUpdate?.({ content: [{ type: "text", text: `Fetching ${targetLabel}` }], details: undefined });
      const init = await crawlerService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text", text: `Web crawler unavailable (${init.status}): ${init.reason}` }],
          details: { ok: false, degraded: true, service: crawlerService.name, status: init.status, reason: init.reason }
        };
      }
      const { crawlWeb, formatCrawlResult } = init.value;
      const result = await crawlWeb(params, { signal });
      return {
        content: [{ type: "text", text: formatCrawlResult(result, { includeLinks: params.includeLinks, format: params.format }) }],
        details: result
      };
    }
  });

  pi.registerCommand("web-search", {
    description: "Search public web content: /web-search <query>",
    handler: async (args, ctx) => {
      const query = args.trim();
      if (!query) {
        ctx.ui.notify("Usage: /web-search <query>", "warning");
        return;
      }
      const init = await crawlerService.tryEnsure();
      if (!init.ok) {
        ctx.ui.notify(`Web search unavailable (${init.status}): ${init.reason}`, "warning");
        return;
      }
      try {
        const { searchWeb, formatSearchResult } = init.value;
        const result = await searchWeb({ query, maxResults: 5 });
        ctx.ui.notify(formatSearchResult(result).slice(0, 12000), "info");
      } catch (error) {
        ctx.ui.notify(`Web search failed: ${String(error)}`, "error");
      }
    }
  });

  pi.registerCommand("web-fetch", {
    description: "Fetch one public webpage: /web-fetch <url>",
    handler: async (args, ctx) => {
      const url = args.trim();
      if (!url) {
        ctx.ui.notify("Usage: /web-fetch <url>", "warning");
        return;
      }
      const init = await crawlerService.tryEnsure();
      if (!init.ok) {
        ctx.ui.notify(`Web crawler unavailable (${init.status}): ${init.reason}`, "warning");
        return;
      }
      try {
        const { crawlWeb, formatCrawlResult } = init.value;
        const result = await crawlWeb({
          url,
          maxPages: 1,
          maxDepth: 0,
          includeLinks: true,
          maxCharsPerPage: 5000,
          timeoutMs: 12000
        });
        ctx.ui.notify(formatCrawlResult(result, { includeLinks: true }).slice(0, 12000), "info");
      } catch (error) {
        ctx.ui.notify(`Web fetch failed: ${String(error)}`, "error");
      }
    }
  });

  pi.on("session_shutdown", async () => {
    await crawlerService.dispose();
  });
}
