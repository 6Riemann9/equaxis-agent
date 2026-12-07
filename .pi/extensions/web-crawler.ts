import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface WebCrawlerExtensionOptions {
  loadCrawler?: () => Promise<typeof import("../../src/web-crawler.mjs")>;
}

const WEB_SEARCH_PARAMS = Type.Object({
  query: Type.String({ minLength: 1, description: "Search keywords or question" }),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5, description: "Maximum results to return" })),
  domains: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: "Optional allowlisted domains (e.g. ['developer.apple.com'])" })),
  freshness: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")], { description: "Optional recency filter" })),
  fetchTop: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, default: 0, description: "Automatically fetch Markdown excerpts for top N results" })),
  provider: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("tavily"), Type.Literal("brave"), Type.Literal("serper"), Type.Literal("exa"), Type.Literal("duckduckgo"), Type.Literal("bing"), Type.Literal("wikipedia")], { default: "auto" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000, default: 12000, description: "Per-engine timeout in milliseconds" }))
});

const WEB_CRAWL_PARAMS = Type.Object({
  url: Type.Optional(Type.String({ description: "Single HTTP or HTTPS URL to fetch" })),
  urls: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 5, description: "Batch HTTP/HTTPS URLs to fetch in parallel (up to 5)" })),
  format: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text")], { default: "markdown", description: "Output body format" })),
  maxPages: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 1, description: "Maximum pages to fetch" })),
  maxDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, default: 0, description: "Link-following depth" })),
  sameOrigin: Type.Optional(Type.Boolean({ default: true, description: "Only follow links on the start URL origin" })),
  includeLinks: Type.Optional(Type.Boolean({ default: false, description: "Include extracted links in the result" })),
  maxCharsPerPage: Type.Optional(Type.Integer({ minimum: 500, maximum: 30000, default: 10000, description: "Maximum extracted text characters per page" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000, default: 12000, description: "Per-page timeout in milliseconds" }))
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
    defaultActive: false,
    description: "Search public web content via zero-config multi-engine cascade (API keys if present -> DuckDuckGo -> Bing -> Wikipedia), with optional top-page Markdown extraction.",
    promptSnippet: "Search the web by keyword and optionally fetch top page excerpts",
    promptGuidelines: [
      "Use web_search when looking up unfamiliar libraries, design specs, current documentation, or exact URLs.",
      "Set fetchTop=1..3 when you want search snippets plus extracted page Markdown in one step, or follow up with web_crawl on specific URLs."
    ],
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
    defaultActive: false,
    description: "Fetch one or up to 5 public HTTP/HTTPS webpages in parallel, extract clean Markdown or text, and optionally follow same-origin links (supports HTTP proxy and TUN Fake-IP with strict SSRF protection).",
    promptSnippet: "Fetch webpages and return structured Markdown, title, and optional links",
    promptGuidelines: [
      "Use web_crawl to inspect, summarize, or extract structured Markdown from one or multiple public webpage URLs.",
      "Do not use web_crawl for localhost, private-network, credential-bearing, or non-HTTP URLs; use browser_action if a page requires JS rendering."
    ],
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
