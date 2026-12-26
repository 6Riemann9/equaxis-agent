import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveEquaxisAgentDir, resolveLegacyPiAgentDir } from "#protocol/equaxis-paths";
import { compactWhitespace, decodeHtmlEntities } from "./html.mjs";
import { createPinnedFetch } from "./pinned-fetch.mjs";

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const VALID_PROVIDERS = new Set(["auto", "tavily", "brave", "serper", "exa", "duckduckgo", "bing", "wikipedia"]);
const VALID_FRESHNESS = new Set(["day", "week", "month", "year"]);
const CHALLENGE_PATTERNS =
  /g-recaptcha|hcaptcha|cf-turnstile|unusual traffic|anomaly\.js|please verify you are human|captcha-form/i;

function readEnvOrDotEnv(name, options = {}) {
  const env = options.env ?? process.env;
  if (env?.[name]) return String(env[name]).trim();
  const equaxisEnvPath = path.join(resolveEquaxisAgentDir(undefined, env), ".env");
  const legacyEnvPath = path.join(resolveLegacyPiAgentDir(undefined, env), ".env");
  const envPath = options.envFilePath ?? (fs.existsSync(equaxisEnvPath) ? equaxisEnvPath : legacyEnvPath);
  let raw = "";
  try {
    raw = fs.readFileSync(envPath, "utf8");
  } catch {
    // catch-ok: .env 配置文件不存在或不可读时安全回退无 API Key 模式。
    return "";
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || m[1] !== name) continue;
    const val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      return val.slice(1, -1).trim();
    }
    return val.replace(/\s+#.*$/, "").trim();
  }
  return "";
}

