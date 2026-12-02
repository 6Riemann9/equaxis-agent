import dns from "node:dns/promises";
import net from "node:net";
import { performance } from "node:perf_hooks";

const DEFAULT_USER_AGENT = "Equaxis-WebCrawler/0.1 (+https://pi.dev/)";
const DEFAULT_MAX_RESPONSE_BYTES = 1_500_000;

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

function compactWhitespace(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function decodeCodePoint(value, fallback) {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : fallback;
}

function decodeHtmlEntities(text) {
  return String(text ?? "")
    .replace(/&#(\d+);/g, (match, code) => decodeCodePoint(Number(code), match))
    .replace(/&#x([0-9a-f]+);/gi, (match, code) => decodeCodePoint(Number.parseInt(code, 16), match))
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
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

function parseIpv4Part(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part.slice(1), 8);
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) return Number(part);
  return null;
}

function parseIpv4Bytes(address) {
  const raw = String(address ?? "").trim();
  if (!raw || /\s/.test(raw)) return null;
  const trimmed = raw.endsWith(".") && raw.length > 1 && !raw.endsWith("..") ? raw.slice(0, -1) : raw;
  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => !p)) return null;
  const nums = parts.map(parseIpv4Part);
  if (nums.some((n) => n === null || !Number.isSafeInteger(n) || n < 0)) return null;

  if (nums.length === 1) {
    const val = nums[0];
    if (val > 0xffffffff) return null;
    return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
  }
  if (nums.length === 2) {
    const [a, b] = nums;
    if (a > 0xff || b > 0xffffff) return null;
    return [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff];
  }
  if (nums.length === 3) {
    const [a, b, c] = nums;
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return [a, b, (c >>> 8) & 0xff, c & 0xff];
  }
  if (nums.some((n) => n > 0xff)) return null;
  return nums;
}

function ipv4BytesToNumber(bytes) {
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

function isIpv4BytesInCidr(bytes, base, bits) {
  const baseBytes = parseIpv4Bytes(base);
  if (!bytes || !baseBytes) return false;
  const value = ipv4BytesToNumber(bytes);
  const baseValue = ipv4BytesToNumber(baseBytes);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (baseValue & mask);
}

const BLOCKED_IPV4_CIDRS = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];

function isBlockedIpv4Bytes(bytes) {
  return BLOCKED_IPV4_CIDRS.some(([base, bits]) => isIpv4BytesInCidr(bytes, base, bits));
}

function parseIpv6Side(side, allowIpv4Tail) {
  if (!side) return [];
  const rawParts = side.split(":");
  if (rawParts.some((part) => !part)) return null;
  const groups = [];
  for (let index = 0; index < rawParts.length; index += 1) {
    const part = rawParts[index];
    if (part.includes(".")) {
      if (!allowIpv4Tail || index !== rawParts.length - 1) return null;
      if (!net.isIPv4(part)) return null;
      const bytes = parseIpv4Bytes(part);
      if (!bytes) return null;
      groups.push(((bytes[0] << 8) | bytes[1]) >>> 0, ((bytes[2] << 8) | bytes[3]) >>> 0);
    } else {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

function parseIpv6Groups(address) {
  const normalized = String(address ?? "").trim().toLowerCase();
  if (!normalized || normalized.includes("%") || /\s/.test(normalized)) return null;
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6Side(halves[0], true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6Side(halves[0], false);
  const right = parseIpv6Side(halves[1], true);
  if (!left || !right || left.length + right.length >= 8) return null;
  const missing = 8 - left.length - right.length;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isEmbeddedIpv4Blocked(hiGroup, loGroup) {
  return isBlockedIpv4Bytes([
    (hiGroup >> 8) & 0xff,
    hiGroup & 0xff,
    (loGroup >> 8) & 0xff,
    loGroup & 0xff
  ]);
}

function isBlockedIpv6Groups(groups) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const prefixZeros5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // :: and ::1
  if (prefixZeros5 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96 (both dotted and hex forms)
  if (prefixZeros5 && g5 === 0xffff) return isEmbeddedIpv4Blocked(g6, g7);
  // IPv4-compatible ::/96
  if (prefixZeros5 && g5 === 0) return isEmbeddedIpv4Blocked(g6, g7);
  // IPv4-translated ::ffff:0:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isEmbeddedIpv4Blocked(g6, g7);
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isEmbeddedIpv4Blocked(g6, g7);
    if (g2 === 0x0001) return true;
  }
  // Deprecated 6to4 (2002::/16), Teredo (2001:0::/32), benchmarking (2001:2::/48), documentation (2001:db8::/32)
  if (g0 === 0x2002) return true;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0))) return true;
  // Discard-only 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Unique local fc00::/7 (includes AWS fd00:ec2::254), link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isBlockedIpAddress(address) {
  const raw = String(address ?? "").trim();
  if (!raw) return true;
  const ipv4Bytes = parseIpv4Bytes(raw);
  if (ipv4Bytes) return isBlockedIpv4Bytes(ipv4Bytes);
  const ipv6Groups = parseIpv6Groups(raw);
  if (ipv6Groups) return isBlockedIpv6Groups(ipv6Groups);
  // Fail closed on unparseable / zone-tagged addresses.
  return true;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.tencentyun.com",
  "instance-data"
]);

