import { performance } from "node:perf_hooks";
import { compactWhitespace, extractHtmlContent } from "./web-crawler/html.mjs";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  INITIAL_PINNED_MAP,
  createPinnedFetch,
  createPinnedLookup,
  getHeader,
  mergeSignals,
  readResponseText
} from "./web-crawler/pinned-fetch.mjs";
import {
  assertUrlAllowed,
  isBlockedIpAddress,
  normalizeVisitUrl,
  resolveAndPinUrl
} from "./web-crawler/ssrf.mjs";

export {
  DEFAULT_MAX_RESPONSE_BYTES,
  assertUrlAllowed,
  createPinnedFetch,
  createPinnedLookup,
  extractHtmlContent,
  isBlockedIpAddress,
  resolveAndPinUrl
};

const DEFAULT_USER_AGENT = "Equaxis-WebCrawler/0.1 (+https://pi.dev/)";

export const DEFAULT_WEB_CRAWL_OPTIONS = Object.freeze({
  maxPages: 1,
  maxDepth: 0,
  sameOrigin: true,
  includeLinks: false,
  maxCharsPerPage: 6000,
  timeoutMs: 10000
});

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

export function normalizeCrawlOptions(input = {}) {
  if (!input.url) throw new Error("url is required");
  const url = new URL(String(input.url));
  return {
    url,
    maxPages: clampInteger(input.maxPages, 1, 20, DEFAULT_WEB_CRAWL_OPTIONS.maxPages),
    maxDepth: clampInteger(input.maxDepth, 0, 3, DEFAULT_WEB_CRAWL_OPTIONS.maxDepth),
    sameOrigin: input.sameOrigin ?? DEFAULT_WEB_CRAWL_OPTIONS.sameOrigin,
    includeLinks: input.includeLinks ?? DEFAULT_WEB_CRAWL_OPTIONS.includeLinks,
    maxCharsPerPage: clampInteger(input.maxCharsPerPage, 500, 20000, DEFAULT_WEB_CRAWL_OPTIONS.maxCharsPerPage),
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
          resolveHost: dependencies.resolveHost
        });
      }

      const fetchInit = {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          "accept": "text/html, text/plain;q=0.9, */*;q=0.5",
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
          await assertUrlAllowed(responseUrl, { resolveHost: dependencies.resolveHost });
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

export async function crawlWeb(input, dependencies = {}) {
  const options = normalizeCrawlOptions(input);
  const usePinnedFetch = typeof dependencies.fetchImpl !== "function";
  const fetchImpl = usePinnedFetch
    ? createPinnedFetch({
        resolveHost: dependencies.resolveHost,
        httpRequest: dependencies.httpRequest,
        httpsRequest: dependencies.httpsRequest
      })
    : dependencies.fetchImpl;
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available in this Node.js runtime");

  const startedAt = performance.now();
  const queue = [{ url: normalizeVisitUrl(options.url), depth: 0 }];
  const visited = new Set();
  const pages = [];
  const skipped = [];

  while (queue.length && pages.length < options.maxPages) {
    const item = queue.shift();
    const url = normalizeVisitUrl(item.url);
    const visitKey = url.href;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    let initialPinned = null;
    try {
      if (usePinnedFetch) {
        initialPinned = await resolveAndPinUrl(url, {
          resolveHost: dependencies.resolveHost
        });
      } else {
        await assertUrlAllowed(url, {
          resolveHost: dependencies.resolveHost
        });
      }
    } catch (error) {
      skipped.push({ url: url.href, reason: String(error) });
      continue;
    }

    let fetched;
    try {
      fetched = await fetchPage(url, options, {
        fetchImpl,
        signal: dependencies.signal,
        resolveHost: dependencies.resolveHost,
        initialPinned,
        usePinnedFetch
      });
    } catch (error) {
      pages.push({
        url: url.href,
        depth: item.depth,
        ok: false,
        error: String(error),
        text: "",
        links: []
      });
      continue;
    }

    const isHtml = /\btext\/html\b/i.test(fetched.contentType) || /<html[\s>]/i.test(fetched.source);
    const extracted = isHtml
      ? extractHtmlContent(fetched.source, fetched.finalUrl.href)
      : { title: "", text: compactWhitespace(fetched.source), links: [] };
    const text = extracted.text.slice(0, options.maxCharsPerPage);
    const page = {
      url: fetched.finalUrl.href,
      requestedUrl: url.href,
      depth: item.depth,
      status: fetched.status,
      ok: fetched.ok,
      contentType: fetched.contentType,
      title: extracted.title,
      text,
      textTruncated: extracted.text.length > text.length || fetched.responseTruncated,
      links: options.includeLinks ? extracted.links : [],
      discoveredLinkCount: extracted.links.length
    };
    pages.push(page);

    if (item.depth >= options.maxDepth || pages.length >= options.maxPages) continue;
    for (const link of extracted.links) {
      if (queue.length + pages.length >= options.maxPages * 5) break;
      const next = normalizeVisitUrl(link);
      if (options.sameOrigin && next.origin !== options.url.origin) {
        skipped.push({ url: next.href, reason: "outside same origin" });
        continue;
      }
      if (!visited.has(next.href)) queue.push({ url: next, depth: item.depth + 1 });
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

export function formatCrawlResult(result, options = {}) {
  const includeLinks = options.includeLinks ?? false;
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
    if (page.error) {
      lines.push(`Error: ${page.error}`);
      continue;
    }
    if (page.textTruncated) lines.push("Text: truncated");
    lines.push("Text:", page.text || "(no extractable text)");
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
