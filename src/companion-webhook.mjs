import http from "node:http";
import {
  EVENT_SEVERITIES,
  SEVERITY_RANK,
  createNotifier,
  evaluateSubscriptionRoute,
  inferEventSeverity,
  queryNotificationAudit,
  redactTargetUrl,
  verifyNotificationAuditChain
} from "./companion-notify.mjs";
import { COMPANION_PWA_ASSETS } from "./companion-pwa.mjs";
import { allowedHosts, authenticate, hostAllowed, sendJson } from "./companion-webhook/http-helpers.mjs";
import { handleAuthenticatedRoute } from "./companion-webhook/routes.mjs";
import {
  DEFAULT_MAX_SSE_CLIENTS,
  DEFAULT_SSE_HEARTBEAT_MS,
  DEFAULT_SSE_POLL_MS,
  createSseHub
} from "./companion-webhook/sse.mjs";

export {
  EVENT_SEVERITIES,
  SEVERITY_RANK,
  evaluateSubscriptionRoute,
  inferEventSeverity,
  queryNotificationAudit,
  redactTargetUrl,
  verifyNotificationAuditChain
};

/**
 * Start the webhook listener. Resolves with { server, port, host, close, queryAudit, ... }.
 */
export function startCompanionWebhook({
  store,
  credential,
  port = 0,
  host = "127.0.0.1",
  logger = null,
  extraHosts = [],
  servePwa = true,
  projectRoot = process.cwd(),
  traceDir = ".equaxis/runtime",
  maxSseClients = DEFAULT_MAX_SSE_CLIENTS,
  sseHeartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
  ssePollMs = DEFAULT_SSE_POLL_MS,
  notifier = null,
  notifyRouting = null,
  auditFile = null,
  fetchImpl = null,
  notifyEnv = null
}) {
  if (!store) throw new Error("startCompanionWebhook: store is required");
  if (!credential) throw new Error("startCompanionWebhook: credential is required");
  const log = (...args) => logger?.(...args);
  const pwaAssets = servePwa ? COMPANION_PWA_ASSETS : null;
  const activeNotifier = notifier ?? createNotifier({
    store,
    fetchImpl: fetchImpl ?? globalThis.fetch,
    env: notifyEnv ?? {},
    routing: notifyRouting,
    auditFile,
    logger: log
  });
  const queryAudit = (filter = {}) => (
    typeof activeNotifier.queryAudit === "function"
      ? activeNotifier.queryAudit(filter)
      : queryNotificationAudit(auditFile ?? store, filter)
  );
  const verifyAuditChain = () => (
    typeof activeNotifier.verifyAuditChain === "function"
      ? activeNotifier.verifyAuditChain()
      : { valid: true, count: 0, brokenIndex: null, reason: null }
  );
  const getRouting = () => (typeof activeNotifier.getRouting === "function" ? activeNotifier.getRouting() : null);
  const setRouting = (next, opts) => (typeof activeNotifier.setRouting === "function" ? activeNotifier.setRouting(next, opts) : null);

  const sseHub = createSseHub({
    store,
    projectRoot,
    traceDir,
    maxSseClients,
    sseHeartbeatMs,
    ssePollMs
  });

  const server = http.createServer(async (req, res) => {
    try {
      const allowed = allowedHosts(server.address()?.port ?? port, extraHosts);

      if (req.headers.origin) {
        let originHost = null;
        try {
          originHost = new URL(req.headers.origin).host.toLowerCase();
        } catch {
          originHost = null;
        }
        if (!originHost || !hostAllowed(allowed, originHost)) {
          return sendJson(res, 403, { error: "cross-origin request is not accepted on this listener" });
        }
      }
      if (req.headers.host && !hostAllowed(allowed, req.headers.host)) {
        return sendJson(res, 403, { error: "unexpected Host header" });
      }

      const rawReqUrl = String(req.url ?? "/");
      if (!rawReqUrl.startsWith("/")) {
        return sendJson(res, 400, { error: "invalid request path" });
      }
      let url;
      try {
        url = new URL(rawReqUrl, "http://127.0.0.1");
      } catch {
        return sendJson(res, 400, { error: "invalid request URL" });
      }

      if (req.method === "GET" && url.pathname === "/healthz") {
        return sendJson(res, 200, { ok: true });
      }

      if (pwaAssets && req.method === "GET") {
        const asset = pwaAssets[url.pathname];
        if (asset) {
          res.writeHead(200, {
            "content-type": asset.contentType,
            "content-length": Buffer.byteLength(asset.body),
            "x-content-type-options": "nosniff",
            ...(asset.noStore ? { "cache-control": "no-store" } : {})
          });
          return res.end(asset.body);
        }
      }

      const auth = authenticate(req, credential, store);
      if (!auth.ok) {
        return sendJson(res, 401, { error: "missing or invalid bearer credential" });
      }

      return await handleAuthenticatedRoute(req, res, url, auth, {
        store,
        projectRoot,
        traceDir,
        log,
        sseHub,
        notifier: activeNotifier,
        queryAudit,
        verifyAuditChain,
        getRouting,
        setRouting
      });
    } catch (error) {
      if (res.headersSent || res.writableEnded) {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // catch-ok: 响应头已发送或连接已关闭后兜底结束流失败可忽略
        }
        return;
      }
      if (error?.statusCode === 413) {
        sendJson(res, 413, { error: "request body too large" }, { connection: "close" });
        res.once("finish", () => {
          if (!req.complete) {
            const sock = req.socket;
            if (sock && !sock.destroyed) {
              const closeTimer = setTimeout(() => {
                if (!sock.destroyed) sock.destroy();
              }, 100);
              sock.once("close", () => clearTimeout(closeTimer));
              try {
                sock.end();
              } catch {
                // catch-ok: 响应写完后半关闭连接失败时交由 closeTimer 兜底销毁
              }
            }
          }
        });
        return res;
      }
      log?.(`companion webhook: ${error?.message ?? error}`);
      return sendJson(res, 500, { error: "internal error" });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        host: address?.address ?? host,
        port: address?.port ?? port,
        notifier: activeNotifier,
        queryAudit,
        verifyAuditChain,
        getRouting,
        setRouting,
        close: () => {
          sseHub.closeAll();
          return new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          });
        }
      });
    });
  });
}