function isBlockedHostname(hostname) {
  const raw = String(hostname ?? "").toLowerCase();
  if (!raw || raw.includes("%") || /\s/.test(raw)) return true;
  const normalized = raw.replace(/\.+$/, "");
  if (!normalized) return true;
  return BLOCKED_METADATA_HOSTS.has(normalized) ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".localdomain") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".home.arpa");
}

export async function assertUrlAllowed(url, options = {}) {
  const parsed = url instanceof URL ? url : new URL(String(url));
  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Only http and https URLs are supported: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  if (isBlockedHostname(hostname)) {
    throw new Error(`Blocked local hostname: ${hostname}`);
  }

  // Treat canonical and non-canonical IP literals (hex/octal/integer/IPv6) directly
  // without relying on DNS or skipping checks via a host cache (prevents DNS rebinding).
  const directIpVersion = net.isIP(hostname);
  const flexibleIpv4 = parseIpv4Bytes(hostname);
  if (directIpVersion || flexibleIpv4) {
    if (isBlockedIpAddress(hostname)) {
      throw new Error(`Blocked private or reserved network address: ${hostname}`);
    }
    return parsed;
  }

  const addresses = await (options.resolveHost ?? dns.lookup)(hostname, { all: true, verbatim: false });
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for host: ${hostname}`);
  }

  const blocked = addresses.find((entry) => !entry?.address || isBlockedIpAddress(entry.address));
  if (blocked) {
    throw new Error(`Blocked private or reserved network address: ${hostname} -> ${blocked.address ?? "invalid"}`);
  }
  return parsed;
}

function normalizeVisitUrl(rawUrl) {
  const parsed = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl));
  parsed.hash = "";
  return parsed;
}

function extractLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();
  const pattern = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const href = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!href || /^(?:javascript|mailto|tel|data|blob):/i.test(href)) continue;
    try {
      const link = normalizeVisitUrl(new URL(href, baseUrl));
      if (link.protocol !== "http:" && link.protocol !== "https:") continue;
      if (link.username || link.password) continue;
      const value = link.href;
      if (seen.has(value)) continue;
      seen.add(value);
      links.push(value);
    } catch {
      // Ignore malformed links in scraped pages.
    }
  }
  return links;
}

export function extractHtmlContent(html, baseUrl) {
  const source = String(html ?? "");
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = compactWhitespace(decodeHtmlEntities(titleMatch?.[1] ?? ""));
  const links = extractLinks(source, baseUrl);
  const body = source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template\b[\s\S]*?<\/template>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
    .replace(/<(?:br|p|div|section|article|header|footer|main|li|tr|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = compactWhitespace(decodeHtmlEntities(body));
  return { title, text, links };
}

function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  return headers[name.toLowerCase()] ?? headers[name] ?? "";
}

function mergeSignals(signal, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  const abort = () => controller.abort(signal?.reason ?? new Error("Request aborted"));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  };
}

async function readResponseText(response, maxBytes) {
  if (!response.body?.getReader) {
    const text = await response.text();
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = maxBytes - total;
    if (remaining <= 0) {
      truncated = true;
      await reader.cancel();
      break;
    }
    const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
    chunks.push(chunk);
    total += chunk.byteLength;
    if (value.byteLength > remaining) {
      truncated = true;
      await reader.cancel();
      break;
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(bytes), truncated };
}

async function fetchPage(url, options, dependencies) {
  const { signal, cleanup } = mergeSignals(dependencies.signal, options.timeoutMs);
  try {
    let currentUrl = normalizeVisitUrl(url);
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      await assertUrlAllowed(currentUrl, {
        resolveHost: dependencies.resolveHost
      });

      const response = await dependencies.fetchImpl(currentUrl.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          "accept": "text/html, text/plain;q=0.9, */*;q=0.5",
          "user-agent": DEFAULT_USER_AGENT
        }
      });

      // Guard against non-standard fetch implementations that silently follow redirects.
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
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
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

    try {
      await assertUrlAllowed(url, {
        resolveHost: dependencies.resolveHost
      });
    } catch (error) {
      skipped.push({ url: url.href, reason: String(error) });
      continue;
    }

    let fetched;
    try {
      fetched = await fetchPage(url, options, {
        fetchImpl,
        signal: dependencies.signal,
        resolveHost: dependencies.resolveHost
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
