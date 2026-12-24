import { performance } from "node:perf_hooks";
import { extractPdfTextFromBuffer } from "./document-parser.mjs";
import { compactWhitespace, detectSpaShellHint, extractHtmlContent } from "./web-crawler/html.mjs";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  INITIAL_PINNED_MAP,
  createPinnedFetch,
  createPinnedLookup,
  getHeader,
  mergeSignals,
  readResponseText
} from "./web-crawler/pinned-fetch.mjs";
import { assertSafeProxyTargetUrl, resolveProxyUrlForTarget } from "./web-crawler/proxy.mjs";
import { formatSearchResult, searchWeb as rawSearchWeb } from "./web-crawler/search.mjs";
import {
  assertUrlAllowed,
  isBlockedIpAddress,
  isTunFakeIpAddress,
  normalizeVisitUrl,
  resolveAndPinUrl
} from "./web-crawler/ssrf.mjs";

export {
  DEFAULT_MAX_RESPONSE_BYTES,
  assertSafeProxyTargetUrl,
  assertUrlAllowed,
  createPinnedFetch,
  createPinnedLookup,
  extractHtmlContent,
  formatSearchResult,
  isBlockedIpAddress,
  isTunFakeIpAddress,
  resolveAndPinUrl,
  resolveProxyUrlForTarget
};

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export const DEFAULT_WEB_CRAWL_OPTIONS = Object.freeze({
  maxPages: 1,
  maxDepth: 0,
  sameOrigin: true,
  includeLinks: false,
  format: "markdown",
  maxCharsPerPage: 10000,
  timeoutMs: 12000
});

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function collectInputUrls(input) {
  const rawList = [];
  if (input.url) rawList.push(String(input.url));
  if (Array.isArray(input.urls)) {
    for (const item of input.urls) {
      if (item && String(item).trim()) rawList.push(String(item).trim());
    }
  }
  const unique = [...new Set(rawList)];
  if (unique.length === 0) throw new Error("url or urls is required");
  return unique.slice(0, 5).map((u) => new URL(u));
}

export function normalizeCrawlOptions(input = {}) {
  const seedUrls = collectInputUrls(input);
  const url = seedUrls[0];
  const defaultMaxPages = Math.max(DEFAULT_WEB_CRAWL_OPTIONS.maxPages, seedUrls.length);
  return {
    url,
    urls: seedUrls,
    maxPages: clampInteger(input.maxPages, 1, 20, defaultMaxPages),
    maxDepth: clampInteger(input.maxDepth, 0, 3, DEFAULT_WEB_CRAWL_OPTIONS.maxDepth),
    sameOrigin: input.sameOrigin ?? DEFAULT_WEB_CRAWL_OPTIONS.sameOrigin,
    includeLinks: input.includeLinks ?? DEFAULT_WEB_CRAWL_OPTIONS.includeLinks,
    format: input.format === "text" ? "text" : "markdown",
    maxCharsPerPage: clampInteger(input.maxCharsPerPage, 500, 30000, DEFAULT_WEB_CRAWL_OPTIONS.maxCharsPerPage),
    timeoutMs: clampInteger(input.timeoutMs, 1000, 30000, DEFAULT_WEB_CRAWL_OPTIONS.timeoutMs)
  };
}

async function fetchPage(url, options, dependencies) {
  const { signal, cleanup } = mergeSignals(dependencies.signal, options.timeoutMs);
  try {
    let currentUrl = normalizeVisitUrl(url);
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const hopPinned = redirectCount === 0 ? dependencies.initialPinned : null;
      if (!dependencies.usePinnedFetch) {
        await assertUrlAllowed(currentUrl, {
          resolveHost: dependencies.resolveHost,
          allowTunFakeIp: dependencies.allowTunFakeIp
        });
      }

      const fetchInit = {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          accept: "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
          "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
          "user-agent": DEFAULT_USER_AGENT
        }
      };
      if (hopPinned) {
        INITIAL_PINNED_MAP.set(fetchInit, hopPinned);
      }

      const response = await dependencies.fetchImpl(currentUrl.href, fetchInit);

      if (response.url) {
        const responseUrl = normalizeVisitUrl(response.url);
        if (responseUrl.href !== currentUrl.href) {
          if (dependencies.proxied) {
            assertSafeProxyTargetUrl(responseUrl);
          } else {
            await assertUrlAllowed(responseUrl, {
              resolveHost: dependencies.resolveHost,
              allowTunFakeIp: dependencies.allowTunFakeIp
            });
          }
          currentUrl = responseUrl;
        }
      }

      const location = getHeader(response.headers, "location");
      if ([301, 302, 303, 307, 308].includes(Number(response.status)) && location) {
        await response.body?.cancel?.();
        if (redirectCount >= 5) {
          throw new Error("Too many redirects while fetching page");
        }
        currentUrl = normalizeVisitUrl(new URL(location, currentUrl));
        continue;
      }

      const contentType = getHeader(response.headers, "content-type");
      if (/\bapplication\/pdf\b/i.test(contentType) && typeof response.arrayBuffer === "function") {
        const rawBuf = Buffer.from(await response.arrayBuffer());
        const clipped = rawBuf.length > DEFAULT_MAX_RESPONSE_BYTES;
        const pdfResult = extractPdfTextFromBuffer(rawBuf.subarray(0, DEFAULT_MAX_RESPONSE_BYTES));
        const pdfText = pdfResult.text || pdfResult.note || "PDF response detected (no extractable embedded text).";
        return {
          finalUrl: currentUrl,
          status: response.status,
          ok: response.ok,
          contentType,
          source: pdfText,
          responseTruncated: clipped,
          pdfMeta: {
            estimatedPages: pdfResult.estimatedPages,
            extractionQuality: pdfResult.extractionQuality
          }
        };
      }
      const { text, truncated } = await readResponseText(response, DEFAULT_MAX_RESPONSE_BYTES);
      return {
        finalUrl: currentUrl,
        status: response.status,
        ok: response.ok,
        contentType,
        source: text,
        responseTruncated: truncated
      };
    }
    throw new Error("Too many redirects while fetching page");
  } finally {
    cleanup();
  }
}

