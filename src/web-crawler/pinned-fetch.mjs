import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { assertSafeProxyTargetUrl, dispatchProxiedHop, resolveProxyUrlForTarget } from "./proxy.mjs";
import { resolveAndPinUrl } from "./ssrf.mjs";

export const DEFAULT_MAX_RESPONSE_BYTES = 1_500_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
// 模块私有 WeakMap：用于将 crawlWeb 预校验得到的首跳 pinned 结果安全传递给内置 pinnedFetch，避免外部伪造绕过
export const INITIAL_PINNED_MAP = new WeakMap();

export function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  return headers[name.toLowerCase()] ?? headers[name] ?? "";
}

export function mergeSignals(signal, timeoutMs) {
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
        // catch-ok: 忽略非法响应头名，避免解析中断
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
          // catch-ok: 忽略非法响应头名，避免解析中断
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
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i];
    let decoder = null;
    if (enc === "gzip" || enc === "x-gzip") decoder = zlib.createGunzip();
    else if (enc === "deflate") decoder = zlib.createInflate();
    else if (enc === "br") decoder = zlib.createBrotliDecompress();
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
    const response = new Response(body, { status: safeStatus, statusText: statusText || "", headers });
    Object.defineProperties(response, {
      url: { value: url, enumerable: true, configurable: true },
      redirected: { value: Boolean(redirected), enumerable: true, configurable: true },
      truncated: { get: () => Boolean(streamState?.truncated), enumerable: true, configurable: true }
    });
    return response;
  }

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
 * 为 http.request / https.request 构造连接阶段自定义 lookup 函数。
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
      callback(null, matched.map((entry) => ({ address: entry.address, family: entry.family })));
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
        for (const dec of decoders) dec.removeListener("error", onStreamError);
        outputStream.removeListener("data", onData);
        outputStream.removeListener("end", onEnd);
        outputStream.removeListener("close", onOutputClose);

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
          // catch-ok: 可读流控制器已提前关闭时安全忽略 error 调用
        }
      };

      const finishStream = () => {
        if (streamSettled) return;
        streamSettled = true;
        detachAndDestroy();
        try {
          controller.close();
        } catch {
          // catch-ok: 可读流控制器已提前关闭时安全忽略 close 调用
        }
      };

      const onAbortDuringBody = () => failStream(getAbortReason(signal));
      const onStreamError = (err) => failStream(err instanceof Error ? err : new Error(String(err)));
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
        if (!res.complete) failStream(res.errored ?? new Error("Response stream closed prematurely"));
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
        if ((controller.desiredSize ?? 1) <= 0) outputStream.pause();
      };
      const onEnd = () => finishStream();
      const onOutputClose = () => {
        if (streamSettled) return;
        if (res.errored) failStream(res.errored);
        else if (!res.complete) failStream(new Error("Response stream closed prematurely"));
        else finishStream();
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
      if (decoders.length > 0) res.once("close", onRawPrematureClose);
      for (const dec of decoders) dec.on("error", onStreamError);
      outputStream.on("data", onData);
      outputStream.once("end", onEnd);
      outputStream.once("close", onOutputClose);
    },
    pull() {
      if (!streamSettled) outputStream.resume();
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
      agent: false
    };
    if (isHttps) {
      requestOptions.rejectUnauthorized = true;
      if (servername) requestOptions.servername = servername;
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

    if (signal) signal.addEventListener("abort", onAbortBeforeResponse, { once: true });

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
        if (signal) signal.removeEventListener("abort", onAbortBeforeResponse);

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
 * 创建内置连接层 DNS Pinning 的受控 Fetch 分派器（基于 node:http / node:https）。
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
  const customTransportInjected = Boolean(options.httpRequest || options.httpsRequest);

  return async function pinnedFetch(inputUrl, init = {}) {
    const signal = init?.signal;
    if (signal?.aborted) throw getAbortReason(signal);

    const rawUrl = typeof inputUrl === "object" && inputUrl !== null && "url" in inputUrl && !(inputUrl instanceof URL)
      ? inputUrl.url
      : inputUrl;

    let currentUrl = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl));
    let method = String(init?.method ?? "GET").toUpperCase();
    let body = init?.body;
    const redirectMode = init?.redirect ?? "follow";
    const baseHeaders = normalizeHeadersObject(init?.headers);

    const preResolved = init && typeof init === "object" ? INITIAL_PINNED_MAP.get(init) : undefined;
    if (preResolved) INITIAL_PINNED_MAP.delete(init);

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal?.aborted) throw getAbortReason(signal);

      const proxyUrl = (!customTransportInjected || options.proxyUrl)
        ? resolveProxyUrlForTarget(currentUrl, options.env ?? process.env, options.proxyUrl)
        : null;

      let target;
      let outcome;
      if (proxyUrl) {
        const safe = assertSafeProxyTargetUrl(currentUrl);
        target = { url: safe.url };
        if (signal?.aborted) throw getAbortReason(signal);
        const hopHeaders = { ...baseHeaders };
        if (hop > 0 || !("host" in hopHeaders)) hopHeaders.host = target.url.host;
        if (!("accept-encoding" in hopHeaders)) hopHeaders["accept-encoding"] = "gzip, deflate, br";
        outcome = await dispatchProxiedHop({
          targetUrl: target.url,
          proxyUrl,
          method,
          headers: hopHeaders,
          body,
          signal,
          redirectMode,
          redirected: hop > 0,
          maxResponseBytes,
          createBodyStream: createPinnedBodyStream,
          buildResponse: buildPinnedResponse,
          toHeaders: toHeadersInstance
        });
      } else {
        target = hop === 0 && preResolved && preResolved.url.href === currentUrl.href
          ? preResolved
          : await resolveAndPinUrl(currentUrl, { resolveHost, allowTunFakeIp: options.allowTunFakeIp });

        if (signal?.aborted) throw getAbortReason(signal);

        const hopHeaders = { ...baseHeaders };
        if (hop > 0 || !("host" in hopHeaders)) hopHeaders.host = target.url.host;
        if (!("accept-encoding" in hopHeaders)) hopHeaders["accept-encoding"] = "gzip, deflate, br";

        outcome = await dispatchPinnedHop({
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
      }

      if (outcome.kind === "response") return outcome.response;
      if (hop >= maxRedirects) throw new Error("Too many redirects while fetching page");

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

export async function readResponseBytes(response, maxBytes) {
  if (!response.body?.getReader) {
    const raw = Buffer.from(await response.arrayBuffer());
    const clipped = raw.length > maxBytes;
    return {
      bytes: clipped ? raw.subarray(0, maxBytes) : raw,
      truncated: clipped || Boolean(response.truncated)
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

  const bytes = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    bytes,
    truncated: truncated || Boolean(response.truncated)
  };
}

export async function readResponseText(response, maxBytes) {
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
