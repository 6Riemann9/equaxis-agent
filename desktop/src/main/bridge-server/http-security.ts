import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export const DEFAULT_PORT = 30142;
export const VITE_DEV_PORT = 5173;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};

function normalizeHostname(raw: string): string {
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

/**
 * 强校验 Host 头是否严格为 loopback 地址（127.0.0.1 / localhost / [::1]），防 DNS Rebinding。
 */
export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    return LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname));
  } catch {
    return false;
  }
}

function buildAllowedPortSet(ports?: Iterable<number>, allowDevOrigin = false): Set<number> {
  const set = new Set<number>([DEFAULT_PORT]);
  if (allowDevOrigin) {
    set.add(VITE_DEV_PORT);
  }
  if (ports) {
    for (const p of ports) {
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        set.add(p);
      }
    }
  }
  return set;
}

function getEffectivePort(parsed: URL): number {
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80;
}

function isOriginUrlValid(originStr: string, allowedPorts: Set<number>): boolean {
  if (originStr.trim().toLowerCase() === "null") return false;
  try {
    const parsed = new URL(originStr.trim());
    if (parsed.protocol === "equaxis:") return parsed.hostname.toLowerCase() === "app";
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ws:" &&
      parsed.protocol !== "wss:"
    ) {
      return false;
    }
    if (!LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname))) {
      return false;
    }
    return allowedPorts.has(getEffectivePort(parsed));
  } catch {
    return false;
  }
}

/**
 * 强校验 Origin 与 Sec-Fetch-Site 头，阻断跨站请求与非受信任端口本地网页 CSRF。
 */
export function isLoopbackOriginAllowed(
  originHeader: string | undefined,
  secFetchSiteHeader?: string | undefined,
  options?: {
    allowedPorts?: Iterable<number>;
    allowDevOrigin?: boolean;
    refererHeader?: string | undefined;
  }
): boolean {
  const fetchSite = String(secFetchSiteHeader ?? "").trim().toLowerCase();
  if (fetchSite === "cross-site") return false;
  const allowedPorts = buildAllowedPortSet(options?.allowedPorts, options?.allowDevOrigin ?? false);

  if (!originHeader || originHeader.trim() === "") {
    // 浏览器向跨端口同站服务发无 Origin 请求时会带 Sec-Fetch-Site: same-site，需一律阻断
    if (fetchSite === "same-site") return false;
    const referer = options?.refererHeader?.trim();
    if (referer) {
      try {
        const refererUrl = new URL(referer);
        return isOriginUrlValid(`${refererUrl.protocol}//${refererUrl.host}`, allowedPorts);
      } catch {
        return false;
      }
    }
    return true;
  }

  return isOriginUrlValid(originHeader, allowedPorts);
}

export function validateLoopbackRequestHeaders(
  headers: IncomingMessage["headers"],
  options?: { allowedPorts?: Iterable<number>; allowDevOrigin?: boolean }
): {
  ok: boolean;
  reason?: string;
} {
  const host = typeof headers.host === "string" ? headers.host : undefined;
  if (!isLoopbackHostHeader(host)) {
    return { ok: false, reason: `Forbidden Host header: ${host ?? "<missing>"}` };
  }
  const origin = typeof headers.origin === "string" ? headers.origin : undefined;
  const fetchSite =
    typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"] : undefined;
  const referer = typeof headers.referer === "string" ? headers.referer : undefined;
  if (!isLoopbackOriginAllowed(origin, fetchSite, { ...options, refererHeader: referer })) {
    return { ok: false, reason: `Forbidden Origin header: ${origin ?? "<cross-site>"}` };
  }
  return { ok: true };
}

