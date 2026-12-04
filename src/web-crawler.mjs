import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { isPrivateOrReservedIp } from "#sandbox/network-proxy";

const DEFAULT_USER_AGENT = "Equaxis-WebCrawler/0.1 (+https://pi.dev/)";
export const DEFAULT_MAX_RESPONSE_BYTES = 1_500_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
// 模块私有 WeakMap：用于将 crawlWeb 预校验得到的首跳 pinned 结果安全传递给内置 pinnedFetch，避免外部伪造绕过
const INITIAL_PINNED_MAP = new WeakMap();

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

/**
 * 校验 IP 地址是否属于私网、保留段或元数据地址：
 * 先规范化 hex/octal/integer 等非规范 IPv4 形态，再统一复用 #sandbox/network-proxy 判定。
 */
export function isBlockedIpAddress(address) {
  const raw = String(address ?? "").trim();
  if (!raw) return true;
  const ipv4Bytes = parseIpv4Bytes(raw);
  if (ipv4Bytes) {
    return isPrivateOrReservedIp(ipv4Bytes.join("."));
  }
  if (net.isIPv6(raw)) {
    return isPrivateOrReservedIp(raw);
  }
  // 对含 zone id 或无法解析的地址默认阻断（fail closed）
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

/**
 * 执行完整协议、凭据、本地域名、非规范 IPv4/IPv6 与 DNS 解析校验，
 * 返回固定可用于连接阶段 Pinning 的目标信息 `{ url, hostname, port, pinnedAddresses }`。
 */
export async function resolveAndPinUrl(rawUrl, options = {}) {
  const parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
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

  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid URL port: ${parsed.port}`);
  }

  // 直接对规范/非规范 IP 字面量进行校验并标准化，避免经由 DNS 或缓存绕过
  const directIpVersion = net.isIP(hostname);
  const flexibleIpv4 = parseIpv4Bytes(hostname);
  if (directIpVersion || flexibleIpv4) {
    if (isBlockedIpAddress(hostname)) {
      throw new Error(`Blocked private or reserved network address: ${hostname}`);
    }
    const pinnedAddresses = flexibleIpv4
      ? [{ address: flexibleIpv4.join("."), family: 4 }]
      : [{ address: hostname, family: directIpVersion }];
    return {
      url: parsed,
      hostname,
      port,
      pinnedAddresses
    };
  }

  const addresses = await (options.resolveHost ?? dns.lookup)(hostname, { all: true, verbatim: false });
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for host: ${hostname}`);
  }

  const pinnedAddresses = [];
  for (const entry of addresses) {
    const rawAddr = String(entry?.address ?? "").trim();
    if (!rawAddr || isBlockedIpAddress(rawAddr)) {
      throw new Error(`Blocked private or reserved network address: ${hostname} -> ${entry?.address ?? "invalid"}`);
    }
    const normalizedIpv4 = parseIpv4Bytes(rawAddr);
    const address = normalizedIpv4 ? normalizedIpv4.join(".") : rawAddr;
    const family = normalizedIpv4
      ? 4
      : (entry?.family === 4 || entry?.family === 6 ? entry.family : (net.isIP(address) || 4));
    pinnedAddresses.push({ address, family });
  }

  return {
    url: parsed,
    hostname,
    port,
    pinnedAddresses
  };
}

/**
 * 校验目标 URL 是否允许抓取，复用 resolveAndPinUrl 并保持返回 URL 对象。
 */
