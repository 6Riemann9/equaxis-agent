import http from "node:http";
import { COMPANION_PWA_ASSETS } from "./companion-pwa.mjs";
import { allowedHosts, authenticate, hostAllowed, sendJson } from "./companion-webhook/http-helpers.mjs";
import { handleAuthenticatedRoute } from "./companion-webhook/routes.mjs";
import {
  DEFAULT_MAX_SSE_CLIENTS,
  DEFAULT_SSE_HEARTBEAT_MS,
  DEFAULT_SSE_POLL_MS,
  createSseHub
} from "./companion-webhook/sse.mjs";

/**
 * Start the webhook listener. Resolves with { server, port, host, close }.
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
  traceDir = ".pi/runtime",
  maxSseClients = DEFAULT_MAX_SSE_CLIENTS,
  sseHeartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
  ssePollMs = DEFAULT_SSE_POLL_MS
}) {
  if (!store) throw new Error("startCompanionWebhook: store is required");
  if (!credential) throw new Error("startCompanionWebhook: credential is required");
  const log = (...args) => logger?.(...args);
  const pwaAssets = servePwa ? COMPANION_PWA_ASSETS : null;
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
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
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
        sseHub
      });
    } catch (error) {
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