function formatExtractedPayload(fetched, finalHref) {
  const ct = String(fetched.contentType ?? "");
  const src = String(fetched.source ?? "");
  const isHtml = /\btext\/html\b|\bapplication\/xhtml\+xml\b/i.test(ct) || /<(?:!doctype|html|head|body)\b/i.test(src);
  if (isHtml) {
    const extracted = extractHtmlContent(src, finalHref);
    const spaHint = detectSpaShellHint(src, extracted.text);
    return {
      title: extracted.title,
      description: extracted.description,
      text: extracted.text,
      markdown: extracted.markdown || extracted.text,
      links: extracted.links,
      spaHint
    };
  }
  if (/\bapplication\/(?:[\w.+-]+\+)?json\b/i.test(ct)) {
    let pretty = src.trim();
    try {
      pretty = JSON.stringify(JSON.parse(src), null, 2);
    } catch {
      // catch-ok: 非法 JSON 响应原样回退文本输出
    }
    return { title: "", description: "", text: compactWhitespace(src), markdown: pretty, links: [], spaHint: "" };
  }
  const normalizedLines = src.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    title: "",
    description: "",
    text: compactWhitespace(src),
    markdown: normalizedLines,
    links: [],
    spaHint: ""
  };
}

export async function crawlWeb(input, dependencies = {}) {
  const options = normalizeCrawlOptions(input);
  const usePinnedFetch = typeof dependencies.fetchImpl !== "function";
  const env = dependencies.env ?? process.env;
  const fetchImpl = usePinnedFetch
    ? createPinnedFetch({
        resolveHost: dependencies.resolveHost,
        httpRequest: dependencies.httpRequest,
        httpsRequest: dependencies.httpsRequest,
        allowTunFakeIp: dependencies.allowTunFakeIp,
        proxyUrl: dependencies.proxyUrl,
        env
      })
    : dependencies.fetchImpl;
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available in this Node.js runtime");

  const startedAt = performance.now();
  const queue = options.urls.map((seed) => ({
    url: normalizeVisitUrl(seed),
    depth: 0,
    seedOrigin: seed.origin
  }));
  const visited = new Set();
  const pages = [];
  const skipped = [];

  async function processQueueItem(item) {
    const url = normalizeVisitUrl(item.url);
    const proxyActive = usePinnedFetch && Boolean(resolveProxyUrlForTarget(url, env, dependencies.proxyUrl));
    let initialPinned = null;
    try {
      if (proxyActive) {
        assertSafeProxyTargetUrl(url);
      } else if (usePinnedFetch) {
        initialPinned = await resolveAndPinUrl(url, {
          resolveHost: dependencies.resolveHost,
          allowTunFakeIp: dependencies.allowTunFakeIp
        });
      } else {
        await assertUrlAllowed(url, {
          resolveHost: dependencies.resolveHost,
          allowTunFakeIp: dependencies.allowTunFakeIp
        });
      }
    } catch (error) {
      skipped.push({ url: url.href, reason: String(error) });
      return { page: null, discovered: [], seedOrigin: item.seedOrigin, depth: item.depth };
    }

    let fetched;
    try {
      fetched = await fetchPage(url, options, {
        fetchImpl,
        signal: dependencies.signal,
        resolveHost: dependencies.resolveHost,
        allowTunFakeIp: dependencies.allowTunFakeIp,
        initialPinned,
        usePinnedFetch,
        proxied: proxyActive
      });
    } catch (error) {
      return {
        page: {
          url: url.href,
          depth: item.depth,
          ok: false,
          error: String(error),
          text: "",
          markdown: "",
          links: []
        },
        discovered: [],
        seedOrigin: item.seedOrigin,
        depth: item.depth
      };
    }

    const extracted = formatExtractedPayload(fetched, fetched.finalUrl.href);
    const truncatedText = extracted.text.slice(0, options.maxCharsPerPage);
    const truncatedMarkdown = extracted.markdown.slice(0, options.maxCharsPerPage);
    const bodyTruncated =
      (options.format === "text" ? extracted.text.length > truncatedText.length : extracted.markdown.length > truncatedMarkdown.length) ||
      fetched.responseTruncated;

    return {
      page: {
        url: fetched.finalUrl.href,
        requestedUrl: url.href,
        depth: item.depth,
        status: fetched.status,
        ok: fetched.ok,
        contentType: fetched.contentType,
        title: extracted.title,
        ...(extracted.description ? { description: extracted.description } : {}),
        text: truncatedText,
        markdown: truncatedMarkdown,
        textTruncated: bodyTruncated,
        links: options.includeLinks ? extracted.links : [],
        discoveredLinkCount: extracted.links.length,
        ...(extracted.spaHint ? { spaHint: extracted.spaHint } : {})
      },
      discovered: extracted.links,
      seedOrigin: item.seedOrigin,
      depth: item.depth
    };
  }

  const CONCURRENCY = 3;
  while (queue.length && pages.length < options.maxPages) {
    const batch = [];
    while (queue.length && pages.length + batch.length < options.maxPages && batch.length < CONCURRENCY) {
      const item = queue.shift();
      const visitKey = normalizeVisitUrl(item.url).href;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);
      batch.push(item);
    }
    if (batch.length === 0) break;

    const outcomes = await Promise.all(batch.map((item) => processQueueItem(item)));
    for (const outcome of outcomes) {
      if (!outcome.page) continue;
      pages.push(outcome.page);
      if (outcome.depth >= options.maxDepth || pages.length >= options.maxPages) continue;
      for (const link of outcome.discovered) {
        if (queue.length + pages.length >= options.maxPages * 5) break;
        const next = normalizeVisitUrl(link);
        if (options.sameOrigin && next.origin !== outcome.seedOrigin) {
          skipped.push({ url: next.href, reason: "outside same origin" });
          continue;
        }
        if (!visited.has(next.href)) queue.push({ url: next, depth: outcome.depth + 1, seedOrigin: outcome.seedOrigin });
      }
    }
  }

  return {
    startUrl: options.url.href,
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    pageCount: pages.length,
    skippedCount: skipped.length,
    pages,
    skipped: skipped.slice(0, 50)
  };
}

