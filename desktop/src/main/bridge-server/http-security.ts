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

function buildAllowedPortSet(ports?: Iterable<number>): Set<number> {
  const set = new Set<number>([DEFAULT_PORT, VITE_DEV_PORT]);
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

/**
 * 强校验 Origin 与 Sec-Fetch-Site 头，阻断跨站请求与非受信任端口本地网页 CSRF。
 */
export function isLoopbackOriginAllowed(
  originHeader: string | undefined,
  secFetchSiteHeader?: string | undefined,
  options?: { allowedPorts?: Iterable<number> }
): boolean {
  if (secFetchSiteHeader === "cross-site") return false;
  if (!originHeader || originHeader.trim() === "") return true;
  if (originHeader.trim().toLowerCase() === "null") return false;

  try {
    const parsed = new URL(originHeader.trim());
    if (parsed.protocol === "equaxis:") return true;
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
    const allowedPorts = buildAllowedPortSet(options?.allowedPorts);
    return allowedPorts.has(getEffectivePort(parsed));
  } catch {
    return false;
  }
}

export function validateLoopbackRequestHeaders(
  headers: IncomingMessage["headers"],
  options?: { allowedPorts?: Iterable<number> }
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
  if (!isLoopbackOriginAllowed(origin, fetchSite, options)) {
    return { ok: false, reason: `Forbidden Origin header: ${origin ?? "<cross-site>"}` };
  }
  return { ok: true };
}

export function timingSafeTokenEqual(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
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

export function serveStaticRenderer(
  rendererDistDir: string,
  pathname: string,
  authToken: string,
  res: ServerResponse
): void {
  if (!fs.existsSync(rendererDistDir)) {
    const fallbackHtml = injectBridgeTokenMeta(
      "<!doctype html><html><head></head><body style='background:#0A0C10;color:#E6EDF3;font-family:sans-serif;padding:24px'><h2>Equaxis Desktop Bridge</h2><p>Renderer bundle not built yet. Run <code>npm --prefix desktop run build:renderer</code>.</p></body></html>",
      authToken
    );
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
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
  const candidate = path.resolve(rendererDistDir, normalizedRel || "index.html");
  const rootPrefix = path.resolve(rendererDistDir);
  const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normRootPrefix = process.platform === "win32" ? rootPrefix.toLowerCase() : rootPrefix;
  const insideRoot =
    normCandidate === normRootPrefix || normCandidate.startsWith(normRootPrefix + path.sep);

  if (!insideRoot) {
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
    if (!fs.existsSync(fallbackIndex)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Renderer index.html not found");
      return;
    }
    fileToServe = fallbackIndex;
  }

  const ext = path.extname(fileToServe).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  if (ext === ".html") {
    const rawHtml = fs.readFileSync(fileToServe, "utf8");
    const injected = injectBridgeTokenMeta(rawHtml, authToken);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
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
  fs.createReadStream(fileToServe).pipe(res);
}