export async function assertUrlAllowed(url, options = {}) {
  const pinned = await resolveAndPinUrl(url, options);
  return pinned.url;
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

function getAbortReason(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error(String(signal?.reason ?? "Request aborted"));
}

function normalizeHeadersObject(headersInit) {
  const result = {};
  if (!headersInit) return result;
  if (typeof headersInit.forEach === "function") {
    headersInit.forEach((value, key) => {
      result[String(key).toLowerCase()] = String(value);
    });
    return result;
  }
  if (Array.isArray(headersInit)) {
    for (const pair of headersInit) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      result[String(pair[0]).toLowerCase()] = String(pair[1]);
    }
    return result;
  }
  for (const [key, value] of Object.entries(headersInit)) {
    if (value === undefined) continue;
    result[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return result;
}

function toHeadersInstance(res) {
  const headers = new Headers();
  if (Array.isArray(res.rawHeaders)) {
    for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
      try {
        headers.append(String(res.rawHeaders[i]), String(res.rawHeaders[i + 1]));
      } catch {
        // 忽略非法响应头名，避免解析中断
      }
    }
    return headers;
  }
  if (res.headers && typeof res.headers === "object") {
    for (const [key, value] of Object.entries(res.headers)) {
      if (value === undefined) continue;
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        try {
          headers.append(key, String(item));
        } catch {
          // 忽略非法响应头名
        }
      }
    }
  }
  return headers;
}

function createDecompressedStream(res, contentEncoding) {
  const encodings = String(contentEncoding ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && part !== "identity");

  if (encodings.length === 0) {
    return { stream: res, decoders: [] };
  }

  const decoders = [];
  let current = res;
  // 按压缩编码逆序构建解压管线，兼容 gzip / deflate / br
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i];
    let decoder = null;
    if (enc === "gzip" || enc === "x-gzip") {
      decoder = zlib.createGunzip();
    } else if (enc === "deflate") {
      decoder = zlib.createInflate();
    } else if (enc === "br") {
      decoder = zlib.createBrotliDecompress();
    }
    if (decoder) {
      decoders.push(decoder);
      current = current.pipe(decoder);
    }
  }
  return { stream: current, decoders };
}

