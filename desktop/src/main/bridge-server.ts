import crypto from "node:crypto";
import http, { type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { COWORK_ENABLED } from "../shared/protocol.js";
import { handleBridgeApiRequest } from "./bridge-server/api-routes.js";
import {
  DEFAULT_PORT,
  extractWsUpgradeToken,
  isLoopbackHostHeader,
  isLoopbackOriginAllowed,
  sendJson,
  serveStaticRenderer,
  timingSafeTokenEqual,
  validateLoopbackRequestHeaders
} from "./bridge-server/http-security.js";
import {
  createMcpSandboxStore,
  MCP_SANDBOX_MAX_DOCS
} from "./mcp-sandbox-protocol.js";
import { DesktopRuntime, type DesktopRuntimeOptions } from "./desktop-runtime.js";
import { resolveDesktopRoot } from "./paths.js";

export { isLoopbackHostHeader, isLoopbackOriginAllowed, serveStaticRenderer, validateLoopbackRequestHeaders };

const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const HARD_CLOSE_WS_BUFFERED_BYTES = 8 * 1024 * 1024;

export interface DesktopBridgeServerOptions extends DesktopRuntimeOptions {
  port?: number;
  host?: string;
  runtime?: DesktopRuntime;
  ownsRuntime?: boolean;
  rendererDistDir?: string;
  authToken?: string;
  allowDevOrigin?: boolean;
  allowQueryToken?: boolean;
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
      pickDirectoryImpl: options.pickDirectoryImpl,
      ...(options.autoStartCompanionWorker !== undefined
        ? { autoStartCompanionWorker: options.autoStartCompanionWorker }
        : {}),
      ...(options.autoStartPaFleet !== undefined
        ? { autoStartPaFleet: options.autoStartPaFleet }
        : {}),
      ...(options.paHomeDir !== undefined
        ? { paHomeDir: options.paHomeDir }
        : {}),
      ...(options.companionWorkerOptions
        ? { companionWorkerOptions: options.companionWorkerOptions }
        : {})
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

  const allowDevOrigin =
    options.allowDevOrigin ??
    (process.env.EQUAXIS_ALLOW_DEV_ORIGIN === "1" || Boolean(process.env.EQUAXIS_DEV_URL));
  const allowQueryToken = options.allowQueryToken ?? false;

  const wss = new WebSocketServer({
    noServer: true,
    // 客户端在 Sec-WebSocket-Protocol 中携带 equaxis.auth.<b64url> 时仅回显 equaxis.v1，绝不回显令牌
    handleProtocols: (protocols) => (protocols.has("equaxis.v1") ? "equaxis.v1" : false)
  });
  const mcpSandboxStore = createMcpSandboxStore(MCP_SANDBOX_MAX_DOCS);
  const clients = new Set<WebSocket>();
  const gapSockets = new Map<WebSocket, { droppedLastCursor?: number }>();

  const getAllowedOriginPorts = (): number[] => {
    const addr = server.address();
    const activePort = addr && typeof addr === "object" ? addr.port : requestedPort;
    return [activePort, DEFAULT_PORT];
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
      // catch-ok: 单个 WebSocket 连接已断开时安全忽略发送失败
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
  const unsubPa = runtime.onPaEvent((payload) => broadcast("pa.event", payload));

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
      if (typeof msg.since !== "number" || !Number.isFinite(msg.since) || msg.since < 0) return;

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
      allowedPorts: getAllowedOriginPorts(),
      allowDevOrigin
    });
    if (!security.ok) {
      sendJson(res, 403, { ok: false, error: security.reason });
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      sendJson(res, 400, { ok: false, error: "Bad request URL" });
      return;
    }
    const pathname = reqUrl.pathname;
    const cwdParam = reqUrl.searchParams.get("cwd") || runtime.defaultCwd;
    const rootParam = reqUrl.searchParams.get("root") || cwdParam;

    try {
      const handledApi = await handleBridgeApiRequest({
        req,
        res,
        reqUrl,
        pathname,
        cwdParam,
        rootParam,
        runtime,
        server,
        requestedPort,
        authToken,
        mcpSandboxStore
      });
      if (handledApi) return;

      if (req.method === "GET" || req.method === "HEAD") {
        const addr = server.address();
        const activePort = addr && typeof addr === "object" ? addr.port : requestedPort;
        serveStaticRenderer(rendererDistDir, pathname, authToken, res, { port: activePort });
        return;
      }

      sendJson(res, 405, { ok: false, error: "Method not allowed" });
    } catch (err) {
      console.warn("[bridge-server] Unhandled HTTP request error:", err);
      sendJson(res, 500, {
        ok: false,
        error: "Internal server error"
      });
    }
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const security = validateLoopbackRequestHeaders(req.headers, {
      allowedPorts: getAllowedOriginPorts(),
      allowDevOrigin
    });
    if (!security.ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (reqUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const suppliedToken = extractWsUpgradeToken(req, {
      queryToken: reqUrl.searchParams.get("token"),
      allowQueryToken
    });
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
    unsubPa();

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

/** 允许 dev 托管模式在 Electron 主进程接管 PA 节点时禁用辅助 Bridge 的自动连网，避免同 nodeId 互相踢线 */
export function shouldDisableBridgePaAutoStart(
  argv: readonly string[],
  env: NodeJS.ProcessEnv
): boolean {
  const flag = String(env.EQUAXIS_DISABLE_PA_AUTOSTART ?? "").trim().toLowerCase();
  return argv.includes("--no-pa-autostart") || flag === "1" || flag === "true";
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
  const allowDevOrigin =
    process.argv.includes("--allow-dev-origin") ||
    process.env.EQUAXIS_ALLOW_DEV_ORIGIN === "1" ||
    Boolean(process.env.EQUAXIS_DEV_URL);
  const disablePaAutostart = shouldDisableBridgePaAutoStart(process.argv, process.env);

  startDesktopBridgeServer({
    port,
    defaultCwd,
    allowDevOrigin,
    autoStartCompanionWorker: COWORK_ENABLED,
    ...(disablePaAutostart ? { autoStartPaFleet: false } : {})
  })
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