export function timingSafeTokenEqual(candidate: string | undefined, expected: string): boolean {
  if (typeof candidate !== "string" || typeof expected !== "string") return false;
  const trimmedCandidate = candidate.trim();
  const trimmedExpected = expected.trim();
  if (!trimmedCandidate || !trimmedExpected) return false;
  // 先对双方做定长 SHA-256 摘要，消除按长度提前返回造成的时间侧信道
  const digestA = crypto.createHash("sha256").update(trimmedCandidate, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(trimmedExpected, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function decodeBase64UrlUtf8(encoded: string): string | undefined {
  const clean = encoded.trim();
  if (!clean || !/^[A-Za-z0-9_-]+$/.test(clean)) return undefined;
  const padLen = (4 - (clean.length % 4)) % 4;
  const b64 = clean.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  try {
    const decoded = Buffer.from(b64, "base64").toString("utf8").trim();
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

export function extractWsUpgradeToken(
  req: IncomingMessage,
  options?: { queryToken?: string | null; allowQueryToken?: boolean }
): string | undefined {
  const headerToken = extractRequestToken(req);
  if (headerToken) return headerToken;

  const protoHeader = req.headers["sec-websocket-protocol"];
  const protoValues = Array.isArray(protoHeader)
    ? protoHeader
    : typeof protoHeader === "string"
      ? [protoHeader]
      : [];
  for (const rawEntry of protoValues) {
    for (const part of rawEntry.split(",")) {
      const protocol = part.trim();
      if (protocol.startsWith("equaxis.auth.")) {
        const decoded = decodeBase64UrlUtf8(protocol.slice("equaxis.auth.".length));
        if (decoded) return decoded;
      }
    }
  }

  if (options?.allowQueryToken === true && typeof options.queryToken === "string" && options.queryToken.trim()) {
    return options.queryToken.trim();
  }
  return undefined;
}

export function extractRequestToken(req: IncomingMessage, queryToken?: string | null): string | undefined {
  const headerToken = req.headers["x-equaxis-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  if (typeof queryToken === "string" && queryToken.trim()) {
    return queryToken.trim();
  }
  return undefined;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectBridgeTokenMeta(html: string, authToken: string): string {
  const metaTag = `<meta name="equaxis-bridge-token" content="${escapeHtmlAttr(authToken)}" />`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `  ${metaTag}\n</head>`);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${metaTag}`);
  }
  return `${metaTag}\n${html}`;
}

export function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("RPC request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function resolveRealPathWithFallback(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(probe);
      tail.unshift(path.basename(probe));
      if (parent === probe) break;
      probe = parent;
      try {
        return path.resolve(fs.realpathSync.native(probe), ...tail);
      } catch {
        // catch-ok: 尚未创建的祖先目录继续向上回溯直至命中最近存在的父目录
      }
    }
    return resolved;
  }
}

function isInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const normCandidate = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function serveStaticRenderer(
  rendererDistDir: string,
  pathname: string,
  authToken: string,
  res: ServerResponse,
  options?: { port?: number }
): void {
  if (!fs.existsSync(rendererDistDir)) {
    // 未构建前端产物时的静态降级提示页严禁注入 bridge authToken，并附带严格隔离响应头
    const fallbackHtml =
      "<!doctype html><html><head></head><body style='background:#0A0C10;color:#E6EDF3;font-family:sans-serif;padding:24px'><h2>Equaxis Desktop Bridge</h2><p>Renderer bundle not built yet. Run <code>npm --prefix desktop run build:renderer</code>.</p></body></html>";
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY"
    });
    res.end(fallbackHtml);
    return;
  }

  let normalizedRel: string;
  try {
    normalizedRel = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }
  const rootPrefix = path.resolve(rendererDistDir);
  const realRootPrefix = resolveRealPathWithFallback(rootPrefix);
  const candidate = path.resolve(rootPrefix, normalizedRel || "index.html");
  const realCandidate = resolveRealPathWithFallback(candidate);

  if (!isInsideDirectory(rootPrefix, candidate) || !isInsideDirectory(realRootPrefix, realCandidate)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  let fileToServe = candidate;
  if (!fs.existsSync(fileToServe) || fs.statSync(fileToServe).isDirectory()) {
    const reqExt = path.extname(normalizedRel).toLowerCase();
    if (normalizedRel && reqExt && reqExt !== ".html") {
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff"
      });
      res.end("Not found");
      return;
    }

    const fallbackIndex = path.join(rootPrefix, "index.html");
    const realFallbackIndex = resolveRealPathWithFallback(fallbackIndex);
    if (!isInsideDirectory(realRootPrefix, realFallbackIndex)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(fallbackIndex)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Renderer index.html not found");
      return;
    }
    fileToServe = fallbackIndex;
  }

  const realFileToServe = resolveRealPathWithFallback(fileToServe);
  if (!isInsideDirectory(realRootPrefix, realFileToServe)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  const ext = path.extname(realFileToServe).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  if (ext === ".html") {
    const rawHtml = fs.readFileSync(realFileToServe, "utf8");
    const injected = injectBridgeTokenMeta(rawHtml, authToken);
    const activePort = options?.port;
    const localHttpConnect = "http://127.0.0.1:* http://localhost:* http://[::1]:* https:";
    const connectSrc =
      typeof activePort === "number" && Number.isInteger(activePort) && activePort > 0
        ? `'self' ${localHttpConnect} ws://127.0.0.1:${activePort} ws://localhost:${activePort} ws://[::1]:${activePort} wss://127.0.0.1:${activePort} wss://localhost:${activePort}`
        : `'self' ${localHttpConnect} ws://127.0.0.1:* ws://localhost:* ws://[::1]:*`;
    const bridgeCsp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "frame-src 'self' blob: http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:*",
      "media-src 'self' data: blob:",
      `connect-src ${connectSrc}`,
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'none'",
      "frame-ancestors 'none'"
    ].join("; ");
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "Content-Security-Policy": bridgeCsp,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY"
    });
    res.end(injected);
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff"
  });
  fs.createReadStream(realFileToServe).pipe(res);
}
