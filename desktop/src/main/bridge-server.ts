import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { DesktopRuntime, type DesktopRuntimeOptions } from "./desktop-runtime.js";
import { resolveDesktopRoot } from "./paths.js";

const DEFAULT_PORT = 30142;
const VITE_DEV_PORT = 5173;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const HARD_CLOSE_WS_BUFFERED_BYTES = 8 * 1024 * 1024;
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

function timingSafeTokenEqual(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractRequestToken(req: IncomingMessage, queryToken?: string | null): string | undefined {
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

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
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

function serveStaticRenderer(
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

  const normalizedRel = decodeURIComponent(pathname).replace(/^\/+/, "");
  const candidate = path.resolve(rendererDistDir, normalizedRel || "index.html");
  const rootPrefix = path.resolve(rendererDistDir);
  const insideRoot =
    candidate === rootPrefix || candidate.startsWith(rootPrefix + path.sep);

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

export interface DesktopBridgeServerOptions extends DesktopRuntimeOptions {
  port?: number;
  host?: string;
  runtime?: DesktopRuntime;
  ownsRuntime?: boolean;
  rendererDistDir?: string;
  authToken?: string;
}

export interface DesktopBridgeServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  url: string;
  authToken: string;
  runtime: DesktopRuntime;
  close: () => Promise<void>;
}

/**
 * 启动严格绑定 127.0.0.1 的本地 HTTP + WebSocket Bridge Server。
 * 供浏览器访问模式（dev:web / smoke:desktop）与桌面渲染层统一调用。
 */
export async function startDesktopBridgeServer(
  options: DesktopBridgeServerOptions = {}
): Promise<DesktopBridgeServerHandle> {
  const desktopRoot = options.desktopRoot ?? resolveDesktopRoot();
  const runtime =
    options.runtime ??
    new DesktopRuntime({
      desktopRoot,
      repoRoot: options.repoRoot,
      defaultCwd: options.defaultCwd,
      pickDirectoryImpl: options.pickDirectoryImpl
    });
  const ownsRuntime = options.ownsRuntime ?? !options.runtime;
  const rendererDistDir =
    options.rendererDistDir ?? path.join(desktopRoot, "dist", "renderer");

  const requestedPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.EQUAXIS_DESKTOP_PORT || DEFAULT_PORT);
  const bindHost = "127.0.0.1";
  const authToken =
    options.authToken?.trim() ||
    process.env.EQUAXIS_DESKTOP_TOKEN?.trim() ||
    crypto.randomBytes(24).toString("hex");

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  const gapSockets = new Map<WebSocket, { droppedLastCursor?: number }>();

  const getAllowedOriginPorts = (): number[] => {
    const addr = server.address();
    const activePort = addr && typeof addr === "object" ? addr.port : requestedPort;
    return [activePort, DEFAULT_PORT, VITE_DEV_PORT];
  };

  const sendRawFrameToSocket = (
    ws: WebSocket,
    event: string,
    payload: unknown,
    serializedFrame?: string
  ): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > HARD_CLOSE_WS_BUFFERED_BYTES) {
      clients.delete(ws);
      gapSockets.delete(ws);
      try {
        ws.close(1008, "Slow WebSocket consumer exceeded backpressure limit");
      } catch {
        // catch-ok: ignore ws.close error when dropping already-closing slow consumer socket
      }
      return false;
    }

    const payloadCursor =
      payload &&
      typeof payload === "object" &&
      typeof (payload as { cursor?: unknown }).cursor === "number" &&
      Number.isFinite((payload as { cursor: number }).cursor)
        ? (payload as { cursor: number }).cursor
        : undefined;

    if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      // 慢消费者背压保护：暂丢高吞吐增量帧并记录背压断层标记，待缓冲恢复后补发 cursor_gap
      if (event === "agent.event") {
        const prev = gapSockets.get(ws);
        const droppedLastCursor =
          payloadCursor !== undefined
            ? Math.max(prev?.droppedLastCursor ?? 0, payloadCursor)
            : prev?.droppedLastCursor;
        gapSockets.set(ws, { droppedLastCursor });
      }
      return false;
    }

    if (gapSockets.has(ws)) {
      const gapInfo = gapSockets.get(ws);
      gapSockets.delete(ws);
      if (event !== "agent.cursor_gap") {
        const bridgeLatest = runtime.agentBridge?.getLatestEventCursor?.() ?? 0;
        const oldestCursor = runtime.agentBridge?.getEventsSince?.(0, undefined, 1)?.oldestCursor ?? 0;
        const latestCursor =
          event === "agent.event" && payloadCursor !== undefined && payloadCursor > 0
            ? Math.max(gapInfo?.droppedLastCursor ?? 0, payloadCursor - 1)
            : Math.max(bridgeLatest, gapInfo?.droppedLastCursor ?? 0);
        try {
          ws.send(
            JSON.stringify({
              event: "agent.cursor_gap",
              payload: {
                latestCursor,
                oldestCursor,
                backpressure: true
              }
            })
          );
        } catch {
          return false;
        }
      }
    }

    try {
      ws.send(serializedFrame ?? JSON.stringify({ event, payload }));
      return true;
    } catch {
      // 忽略单个断开连接错误
      return false;
    }
  };

  const sendFrameToSocket = (ws: WebSocket, event: string, payload: unknown): boolean =>
    sendRawFrameToSocket(ws, event, payload);

  const broadcast = (event: string, payload: unknown): void => {
    if (clients.size === 0) return;
    const frame = JSON.stringify({ event, payload });
    for (const ws of [...clients]) {
      sendRawFrameToSocket(ws, event, payload, frame);
    }
  };

  const unsubPtyData = runtime.onPtyData((payload) => broadcast("pty.data", payload));
  const unsubPtyExit = runtime.onPtyExit((payload) => broadcast("pty.exit", payload));
  const unsubAgent = runtime.onAgentEvent((payload) => {
    const latestCursor = runtime.agentBridge?.getLatestEventCursor?.() ?? 0;
    const cursor =
      latestCursor > 0
        ? latestCursor
        : typeof payload.cursor === "number" && Number.isFinite(payload.cursor)
          ? payload.cursor
          : undefined;
    const payloadWithCursor =
      cursor !== undefined && payload.cursor !== cursor ? { ...payload, cursor } : payload;
    broadcast("agent.event", payloadWithCursor);
  });
  const unsubPreview = runtime.onPreviewEvent((payload) => broadcast("preview.event", payload));

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("message", async (rawData) => {
      let parsed: unknown;
      try {
        const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const msg = parsed as Record<string, unknown>;
      if (msg.type !== "resume") return;
      if (typeof msg.since !== "number" || !Number.isFinite(msg.since) || msg.since < 0) {
        return;
      }

      const since = Math.floor(msg.since);
      const sessionId =
        typeof msg.sessionId === "string" && msg.sessionId.trim()
          ? msg.sessionId.trim()
          : undefined;

      try {
        const delta = await runtime.agentEventsDelta({ since, sessionId });
        if (delta.gap) {
          sendFrameToSocket(ws, "agent.cursor_gap", {
            latestCursor: delta.latestCursor,
            oldestCursor: delta.oldestCursor,
            ...(sessionId ? { sessionId } : {})
          });
          return;
        }
        for (const ev of delta.events) {
          if (ws.readyState !== WebSocket.OPEN) break;
          sendFrameToSocket(ws, "agent.event", ev);
        }
      } catch (err) {
        console.warn(
          `[bridge-server] WS delta resume failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });
    ws.on("close", () => {
      clients.delete(ws);
      gapSockets.delete(ws);
    });
    ws.on("error", () => {
      clients.delete(ws);
      gapSockets.delete(ws);
    });
  });

  const server = http.createServer(async (req, res) => {
    const security = validateLoopbackRequestHeaders(req.headers, {
      allowedPorts: getAllowedOriginPorts()
    });
    if (!security.ok) {
      sendJson(res, 403, { ok: false, error: security.reason });
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = reqUrl.pathname;
    const cwdParam = reqUrl.searchParams.get("cwd") || runtime.defaultCwd;
    const rootParam = reqUrl.searchParams.get("root") || cwdParam;

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        const engineHealth = await runtime.nativeClient.health();
        const address = server.address();
        const activePort =
          address && typeof address === "object" ? address.port : requestedPort;
        sendJson(res, 200, {
          ok: true,
          status: "ok",
          port: activePort,
          sandboxed: runtime.services.isSandboxed(),
          engineHealth,
          timestamp: new Date().toISOString()
        });
        return;
      }

      if (pathname.startsWith("/api/")) {
        const suppliedToken = extractRequestToken(req);
        if (!timingSafeTokenEqual(suppliedToken, authToken)) {
          sendJson(res, 401, { ok: false, error: "Unauthorized: valid Bridge token required" });
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/bootstrap") {
        sendJson(res, 200, await runtime.getBootstrap());
        return;
      }

      if (req.method === "GET" && pathname === "/api/git/status") {
        sendJson(res, 200, await runtime.gitStatus({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/git/diff") {
        const filePath = reqUrl.searchParams.get("filePath") || undefined;
        const stagedParam = reqUrl.searchParams.get("staged");
        const staged = stagedParam === "true" ? true : stagedParam === "false" ? false : undefined;
        sendJson(res, 200, await runtime.gitDiff({ cwd: cwdParam, filePath, staged }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/git/worktrees") {
        sendJson(res, 200, await runtime.gitWorktrees({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/fs/search") {
        const query = reqUrl.searchParams.get("query") ?? reqUrl.searchParams.get("q") ?? "";
        const limitRaw = reqUrl.searchParams.get("limit");
        const limit = limitRaw ? Number(limitRaw) : undefined;
        sendJson(res, 200, await runtime.fsSearch({ root: rootParam, query, limit }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/fs/tree") {
        const relPath = reqUrl.searchParams.get("relPath") || undefined;
        const depthRaw = reqUrl.searchParams.get("depth");
        const depth = depthRaw ? Number(depthRaw) : undefined;
        sendJson(res, 200, await runtime.fsTree({ root: rootParam, relPath, depth }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/fs/read") {
        const relPath = reqUrl.searchParams.get("relPath") ?? "";
        const maxBytesRaw = reqUrl.searchParams.get("maxBytes");
        const maxBytes = maxBytesRaw ? Number(maxBytesRaw) : undefined;
        sendJson(res, 200, await runtime.fsRead({ root: rootParam, relPath, maxBytes }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/sessions") {
        const sessionCwd = reqUrl.searchParams.get("cwd") || undefined;
        sendJson(res, 200, await runtime.sessionsList(sessionCwd ? { cwd: sessionCwd } : undefined));
        return;
      }

      if (req.method === "GET" && pathname === "/api/harness") {
        sendJson(res, 200, await runtime.harnessSnapshot({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/memory/stats") {
        sendJson(res, 200, await runtime.memoryStats({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/memory/search") {
        const query = reqUrl.searchParams.get("query") ?? "";
        const limitRaw = reqUrl.searchParams.get("limit");
        const limit = limitRaw ? Number(limitRaw) : undefined;
        sendJson(res, 200, await runtime.memorySearch({ cwd: cwdParam, query, limit }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/memory/graph") {
        const limitRaw = reqUrl.searchParams.get("limit");
        const limit = limitRaw ? Number(limitRaw) : undefined;
        sendJson(res, 200, await runtime.memoryGraph({ cwd: cwdParam, limit }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/memory/entity") {
        const entity = reqUrl.searchParams.get("entity") ?? "";
        sendJson(res, 200, await runtime.memoryEntity({ cwd: cwdParam, entity }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/approvals") {
        sendJson(res, 200, await runtime.approvalsList({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/approvals/rules") {
        const sessionId = reqUrl.searchParams.get("sessionId")?.trim() || undefined;
        const rulesCwd = reqUrl.searchParams.get("cwd")?.trim() || undefined;
        sendJson(res, 200, await runtime.sessionApprovalRulesList({ sessionId, cwd: rulesCwd }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/events/delta") {
        const sinceRaw = reqUrl.searchParams.get("since");
        let since = 0;
        if (sinceRaw !== null && sinceRaw !== "") {
          const parsedSince = Number(sinceRaw);
          if (!Number.isInteger(parsedSince) || parsedSince < 0) {
            sendJson(res, 400, {
              ok: false,
              error: "Query parameter 'since' must be a non-negative integer"
            });
            return;
          }
          since = parsedSince;
        }
        const sessionId = reqUrl.searchParams.get("sessionId")?.trim() || undefined;
        const limitRaw = reqUrl.searchParams.get("limit");
        let limit: number | undefined;
        if (limitRaw !== null && limitRaw !== "") {
          const parsedLimit = Number(limitRaw);
          if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
            sendJson(res, 400, {
              ok: false,
              error: "Query parameter 'limit' must be a positive integer"
            });
            return;
          }
          limit = parsedLimit;
        }
        sendJson(res, 200, await runtime.agentEventsDelta({ since, sessionId, limit }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/background-tasks") {
        const tasksCwd = reqUrl.searchParams.get("cwd")?.trim() || undefined;
        sendJson(
          res,
          200,
          await runtime.backgroundTasksSnapshot(tasksCwd ? { cwd: tasksCwd } : undefined)
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/preview/state") {
        sendJson(res, 200, await runtime.previewState({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/ssh/hosts") {
        sendJson(res, 200, await runtime.sshHostsList());
        return;
      }

      if (req.method === "GET" && pathname === "/api/scheduled") {
        sendJson(res, 200, await runtime.scheduledList({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/companion") {
        sendJson(res, 200, await runtime.companionOverview({ cwd: cwdParam }));
        return;
      }

      if (req.method === "GET" && pathname === "/api/connectors/policies") {
        sendJson(res, 200, await runtime.connectorPoliciesGet());
        return;
      }

      if (req.method === "POST" && pathname === "/api/rpc") {
        const contentType = String(req.headers["content-type"] ?? "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          sendJson(res, 415, {
            ok: false,
            error: "Unsupported Media Type: Content-Type must be application/json"
          });
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : "Invalid JSON request body"
          });
          return;
        }

        const method = typeof body.method === "string" ? body.method.trim() : "";
        if (!method) {
          sendJson(res, 400, { ok: false, error: "Missing RPC method name" });
          return;
        }

        try {
          const result = await runtime.invokeRpc(method, body.params);
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("Unknown RPC method:") ? 404 : 500;
          sendJson(res, status, { ok: false, error: message });
        }
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        serveStaticRenderer(rendererDistDir, pathname, authToken, res);
        return;
      }

      sendJson(res, 405, { ok: false, error: "Method not allowed" });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const security = validateLoopbackRequestHeaders(req.headers, {
      allowedPorts: getAllowedOriginPorts()
    });
    if (!security.ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    if (reqUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const suppliedToken = extractRequestToken(req, reqUrl.searchParams.get("token"));
    if (!timingSafeTokenEqual(suppliedToken, authToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : requestedPort;
  const url = `http://${bindHost}:${actualPort}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;

    unsubPtyData();
    unsubPtyExit();
    unsubAgent();
    unsubPreview();

    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
        // catch-ok: ignore ws.terminate error when shutting down bridge server
      }
    }
    clients.clear();

    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });

    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    if (ownsRuntime) {
      await runtime.dispose();
    }
  };

  return { server, wss, port: actualPort, url, authToken, runtime, close };
}

function isExecutedAsEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedAsEntry()) {
  const portArgIdx = process.argv.indexOf("--port");
  const cwdArgIdx = process.argv.indexOf("--cwd");
  const port =
    portArgIdx !== -1 && process.argv[portArgIdx + 1]
      ? Number(process.argv[portArgIdx + 1])
      : undefined;
  const defaultCwd =
    cwdArgIdx !== -1 && process.argv[cwdArgIdx + 1]
      ? process.argv[cwdArgIdx + 1]
      : undefined;

  startDesktopBridgeServer({ port, defaultCwd })
    .then((handle) => {
      process.stdout.write(`Equaxis Desktop Bridge listening on ${handle.url}\n`);
      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((err) => {
      process.stderr.write(
        `Failed to start Equaxis Desktop Bridge: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exit(1);
    });
}