function buildPinnedResponse({ status, statusText, headers, url, redirected, body, streamState }) {
  const safeStatus = Number.isInteger(status) ? status : 200;
  if (safeStatus >= 200 && safeStatus <= 599) {
    const response = new Response(body, {
      status: safeStatus,
      statusText: statusText || "",
      headers
    });
    Object.defineProperties(response, {
      url: { value: url, enumerable: true, configurable: true },
      redirected: { value: Boolean(redirected), enumerable: true, configurable: true },
      truncated: { get: () => Boolean(streamState?.truncated), enumerable: true, configurable: true }
    });
    return response;
  }

  // 对非标准状态码（如 1xx 或自定义扩展码）提供兼容 Fetch Response 的兜底实现
  let bodyUsed = false;
  const consumeBytes = async () => {
    if (bodyUsed) throw new TypeError("Body has already been consumed");
    bodyUsed = true;
    if (!body) return new Uint8Array(0);
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  };

  return {
    status: safeStatus,
    statusText: statusText || "",
    ok: safeStatus >= 200 && safeStatus < 300,
    headers,
    url,
    redirected: Boolean(redirected),
    type: "basic",
    body,
    get bodyUsed() {
      return bodyUsed;
    },
    get truncated() {
      return Boolean(streamState?.truncated);
    },
    async bytes() {
      return consumeBytes();
    },
    async arrayBuffer() {
      const bytes = await consumeBytes();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    async text() {
      const bytes = await consumeBytes();
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    },
    async json() {
      return JSON.parse(await this.text());
    }
  };
}

/**
 * 为 http.request / https.request 构造连接阶段自定义 lookup 函数：
 * 直接返回已通过 SSRF 校验的 pinnedAddresses，同时兼容 Node 20/22/24 的 `{ all: true }` 与单值模式。
 */
export function createPinnedLookup(pinnedAddresses) {
  const entries = (Array.isArray(pinnedAddresses) ? pinnedAddresses : []).map((entry) => ({
    address: entry.address,
    family: entry.family || net.isIP(entry.address) || 4
  }));

  return function pinnedLookup(hostname, opts, cb) {
    let options = opts;
    let callback = cb;
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    if (typeof callback !== "function") {
      throw new TypeError("lookup callback must be a function");
    }

    const requestedFamily = options?.family === 4 || options?.family === 6 ? options.family : 0;
    const matched = requestedFamily
      ? entries.filter((entry) => entry.family === requestedFamily)
      : entries;

    if (matched.length === 0) {
      const err = new Error(`No pinned IPv${requestedFamily || ""} address available for ${hostname}`);
      err.code = "ENOTFOUND";
      callback(err);
      return;
    }

    if (options?.all === true) {
      callback(
        null,
        matched.map((entry) => ({ address: entry.address, family: entry.family }))
      );
      return;
    }

    const first = matched[0];
    callback(null, first.address, first.family);
  };
}

function createPinnedBodyStream({ req, res, contentEncoding, signal, maxResponseBytes, streamState }) {
  let streamSettled = false;
  let totalBytes = 0;
  let rawBytes = 0;
  const rawLimit = Math.max(maxResponseBytes * 8, 65_536);
  const { stream: outputStream, decoders } = createDecompressedStream(res, contentEncoding);

  let closeCleanup = null;
  return new ReadableStream({
    start(controller) {
      const noop = () => {};

      const detachAndDestroy = () => {
        if (signal) signal.removeEventListener("abort", onAbortDuringBody);
        req.removeListener("error", onStreamError);
        res.removeListener("error", onStreamError);
        res.removeListener("data", onRawData);
        res.removeListener("close", onRawPrematureClose);
        for (const dec of decoders) {
          dec.removeListener("error", onStreamError);
        }
        outputStream.removeListener("data", onData);
        outputStream.removeListener("end", onEnd);
        outputStream.removeListener("close", onOutputClose);

        // 提前销毁底层 socket/解压流前挂载空 error 监听，防止半关闭竞争抛出未捕获异常
        req.on("error", noop);
        res.on("error", noop);
        for (const dec of decoders) {
          dec.on("error", noop);
          if (!dec.destroyed) dec.destroy();
        }
        if (!res.destroyed) res.destroy();
        if (!req.destroyed) req.destroy();
      };
      closeCleanup = detachAndDestroy;

      const failStream = (err) => {
        if (streamSettled) return;
        streamSettled = true;
        detachAndDestroy();
        try {
          controller.error(err);
        } catch {
          // 忽略已关闭控制器
        }
      };

      const finishStream = () => {
        if (streamSettled) return;
        streamSettled = true;
        detachAndDestroy();
        try {
          controller.close();
        } catch {
          // 忽略已关闭控制器
        }
      };

      const onAbortDuringBody = () => {
        failStream(getAbortReason(signal));
      };

      const onStreamError = (err) => {
        failStream(err instanceof Error ? err : new Error(String(err)));
      };

      const onRawData = (chunk) => {
        if (streamSettled) return;
        rawBytes += chunk.byteLength;
        if (decoders.length > 0 && rawBytes > rawLimit) {
          streamState.truncated = true;
          finishStream();
        }
      };

      const onRawPrematureClose = () => {
        if (streamSettled) return;
        if (!res.complete) {
          failStream(res.errored ?? new Error("Response stream closed prematurely"));
        }
      };

      const onData = (chunk) => {
        if (streamSettled) return;
        const buf = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
        if (buf.byteLength === 0) return;

        const remaining = maxResponseBytes - totalBytes;
        if (remaining <= 0) {
          streamState.truncated = true;
          finishStream();
          return;
        }

        if (buf.byteLength > remaining) {
          controller.enqueue(Uint8Array.from(buf.subarray(0, remaining)));
          totalBytes = maxResponseBytes;
          streamState.truncated = true;
          finishStream();
          return;
        }

        controller.enqueue(Uint8Array.from(buf));
        totalBytes += buf.byteLength;

        if ((controller.desiredSize ?? 1) <= 0) {
          outputStream.pause();
        }
      };

      const onEnd = () => {
        finishStream();
      };

      const onOutputClose = () => {
        if (streamSettled) return;
        if (res.errored) {
          failStream(res.errored);
        } else if (!res.complete) {
          failStream(new Error("Response stream closed prematurely"));
        } else {
          finishStream();
        }
      };

      if (signal) {
        if (signal.aborted) {
          failStream(getAbortReason(signal));
          return;
        }
        signal.addEventListener("abort", onAbortDuringBody, { once: true });
      }

      req.on("error", onStreamError);
      res.on("error", onStreamError);
      res.on("data", onRawData);
      if (decoders.length > 0) {
        res.once("close", onRawPrematureClose);
      }
      for (const dec of decoders) {
        dec.on("error", onStreamError);
      }
      outputStream.on("data", onData);
      outputStream.once("end", onEnd);
      outputStream.once("close", onOutputClose);
    },
    pull() {
      if (!streamSettled) {
        outputStream.resume();
      }
    },
    cancel() {
      if (!streamSettled) {
        streamSettled = true;
        closeCleanup?.();
      }
    }
  });
}

function dispatchPinnedHop({
  target,
  method,
  headers,
  body,
  signal,
  redirectMode,
  redirected,
  maxResponseBytes,
  httpRequestImpl,
  httpsRequestImpl
}) {
  if (signal?.aborted) {
    return Promise.reject(getAbortReason(signal));
  }

  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const requestFn = isHttps ? httpsRequestImpl : httpRequestImpl;
    const sniHost = target.hostname.replace(/\.+$/, "");
    const servername = isHttps && sniHost && !net.isIP(sniHost) ? sniHost : undefined;

    const requestOptions = {
      protocol: target.url.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.url.pathname}${target.url.search}`,
      method,
      headers,
      lookup: createPinnedLookup(target.pinnedAddresses),
      // 禁用连接池 keepAlive 复用，确保每跳严格绑定当次校验通过的 pinned 地址且不残留空闲 socket
      agent: false
    };
    if (isHttps) {
      requestOptions.rejectUnauthorized = true;
      if (servername) {
        requestOptions.servername = servername;
      }
    }

    let settledBeforeResponse = false;
    let req = null;

    const onAbortBeforeResponse = () => {
      if (settledBeforeResponse) return;
      settledBeforeResponse = true;
      const err = getAbortReason(signal);
      if (req && !req.destroyed) {
        req.on("error", () => {});
        req.destroy();
      }
      reject(err);
    };

    if (signal) {
      signal.addEventListener("abort", onAbortBeforeResponse, { once: true });
    }

    try {
      req = requestFn(requestOptions, (res) => {
        if (settledBeforeResponse) {
          res.destroy();
          return;
        }
        if (signal?.aborted) {
          settledBeforeResponse = true;
          signal.removeEventListener("abort", onAbortBeforeResponse);
          res.destroy();
          req.destroy();
          reject(getAbortReason(signal));
          return;
        }

        settledBeforeResponse = true;
        if (signal) {
          signal.removeEventListener("abort", onAbortBeforeResponse);
        }

        const status = Number(res.statusCode ?? 0);
        const resHeaders = toHeadersInstance(res);
        const location = resHeaders.get("location");

        if (REDIRECT_STATUS_CODES.has(status) && location && redirectMode !== "manual") {
          res.on("error", () => {});
          req.on("error", () => {});
          res.destroy();
          req.destroy();
          if (redirectMode === "error") {
            reject(new Error(`Redirect blocked in error mode: ${location}`));
            return;
          }
          resolve({ kind: "redirect", status, location });
          return;
        }

        const isBodyless = status === 204 || status === 205 || status === 304 || method === "HEAD";
        if (isBodyless) {
          res.on("error", () => {});
          req.on("error", () => {});
          res.destroy();
          req.destroy();
          resolve({
            kind: "response",
            response: buildPinnedResponse({
              status,
              statusText: res.statusMessage ?? "",
              headers: resHeaders,
              url: target.url.href,
              redirected,
              body: null,
              streamState: { truncated: false }
            })
          });
          return;
        }

        const streamState = { truncated: false };
        const bodyStream = createPinnedBodyStream({
          req,
          res,
          contentEncoding: resHeaders.get("content-encoding"),
          signal,
          maxResponseBytes,
          streamState
        });

        resolve({
          kind: "response",
          response: buildPinnedResponse({
            status,
            statusText: res.statusMessage ?? "",
            headers: resHeaders,
            url: target.url.href,
            redirected,
            body: bodyStream,
            streamState
          })
        });
      });
    } catch (err) {
      settledBeforeResponse = true;
      if (signal) signal.removeEventListener("abort", onAbortBeforeResponse);
      reject(err);
      return;
    }

    req.on("error", (err) => {
      if (settledBeforeResponse) return;
      settledBeforeResponse = true;
      if (signal) signal.removeEventListener("abort", onAbortBeforeResponse);
      reject(err);
    });

    if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
      req.write(body);
    }
    req.end();
  });
}

/**
 * 创建内置连接层 DNS Pinning 的受控 Fetch 分派器（基于 node:http / node:https）：
 * 仅在每跳前执行一次 resolveAndPinUrl，并通过自定义 lookup 直接返回已校验 IP，彻底收敛 DNS Rebinding 窗口。
 */
export function createPinnedFetch(options = {}) {
  const resolveHost = options.resolveHost;
  const maxResponseBytes = Number.isInteger(options.maxResponseBytes) && options.maxResponseBytes > 0
    ? options.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirects = Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0
    ? options.maxRedirects
    : 5;
  const httpRequestImpl = options.httpRequest ?? http.request;
  const httpsRequestImpl = options.httpsRequest ?? https.request;

  return async function pinnedFetch(inputUrl, init = {}) {
    const signal = init?.signal;
    if (signal?.aborted) {
      throw getAbortReason(signal);
    }

    const rawUrl = typeof inputUrl === "object" && inputUrl !== null && "url" in inputUrl && !(inputUrl instanceof URL)
      ? inputUrl.url
      : inputUrl;

    let currentUrl = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl));
    let method = String(init?.method ?? "GET").toUpperCase();
    let body = init?.body;
    const redirectMode = init?.redirect ?? "follow";
    const baseHeaders = normalizeHeadersObject(init?.headers);

    // 仅允许在首跳消费 crawlWeb 预校验产物，重定向与后续抓取均重新解析
    const preResolved = init && typeof init === "object" ? INITIAL_PINNED_MAP.get(init) : undefined;
    if (preResolved) {
      INITIAL_PINNED_MAP.delete(init);
    }

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal?.aborted) {
        throw getAbortReason(signal);
      }

      const target = hop === 0 && preResolved && preResolved.url.href === currentUrl.href
        ? preResolved
        : await resolveAndPinUrl(currentUrl, { resolveHost });

      if (signal?.aborted) {
        throw getAbortReason(signal);
      }

      const hopHeaders = { ...baseHeaders };
      if (hop > 0 || !("host" in hopHeaders)) {
        hopHeaders.host = target.url.host;
      }
      if (!("accept-encoding" in hopHeaders)) {
        hopHeaders["accept-encoding"] = "gzip, deflate, br";
      }

      const outcome = await dispatchPinnedHop({
        target,
        method,
        headers: hopHeaders,
        body,
        signal,
        redirectMode,
        redirected: hop > 0,
        maxResponseBytes,
        httpRequestImpl,
        httpsRequestImpl
      });

      if (outcome.kind === "response") {
        return outcome.response;
      }

      if (hop >= maxRedirects) {
        throw new Error("Too many redirects while fetching page");
      }

      const nextUrl = new URL(outcome.location, target.url);
      if (nextUrl.origin !== target.url.origin) {
        delete baseHeaders.authorization;
        delete baseHeaders.cookie;
        delete baseHeaders["proxy-authorization"];
      }

      if (outcome.status === 303 || ((outcome.status === 301 || outcome.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        delete baseHeaders["content-length"];
        delete baseHeaders["content-type"];
      }

      currentUrl = nextUrl;
    }

    throw new Error("Too many redirects while fetching page");
  };
}

async function readResponseText(response, maxBytes) {
  if (!response.body?.getReader) {
    const text = await response.text();
    return {
      text: text.slice(0, maxBytes),
      truncated: text.length > maxBytes || Boolean(response.truncated)
    };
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
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
    truncated: truncated || Boolean(response.truncated)
  };
}

async function fetchPage(url, options, dependencies) {
  const { signal, cleanup } = mergeSignals(dependencies.signal, options.timeoutMs);
  try {
    let currentUrl = normalizeVisitUrl(url);
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const hopPinned = redirectCount === 0 ? dependencies.initialPinned : null;
      // 使用外部自定义 fetchImpl 时保持每跳显式 assertUrlAllowed；内置 pinnedFetch 内部自行完成每跳解析与 Pin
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
