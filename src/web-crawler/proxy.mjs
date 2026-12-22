import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { assertSafeUrlSyntaxAndHost } from "./ssrf.mjs";

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function matchesNoProxyRule(targetUrl, rule) {
  const trimmed = String(rule ?? "").trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const targetHost = targetUrl.hostname.toLowerCase().replace(/\.+$/, "");
  const targetPort = targetUrl.port || (targetUrl.protocol === "https:" ? "443" : "80");

  let ruleHost = trimmed;
  let rulePort = "";
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && !trimmed.includes("]")) {
    ruleHost = trimmed.slice(0, colonIdx);
    rulePort = trimmed.slice(colonIdx + 1);
  }
  if (rulePort && rulePort !== targetPort) return false;

  const bareRule = ruleHost.replace(/^\.+/, "");
  if (!bareRule) return false;
  return targetHost === bareRule || targetHost.endsWith(`.${bareRule}`);
}

function shouldBypassProxy(targetUrl, env = process.env) {
  const raw = env?.NO_PROXY ?? env?.no_proxy ?? "";
  if (!raw) return false;
  return String(raw)
    .split(",")
    .some((entry) => matchesNoProxyRule(targetUrl, entry));
}

function parseHttpProxyUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    // catch-ok: 环境变量包含格式错误的代理 URL 时安全回退为直连。
    return null;
  }
}

/**
 * 解析当前目标 URL 应使用的 HTTP/HTTPS 代理配置，遵循 NO_PROXY 例外列表。
 */
export function resolveProxyUrlForTarget(targetUrl, env = process.env, explicitProxyUrl = undefined) {
  const parsedTarget = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  if (explicitProxyUrl) {
    return explicitProxyUrl instanceof URL ? explicitProxyUrl : parseHttpProxyUrl(explicitProxyUrl);
  }
  if (!env || shouldBypassProxy(parsedTarget, env)) return null;

  const candidates =
    parsedTarget.protocol === "https:"
      ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const raw of candidates) {
    const parsed = parseHttpProxyUrl(raw);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * 代理请求前置校验：在交由上游代理转发前，依然严格拦截 localhost、内网/保留段直连 IP 与内嵌凭据 URL。
 */
export function assertSafeProxyTargetUrl(rawUrl, options = {}) {
  return assertSafeUrlSyntaxAndHost(rawUrl, options);
}

function formatAuthorityHostPort(host, port) {
  const bare = String(host ?? "").replace(/^\[(.*)\]$/, "$1");
  const formattedHost = bare.includes(":") ? `[${bare}]` : bare;
  return `${formattedHost}:${port}`;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username || "");
  const pass = decodeURIComponent(proxyUrl.password || "");
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function openConnectTunnel(targetHost, targetPort, proxyUrl, signal) {
  return new Promise((resolve, reject) => {
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === "https:" ? 443 : 80;
    const auth = proxyAuthHeader(proxyUrl);
    const authority = formatAuthorityHostPort(targetHost, targetPort);
    const headers = {
      host: authority,
      ...(auth ? { "proxy-authorization": auth } : {})
    };
    const reqFn = proxyUrl.protocol === "https:" ? https.request : http.request;
    let settled = false;

    const connectReq = reqFn({
      hostname: proxyUrl.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      connectReq.destroy();
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    connectReq.once("connect", (res, socket) => {
      cleanup();
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        settled = true;
        socket.destroy();
        reject(new Error(`Proxy CONNECT tunnel failed (${res.statusCode ?? "unknown"})`));
        return;
      }
      settled = true;
      resolve(socket);
    });

    connectReq.once("error", (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(err);
    });

    connectReq.end();
  });
}

function getAbortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "Request aborted"));
}

