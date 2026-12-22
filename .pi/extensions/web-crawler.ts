import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface WebCrawlerExtensionOptions {
  loadCrawler?: () => Promise<typeof import("../../src/web-crawler.mjs")>;
}

const WEB_SEARCH_PARAMS = Type.Object({
  query: Type.String({ minLength: 1 }),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
  domains: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
  freshness: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")])),
  fetchTop: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, default: 0 })),
  provider: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("tavily"), Type.Literal("brave"), Type.Literal("serper"), Type.Literal("exa"), Type.Literal("duckduckgo"), Type.Literal("bing"), Type.Literal("wikipedia")], { default: "auto" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000, default: 12000 }))
});

const WEB_CRAWL_PARAMS = Type.Object({
  url: Type.Optional(Type.String()),
  urls: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 5 })),
  format: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text")], { default: "markdown" })),
  maxPages: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 1 })),
  maxDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, default: 0 })),
  sameOrigin: Type.Optional(Type.Boolean({ default: true })),
  includeLinks: Type.Optional(Type.Boolean({ default: false })),
  maxCharsPerPage: Type.Optional(Type.Integer({ minimum: 500, maximum: 30000, default: 10000 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000, default: 12000 }))
});

export default function webCrawlerExtension(pi: ExtensionAPI, options: WebCrawlerExtensionOptions = {}): void {
  // 注册阶段仅声明惰性服务（状态保持 idle），首次执行 web_search / web_crawl / 斜杠命令时才动态加载模块
  const crawlerService = createLazyService({
    name: "web-crawler",
    owner: pi,
    load: options.loadCrawler ?? (() => import("../../src/web-crawler.mjs"))
  });

  async function resolveAllowTunFakeIp(ctx?: { cwd?: string }): Promise<"dns" | "off" | "all" | boolean | undefined> {
    const rawEnv = process.env.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP;
    if (typeof rawEnv === "string" && rawEnv.trim() !== "") {
      const normalized = rawEnv.trim().toLowerCase();
      if (normalized === "true" || normalized === "1" || normalized === "all") return "all";
      if (normalized === "false" || normalized === "0" || normalized === "off") return "off";
      if (normalized === "dns") return "dns";
    }
    const targetCwd = ctx?.cwd ?? process.cwd();
    try {
      const { loadEquaxisConfig } = await import("../../src/equaxis-config.mjs");
      const cfg = loadEquaxisConfig(targetCwd);
      return cfg?.sandbox?.network?.allowTunFakeIp;
    } catch {
      // catch-ok: 读取工作区配置失败时回退默认 SSRF 策略（不放行 Fake-IP）
      return undefined;
    }
  }

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    defaultActive: true,
    description: "Search public web content via zero-config multi-engine cascade (DuckDuckGo/Bing/Wikipedia + configured APIs). Use fetchTop=1..3 or web_crawl for page bodies.",
    parameters: WEB_SEARCH_PARAMS,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.({ content: [{ type: "text", text: `Searching web: ${params.query}` }], details: undefined });
      const init = await crawlerService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text", text: `Web search unavailable (${init.status}): ${init.reason}` }],
          details: { ok: false, degraded: true, service: crawlerService.name, status: init.status, reason: init.reason }
        };
      }
      const { searchWeb, formatSearchResult } = init.value;
      const allowTunFakeIp = await resolveAllowTunFakeIp(ctx as { cwd?: string } | undefined);
      const result = await searchWeb(params, { signal, ...(allowTunFakeIp !== undefined ? { allowTunFakeIp } : {}) });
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
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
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
      const allowTunFakeIp = await resolveAllowTunFakeIp(ctx as { cwd?: string } | undefined);
      const result = await crawlWeb(params, { signal, ...(allowTunFakeIp !== undefined ? { allowTunFakeIp } : {}) });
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
        const allowTunFakeIp = await resolveAllowTunFakeIp(ctx);
        const result = await searchWeb({ query, maxResults: 5 }, allowTunFakeIp !== undefined ? { allowTunFakeIp } : {});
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
        const allowTunFakeIp = await resolveAllowTunFakeIp(ctx);
        const result = await crawlWeb(
          {
            url,
            maxPages: 1,
            maxDepth: 0,
            includeLinks: true,
            maxCharsPerPage: 5000,
            timeoutMs: 12000
          },
          allowTunFakeIp !== undefined ? { allowTunFakeIp } : {}
        );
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