function stripTagsAndEntities(raw) {
  let cur = String(raw ?? "");
  let prev;
  do {
    prev = cur;
    cur = cur.replace(/<[^>]+>/g, " ");
  } while (cur !== prev);
  return compactWhitespace(decodeHtmlEntities(cur));
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizeDomains(domains) {
  if (!Array.isArray(domains)) return [];
  const out = [];
  for (const item of domains) {
    const clean = String(item ?? "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/^\.+/, "");
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 8);
}

function isHostOrSubdomain(hostname, domain) {
  const host = String(hostname ?? "").toLowerCase().replace(/\.+$/, "");
  const cleanDomain = String(domain ?? "").toLowerCase().replace(/^\.+|\.+$/g, "");
  return Boolean(host && cleanDomain && (host === cleanDomain || host.endsWith(`.${cleanDomain}`)));
}

function matchesDomainFilter(urlStr, domains) {
  if (!domains.length) return true;
  try {
    const host = new URL(urlStr).hostname;
    return domains.some((d) => isHostOrSubdomain(host, d));
  } catch {
    return false;
  }
}

function buildEffectiveQuery(query, domains) {
  if (!domains.length) return query;
  const siteFilter = domains.map((d) => `site:${d}`).join(" OR ");
  return domains.length > 1 ? `${query} (${siteFilter})` : `${query} ${siteFilter}`;
}

export function unwrapRedirectResultUrl(rawHref) {
  const decoded = decodeHtmlEntities(String(rawHref ?? "")).trim();
  if (!decoded) return "";
  try {
    const parsed = decoded.startsWith("//")
      ? new URL(`https:${decoded}`)
      : decoded.startsWith("/")
        ? new URL(decoded, "https://duckduckgo.com")
        : new URL(decoded);

    if (isHostOrSubdomain(parsed.hostname, "duckduckgo.com")) {
      if (parsed.pathname.startsWith("/y.js")) return "";
      const uddg = parsed.searchParams.get("uddg");
      if (uddg) return uddg;
    }
    if (isHostOrSubdomain(parsed.hostname, "bing.com") && parsed.pathname.startsWith("/ck/a")) {
      const encoded = parsed.searchParams.get("u") ?? "";
      if (encoded.startsWith("a1")) {
        const b64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const target = Buffer.from(padded, "base64").toString("utf8");
        if (/^https?:\/\//i.test(target)) return target;
      }
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    // catch-ok: 忽略非法的搜索结果跳转 URL。
  }
  return "";
}

function dedupeAndFilterResults(items, maxResults, domains) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const url = unwrapRedirectResultUrl(item.url) || String(item.url ?? "").trim();
    if (!/^https?:\/\//i.test(url)) continue;
    if (!matchesDomainFilter(url, domains)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: compactWhitespace(item.title ?? "") || url,
      url,
      snippet: compactWhitespace(item.snippet ?? ""),
      ...(item.publishedAt ? { publishedAt: String(item.publishedAt) } : {})
    });
    if (out.length >= maxResults) break;
  }
  return out;
}

function isAntiBotFailure(status, html) {
  if (status === 202 || status === 403 || status === 429 || status === 503) return true;
  return CHALLENGE_PATTERNS.test(String(html ?? ""));
}

async function searchTavily(ctx) {
  const apiKey = ctx.apiKey;
  const body = {
    api_key: apiKey,
    query: ctx.effectiveQuery,
    max_results: ctx.maxResults,
    search_depth: "basic"
  };
  if (ctx.freshness) {
    const daysMap = { day: 1, week: 7, month: 30, year: 365 };
    body.days = daysMap[ctx.freshness];
  }
  if (ctx.domains.length) body.include_domains = ctx.domains;

  const res = await ctx.fetchImpl("https://api.tavily.com/search", {
    method: "POST",
    signal: ctx.signal,
    headers: { "content-type": "application/json", "user-agent": BROWSER_USER_AGENT },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = await res.json();
  const raw = Array.isArray(data?.results) ? data.results : [];
  return dedupeAndFilterResults(
    raw.map((r) => ({ title: r.title, url: r.url, snippet: r.content, publishedAt: r.published_date })),
    ctx.maxResults,
    ctx.domains
  );
}

async function searchBrave(ctx) {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", ctx.effectiveQuery);
  url.searchParams.set("count", String(ctx.maxResults));
  if (ctx.freshness) {
    const map = { day: "pd", week: "pw", month: "pm", year: "py" };
    url.searchParams.set("freshness", map[ctx.freshness]);
  }
  const res = await ctx.fetchImpl(url.href, {
    method: "GET",
    signal: ctx.signal,
    headers: { accept: "application/json", "x-subscription-token": ctx.apiKey, "user-agent": BROWSER_USER_AGENT }
  });
  if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
  const data = await res.json();
  const raw = Array.isArray(data?.web?.results) ? data.web.results : [];
  return dedupeAndFilterResults(
    raw.map((r) => ({ title: r.title, url: r.url, snippet: r.description, publishedAt: r.age })),
    ctx.maxResults,
    ctx.domains
  );
}

async function searchSerper(ctx) {
  const payload = { q: ctx.effectiveQuery, num: ctx.maxResults };
  if (ctx.freshness) {
    const tbsMap = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };
    payload.tbs = tbsMap[ctx.freshness];
  }
  const res = await ctx.fetchImpl("https://google.serper.dev/search", {
    method: "POST",
    signal: ctx.signal,
    headers: { "content-type": "application/json", "x-api-key": ctx.apiKey, "user-agent": BROWSER_USER_AGENT },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  const data = await res.json();
  const raw = Array.isArray(data?.organic) ? data.organic : [];
  return dedupeAndFilterResults(
    raw.map((r) => ({ title: r.title, url: r.link, snippet: r.snippet, publishedAt: r.date })),
    ctx.maxResults,
    ctx.domains
  );
}

async function searchExa(ctx) {
  const payload = { query: ctx.effectiveQuery, numResults: ctx.maxResults, type: "auto" };
  if (ctx.domains.length) payload.includeDomains = ctx.domains;
  const res = await ctx.fetchImpl("https://api.exa.ai/search", {
    method: "POST",
    signal: ctx.signal,
    headers: { "content-type": "application/json", "x-api-key": ctx.apiKey, "user-agent": BROWSER_USER_AGENT },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`Exa HTTP ${res.status}`);
  const data = await res.json();
  const raw = Array.isArray(data?.results) ? data.results : [];
  return dedupeAndFilterResults(
    raw.map((r) => ({ title: r.title, url: r.url, snippet: r.text ?? "", publishedAt: r.publishedDate })),
    ctx.maxResults,
    ctx.domains
  );
}

function extractTagAttr(tagOpen, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = re.exec(tagOpen);
  return m ? m[1] ?? m[2] ?? m[3] ?? "" : "";
}

function parseDuckDuckGoHtml(html) {
  const items = [];
  const blocks = String(html ?? "").split(/(?=<div\b[^>]*\bclass\s*=\s*["'][^"']*\bresults_links\b)/i);
  const linkRe = /(<a\b[^>]*\bclass\s*=\s*["'][^"']*\bresult__a\b[^>]*>)([\s\S]*?)<\/a>/i;
  const snippetRe = /<(?:\w+)\b[^>]*\bclass\s*=\s*["'][^"']*\bresult__snippet\b[^>]*>([\s\S]*?)<\/\w+>/i;
  for (const block of blocks) {
    const lm = linkRe.exec(block);
    if (!lm) continue;
    const href = extractTagAttr(lm[1], "href");
    if (!href) continue;
    const sm = snippetRe.exec(block);
    items.push({ url: href, title: stripTagsAndEntities(lm[2]), snippet: stripTagsAndEntities(sm?.[1] ?? "") });
  }
  return items;
}

function parseDuckDuckGoLite(html) {
  const items = [];
  const linkRe = /(<a\b[^>]*\bclass\s*=\s*["'][^"']*\bresult-link\b[^>]*>)([\s\S]*?)<\/a>/gi;
  const snippets = [...String(html ?? "").matchAll(/<td\b[^>]*\bclass\s*=\s*["'][^"']*\bresult-snippet\b[^>]*>([\s\S]*?)<\/td>/gi)];
  let m;
  let idx = 0;
  while ((m = linkRe.exec(html)) !== null) {
    const href = extractTagAttr(m[1], "href");
    if (href) {
      items.push({
        url: href,
        title: stripTagsAndEntities(m[2]),
        snippet: stripTagsAndEntities(snippets[idx]?.[1] ?? "")
      });
    }
    idx += 1;
  }
  return items;
}

async function searchDuckDuckGo(ctx) {
  const dfMap = { day: "d", week: "w", month: "m", year: "y" };
  const endpoints = [
    ["https://html.duckduckgo.com/html/", parseDuckDuckGoHtml],
    ["https://lite.duckduckgo.com/lite/", parseDuckDuckGoLite]
  ];
  let lastError = null;
  for (const [base, parser] of endpoints) {
    const u = new URL(base);
    u.searchParams.set("q", ctx.effectiveQuery);
    if (ctx.freshness && dfMap[ctx.freshness]) u.searchParams.set("df", dfMap[ctx.freshness]);
    const res = await ctx.fetchImpl(u.href, {
      method: "GET",
      signal: ctx.signal,
      headers: {
        "user-agent": BROWSER_USER_AGENT,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7"
      }
    });
    const html = await res.text();
    const parsed = dedupeAndFilterResults(parser(html), ctx.maxResults, ctx.domains);
    if (parsed.length > 0) return parsed;
    if (isAntiBotFailure(res.status, html)) {
      throw new Error(`DuckDuckGo rate-limited/challenge (HTTP ${res.status})`);
    }
    if (!res.ok) lastError = new Error(`DuckDuckGo HTTP ${res.status}`);
  }
  if (lastError) throw lastError;
  return [];
}

function unwrapCdata(raw) {
  return String(raw ?? "").replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, "$1");
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = re.exec(block);
  return m ? unwrapCdata(m[1]).trim() : "";
}

function parseBingRss(xml) {
  const items = [];
  for (const m of String(xml ?? "").matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const url = decodeHtmlEntities(extractXmlTag(block, "link")).trim();
    if (!url) continue;
    const title = stripTagsAndEntities(decodeHtmlEntities(extractXmlTag(block, "title")));
    const snippet = stripTagsAndEntities(decodeHtmlEntities(extractXmlTag(block, "description")));
    const publishedAt = compactWhitespace(decodeHtmlEntities(extractXmlTag(block, "pubDate")));
    items.push({ url, title, snippet, ...(publishedAt ? { publishedAt } : {}) });
  }
  return items;
}

function parseBingHtml(html) {
  const items = [];
  const blocks = String(html ?? "").split(/(?=<li\b[^>]*\bclass\s*=\s*["'][^"']*\bb_algo\b)/i);
  const titleRe = /<h2\b[^>]*>[\s\S]*?(<a\b[^>]*>)([\s\S]*?)<\/a>/i;
  const snippetRe = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bb_caption\b[^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>|<p\b[^>]*\bclass\s*=\s*["'][^"']*\bb_lineclamp\d*\b[^>]*>([\s\S]*?)<\/p>/i;
  for (const block of blocks) {
    const tm = titleRe.exec(block);
    if (!tm) continue;
    const href = extractTagAttr(tm[1], "href");
    if (!href) continue;
    const sm = snippetRe.exec(block);
    items.push({
      url: href,
      title: stripTagsAndEntities(tm[2]),
      snippet: stripTagsAndEntities(sm?.[1] ?? sm?.[2] ?? "")
    });
  }
  return items;
}

async function searchBing(ctx) {
  const urls = [];
  if (!ctx.freshness) {
    for (const host of ["www.bing.com", "cn.bing.com"]) {
      const rss = new URL(`https://${host}/search`);
      rss.searchParams.set("format", "rss");
      rss.searchParams.set("q", ctx.effectiveQuery);
      urls.push(rss.href);
    }
  }
  const htmlUrl = new URL("https://www.bing.com/search");
  htmlUrl.searchParams.set("q", ctx.effectiveQuery);
  htmlUrl.searchParams.set("setlang", /[\u4e00-\u9fff]/.test(ctx.query) ? "zh-Hans" : "en");
  if (ctx.freshness) {
    const fMap = { day: 'ex1:"ez1"', week: 'ex1:"ez2"', month: 'ex1:"ez3"', year: 'ex1:"ez5_365"' };
    if (fMap[ctx.freshness]) htmlUrl.searchParams.set("filters", fMap[ctx.freshness]);
  }
  urls.push(htmlUrl.href);

  let lastError = null;
  for (const href of urls) {
    const res = await ctx.fetchImpl(href, {
      method: "GET",
      signal: ctx.signal,
      headers: {
        "user-agent": BROWSER_USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/rss+xml,*/*;q=0.8",
        "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7"
      }
    });
    const body = await res.text();
    const rawItems = /<rss\b|<item\b/i.test(body) ? parseBingRss(body) : parseBingHtml(body);
    const parsed = dedupeAndFilterResults(rawItems, ctx.maxResults, ctx.domains);
    if (parsed.length > 0) return parsed;
    if (isAntiBotFailure(res.status, body)) {
      lastError = new Error(`Bing rate-limited/challenge (HTTP ${res.status})`);
      continue;
    }
    if (!res.ok) lastError = new Error(`Bing HTTP ${res.status}`);
  }
  if (lastError) throw lastError;
  return [];
}

async function searchWikipedia(ctx) {
  const isCjk = /[\u4e00-\u9fff]/.test(ctx.query);
  const lang = isCjk ? "zh" : "en";
  const runWikiQuery = async (srsearch) => {
    const u = new URL(`https://${lang}.wikipedia.org/w/api.php`);
    u.searchParams.set("action", "query");
    u.searchParams.set("list", "search");
    u.searchParams.set("srsearch", srsearch);
    u.searchParams.set("format", "json");
    u.searchParams.set("srlimit", String(ctx.maxResults));
    const res = await ctx.fetchImpl(u.href, {
      method: "GET",
      signal: ctx.signal,
      headers: { accept: "application/json", "user-agent": BROWSER_USER_AGENT }
    });
    if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
    const data = await res.json();
    const raw = Array.isArray(data?.query?.search) ? data.query.search : [];
    return dedupeAndFilterResults(
      raw.map((entry) => ({
        title: entry.title,
        url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(entry.title).replace(/ /g, "_"))}`,
        snippet: stripTagsAndEntities(entry.snippet ?? "")
      })),
      ctx.maxResults,
      ctx.domains
    );
  };

  const exactHits = await runWikiQuery(ctx.query);
  if (exactHits.length > 0) return exactHits;

  const terms = ctx.query.trim().split(/\s+/).filter(Boolean);
  if (terms.length >= 2) {
    return await runWikiQuery(terms.slice(0, 5).join(" OR "));
  }
  return [];
}

const PROVIDER_RUNNERS = {
  tavily: searchTavily,
  brave: searchBrave,
  serper: searchSerper,
  exa: searchExa,
  duckduckgo: searchDuckDuckGo,
  bing: searchBing,
  wikipedia: searchWikipedia
};

function selectProviderQueue(requestedProvider, options) {
  if (requestedProvider !== "auto") {
    const keyMap = {
      tavily: "TAVILY_API_KEY",
      brave: "BRAVE_API_KEY",
      serper: "SERPER_API_KEY",
      exa: "EXA_API_KEY"
    };
    const keyName = keyMap[requestedProvider];
    const apiKey = keyName ? readEnvOrDotEnv(keyName, options) : "";
    if (keyName && !apiKey) {
      throw new Error(`Provider "${requestedProvider}" requires ${keyName}`);
    }
    return [{ name: requestedProvider, apiKey }];
  }

  const queue = [];
  for (const [name, keyName] of [
    ["tavily", "TAVILY_API_KEY"],
    ["brave", "BRAVE_API_KEY"],
    ["serper", "SERPER_API_KEY"],
    ["exa", "EXA_API_KEY"]
  ]) {
    const apiKey = readEnvOrDotEnv(keyName, options);
    if (apiKey) queue.push({ name, apiKey });
  }
  queue.push({ name: "duckduckgo", apiKey: "" }, { name: "bing", apiKey: "" }, { name: "wikipedia", apiKey: "" });
  return queue;
}

/**
 * 零配置多引擎联网关键词检索：优先使用已配密钥 API，否则自动级联 DuckDuckGo / Bing / Wikipedia，并支持 fetchTop 并行正文抓取。
 */
export async function searchWeb(input = {}, dependencies = {}) {
  const query = compactWhitespace(input.query ?? "");
  if (!query) throw new Error("query is required");

  const maxResults = clampInt(input.maxResults, 1, 10, 5);
  const fetchTop = clampInt(input.fetchTop, 0, 3, 0);
  const timeoutMs = clampInt(input.timeoutMs, 1000, 30000, 12000);
  const domains = normalizeDomains(input.domains);
  const freshness = VALID_FRESHNESS.has(input.freshness) ? input.freshness : undefined;
  const provider = VALID_PROVIDERS.has(input.provider) ? input.provider : "auto";

  const usePinnedFetch = typeof dependencies.fetchImpl !== "function";
  const fetchImpl = usePinnedFetch
    ? createPinnedFetch({
        resolveHost: dependencies.resolveHost,
        httpRequest: dependencies.httpRequest,
        httpsRequest: dependencies.httpsRequest,
        allowTunFakeIp: dependencies.allowTunFakeIp,
        proxyUrl: dependencies.proxyUrl,
        env: dependencies.env
      })
    : dependencies.fetchImpl;

  const startedAt = performance.now();
  const providerQueue = selectProviderQueue(provider, dependencies);
  const effectiveQuery = buildEffectiveQuery(query, domains);
  const providerErrors = [];
  let chosenProvider = null;
  let results = [];

  for (const candidate of providerQueue) {
    const runner = PROVIDER_RUNNERS[candidate.name];
    const perAttemptController = new AbortController();
    const timer = setTimeout(() => perAttemptController.abort(new Error(`${candidate.name} search timed out`)), timeoutMs);
    const onParentAbort = () => perAttemptController.abort(dependencies.signal?.reason ?? new Error("Aborted"));
    if (dependencies.signal) {
      if (dependencies.signal.aborted) {
        clearTimeout(timer);
        throw dependencies.signal.reason ?? new Error("Aborted");
      }
      dependencies.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    try {
      const hits = await runner({
        query,
        effectiveQuery,
        maxResults,
        domains,
        freshness,
        apiKey: candidate.apiKey,
        fetchImpl,
        signal: perAttemptController.signal
      });
      if (hits.length > 0) {
        chosenProvider = candidate.name;
        results = hits;
        break;
      }
      providerErrors.push({ provider: candidate.name, error: "no results" });
    } catch (err) {
      providerErrors.push({ provider: candidate.name, error: err instanceof Error ? err.message : String(err) });
    } finally {
      clearTimeout(timer);
      dependencies.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  if (fetchTop > 0 && results.length > 0 && typeof dependencies.crawlImpl === "function") {
    const topUrls = results.slice(0, fetchTop).map((item) => item.url);
    try {
      const crawled = await dependencies.crawlImpl(
        {
          urls: topUrls,
          maxPages: topUrls.length,
          maxCharsPerPage: 3500,
          timeoutMs: Math.min(timeoutMs, 10000),
          format: "markdown"
        },
        dependencies
      );
      const byUrl = new Map();
      for (const page of crawled?.pages ?? []) {
        if (page?.requestedUrl) byUrl.set(page.requestedUrl, page);
        if (page?.url) byUrl.set(page.url, page);
      }
      results = results.map((item, idx) => {
        if (idx >= fetchTop) return item;
        const page = byUrl.get(item.url);
        if (!page) return item;
        const content = page.ok ? page.markdown || page.text || "" : "";
        return {
          ...item,
          ...(page.title ? { pageTitle: page.title } : {}),
          ...(content ? { excerpt: content } : {}),
          ...(page.error ? { fetchError: page.error } : {})
        };
      });
    } catch (err) {
      providerErrors.push({ provider: "fetchTop", error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    query,
    provider: chosenProvider ?? providerQueue[providerQueue.length - 1]?.name ?? "none",
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    resultCount: results.length,
    results,
    providerErrors
  };
}

export function formatSearchResult(result) {
  const lines = [
    `Query: ${result.query}`,
    `Provider: ${result.provider}`,
    `Results: ${result.resultCount}`,
    `Elapsed: ${result.elapsedMs}ms`
  ];
  if (result.providerErrors?.length) {
    lines.push(
      `Fallbacks: ${result.providerErrors.map((e) => `${e.provider} (${e.error})`).join("; ")}`
    );
  }
  if (!result.results?.length) {
    lines.push("", "No search results found.");
    return lines.join("\n");
  }
  for (const [idx, item] of result.results.entries()) {
    lines.push("", `## [${idx + 1}] ${item.title}`);
    lines.push(`URL: ${item.url}`);
    if (item.publishedAt) lines.push(`Published: ${item.publishedAt}`);
    if (item.snippet) lines.push(`Snippet: ${item.snippet}`);
    if (item.excerpt) {
      lines.push("Excerpt:", item.excerpt);
    } else if (item.fetchError) {
      lines.push(`Fetch warning: ${item.fetchError}`);
    }
  }
  return lines.join("\n");
}