export async function searchWeb(input = {}, dependencies = {}) {
  return rawSearchWeb(input, { crawlImpl: crawlWeb, ...dependencies });
}

export function formatCrawlResult(result, options = {}) {
  const includeLinks = options.includeLinks ?? false;
  const useText = options.format === "text";
  const lines = [
    `Start URL: ${result.startUrl}`,
    `Fetched pages: ${result.pageCount}`,
    `Skipped URLs: ${result.skippedCount}`,
    `Elapsed: ${result.elapsedMs}ms`
  ];

  for (const [index, page] of result.pages.entries()) {
    lines.push("", `# Page ${index + 1}`);
    lines.push(`URL: ${page.url}`);
    if (page.requestedUrl && page.requestedUrl !== page.url) lines.push(`Requested URL: ${page.requestedUrl}`);
    if (page.status) lines.push(`Status: ${page.status}`);
    if (page.contentType) lines.push(`Content-Type: ${page.contentType}`);
    if (page.title) lines.push(`Title: ${page.title}`);
    if (page.description) lines.push(`Description: ${page.description}`);
    if (page.error) {
      lines.push(`Error: ${page.error}`);
      continue;
    }
    if (page.spaHint) lines.push(`Hint: ${page.spaHint}`);
    if (page.textTruncated) lines.push("Text: truncated");
    const content = useText ? page.text : page.markdown || page.text;
    lines.push(useText ? "Text:" : "Content:", content || "(no extractable text)");
    if (includeLinks && page.links?.length) {
      lines.push("Links:", ...page.links.slice(0, 50).map((link) => `- ${link}`));
    } else if (page.discoveredLinkCount) {
      lines.push(`Discovered links: ${page.discoveredLinkCount}`);
    }
  }

  if (result.skipped.length) {
    lines.push("", "Skipped:", ...result.skipped.slice(0, 20).map((item) => `- ${item.url}: ${item.reason}`));
  }

  return lines.join("\n");
}