function openTlsOverConnectTunnel(targetHost, targetPort, proxyUrl, signal) {
  return openConnectTunnel(targetHost, targetPort, proxyUrl, signal).then(
    (rawSocket) =>
      new Promise((resolve, reject) => {
        const sniHost = targetHost.replace(/\.+$/, "");
        let settled = false;
        const tlsSocket = tls.connect({
          socket: rawSocket,
          ...(sniHost && !net.isIP(sniHost) ? { servername: sniHost } : {}),
          rejectUnauthorized: true
        });
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          tlsSocket.destroy();
          reject(getAbortReason(signal));
        };
        const onClose = () => {
          cleanup();
          if (settled) return;
          settled = true;
          reject(new Error("TLS tunnel closed before handshake completed"));
        };
        const cleanup = () => {
          if (signal) signal.removeEventListener("abort", onAbort);
          tlsSocket.removeListener("close", onClose);
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        tlsSocket.once("close", onClose);
        tlsSocket.once("secureConnect", () => {
          cleanup();
          if (settled) return;
          settled = true;
          resolve(tlsSocket);
        });
        tlsSocket.once("error", (err) => {
          cleanup();
          if (settled) return;
          settled = true;
          tlsSocket.destroy();
          reject(err);
        });
      })
  );
}

/**
 * 经由 HTTP/HTTPS 代理执行单跳请求；HTTPS 目标自动通过 HTTP CONNECT 隧道验证真实对端证书。
 */
export async function dispatchProxiedHop({
  targetUrl,
  proxyUrl,
  method,
  headers,
  body,
  signal,
  redirectMode,
  redirected,
  maxResponseBytes,
  createBodyStream,
  buildResponse,
  toHeaders
}) {
  if (signal?.aborted) throw getAbortReason(signal);

  const isHttpsTarget = targetUrl.protocol === "https:";
  const targetHostname = targetUrl.hostname.replace(/^\[(.*)\]$/, "$1");
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttpsTarget ? 443 : 80;

  let tunnelTlsSocket = null;
  if (isHttpsTarget) {
    tunnelTlsSocket = await openTlsOverConnectTunnel(targetHostname, targetPort, proxyUrl, signal);
    if (signal?.aborted) {
      tunnelTlsSocket.destroy();
      throw getAbortReason(signal);
    }
  }

  return await new Promise((resolve, reject) => {
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === "https:" ? 443 : 80;
    const reqHeaders = { ...headers };
    let requestOptions;
    let requestFn;

    if (isHttpsTarget) {
      requestFn = https.request;
      const sniHost = targetHostname.replace(/\.+$/, "");
      requestOptions = {
        protocol: "https:",
        hostname: targetHostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers: reqHeaders,
        agent: false,
        createConnection: () => tunnelTlsSocket,
        ...(sniHost && !net.isIP(sniHost) ? { servername: sniHost } : {}),
        rejectUnauthorized: true
      };
    } else {
      requestFn = proxyUrl.protocol === "https:" ? https.request : http.request;
      const auth = proxyAuthHeader(proxyUrl);
      if (auth && !("proxy-authorization" in reqHeaders)) {
        reqHeaders["proxy-authorization"] = auth;
      }
      requestOptions = {
        hostname: proxyUrl.hostname.replace(/^\[(.*)\]$/, "$1"),
        port: proxyPort,
        path: targetUrl.href,
        method,
        headers: reqHeaders,
        agent: false
      };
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
      } else if (tunnelTlsSocket && !tunnelTlsSocket.destroyed) {
        tunnelTlsSocket.destroy();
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
        const resHeaders = toHeaders(res);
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
            response: buildResponse({
              status,
              statusText: res.statusMessage ?? "",
              headers: resHeaders,
              url: targetUrl.href,
              redirected,
              body: null,
              streamState: { truncated: false }
            })
          });
          return;
        }

        const streamState = { truncated: false };
        const bodyStream = createBodyStream({
          req,
          res,
          contentEncoding: resHeaders.get("content-encoding"),
          signal,
          maxResponseBytes,
          streamState
        });

        resolve({
          kind: "response",
          response: buildResponse({
            status,
            statusText: res.statusMessage ?? "",
            headers: resHeaders,
            url: targetUrl.href,
            redirected,
            body: bodyStream,
            streamState
          })
        });
      });
    } catch (err) {
      settledBeforeResponse = true;
      if (signal) signal.removeEventListener("abort", onAbortBeforeResponse);
      if (tunnelTlsSocket && !tunnelTlsSocket.destroyed) tunnelTlsSocket.destroy();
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
