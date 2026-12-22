import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  canonicalIpv6Key,
  isLoopbackHost,
  isLoopbackIp,
  isPrivateOrReservedIp,
  isTunFakeIp
} from "./ip-policy.mjs";

export { isLoopbackHost, isLoopbackIp, isPrivateOrReservedIp, isTunFakeIp };

const DEFAULT_MAX_DENIALS = 50;

/**
 * 规范化 TUN Fake-IP (198.18.0.0/15) 放行策略，统一兼容 boolean / "dns" / "off" / "all" / "1" / "0"。
 */
export function normalizeTunFakeIpMode(raw) {
  if (raw === true) return true;
  if (raw === false || raw === undefined || raw === null || raw === "") return false;
  const s = String(raw).trim().toLowerCase();
  if (s === "dns") return "dns";
  if (s === "all" || s === "1" || s === "true") return true;
  return false;
}

/**
 * 解析并规范化主机名与端口，剔除尾点、方括号与大小写差异。
 */
export function parseHostPort(rawTarget, defaultPort = 443) {
  const input = String(rawTarget ?? "").trim();
  if (!input || /[\s\0\r\n]/.test(input)) return null;

  let host = input;
  let port = defaultPort;

  if (input.startsWith("[")) {
    const closeIdx = input.indexOf("]");
    if (closeIdx === -1) return null;
    host = input.slice(1, closeIdx);
    const rest = input.slice(closeIdx + 1);
    if (rest.startsWith(":")) {
      const parsedPort = Number(rest.slice(1));
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
    } else if (rest.length > 0) {
      return null;
    }
  } else {
    const colonCount = (input.match(/:/g) ?? []).length;
    if (colonCount === 1) {
      const idx = input.lastIndexOf(":");
      const parsedPort = Number(input.slice(idx + 1));
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      host = input.slice(0, idx);
      port = parsedPort;
    }
  }

  host = host.replace(/\.+$/, "").toLowerCase();
  if (!host) return null;
  return { host, port };
}

/**
 * 匹配白名单规则（精确域名、host:port、[ipv6]:port、*.example.com 通配子域）。
 */
export function matchAllowedHost(host, port, allowedHosts = []) {
  const cleanHost = String(host ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!cleanHost || !Array.isArray(allowedHosts) || allowedHosts.length === 0) {
    return false;
  }
  const targetPort = Number(port);
  const cleanHostV6 = canonicalIpv6Key(cleanHost);

  for (const rawPattern of allowedHosts) {
    const pattern = String(rawPattern ?? "").trim().toLowerCase().replace(/\.+$/, "");
    if (!pattern) continue;
    if (pattern === "*") return true;

    let patHost = pattern;
    let patPort = null;
    if (pattern.startsWith("[")) {
      const closeIdx = pattern.indexOf("]");
      if (closeIdx === -1) continue;
      patHost = pattern.slice(1, closeIdx);
      const rest = pattern.slice(closeIdx + 1);
      if (rest.startsWith(":")) {
        const maybePort = Number(rest.slice(1));
        if (!Number.isInteger(maybePort) || maybePort < 1 || maybePort > 65535) continue;
        patPort = maybePort;
      } else if (rest.length > 0) {
        continue;
      }
    } else if ((pattern.match(/:/g) ?? []).length === 1) {
      const idx = pattern.lastIndexOf(":");
      const maybePort = Number(pattern.slice(idx + 1));
      if (Number.isInteger(maybePort) && maybePort >= 1 && maybePort <= 65535) {
        patHost = pattern.slice(0, idx);
        patPort = maybePort;
      }
    }

    patHost = patHost.replace(/\.+$/, "");
    if (patPort !== null && patPort !== targetPort) {
      continue;
    }

    if (patHost.startsWith("*.")) {
      const suffix = patHost.slice(2);
      if (suffix && cleanHost.endsWith(`.${suffix}`) && cleanHost.length > suffix.length + 1) {
        return true;
      }
      continue;
    }

    if (cleanHost === patHost) {
      return true;
    }
    if (cleanHostV6) {
      const patV6 = canonicalIpv6Key(patHost);
      if (patV6 && patV6 === cleanHostV6) return true;
    }
  }
  return false;
}

/**
 * 解析目标域名并校验网络策略与 SSRF（DNS Pinning 防 Rebinding）。
 */
export async function resolveAndValidateTarget(
  host,
  port,
  {
    policy = "allowlist",
    allowedHosts = [],
    allowLoopback = false,
    allowTunFakeIp = false,
    lookupImpl = dns.lookup
  } = {}
) {
  const cleanHost = String(host ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!cleanHost) {
    return { allowed: false, code: "HOST_NOT_ALLOWED", reason: "Empty target host" };
  }

  if (policy === "none") {
    return {
      allowed: false,
      code: "NETWORK_NONE",
      reason: `Outbound access to ${cleanHost}:${port} blocked by network=none`
    };
  }

  const loopbackExplicit = policy === "loopback" || policy === "full" || allowLoopback === true;
  const explicitlyAllowedByHostList = matchAllowedHost(cleanHost, port, allowedHosts);

  if (policy === "loopback") {
    if (!isLoopbackHost(cleanHost) && !explicitlyAllowedByHostList) {
      return {
        allowed: false,
        code: "HOST_NOT_ALLOWED",
        reason: `Host ${cleanHost}:${port} blocked by network=loopback`
      };
    }
  } else if (policy === "allowlist") {
    if (!explicitlyAllowedByHostList) {
      return {
        allowed: false,
        code: "HOST_NOT_ALLOWED",
        reason: `Host ${cleanHost}:${port} is not in sandbox allowedHosts`
      };
    }
  }

  // 解析全部 IP（若本身是 IP 字面量则无需 DNS 查询）
  let records;
  const ipVer = net.isIP(cleanHost);
  if (ipVer === 4 || ipVer === 6) {
    records = [{ address: cleanHost, family: ipVer }];
  } else {
    try {
      const looked = await lookupImpl(cleanHost, { all: true });
      records = Array.isArray(looked) ? looked : [looked];
    } catch (err) {
      return {
        allowed: false,
        code: "DNS_FAILED",
        reason: `DNS lookup failed for ${cleanHost}: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  if (!records || records.length === 0) {
    return { allowed: false, code: "DNS_FAILED", reason: `No DNS records for ${cleanHost}` };
  }

  const normalizedFakeIpMode = normalizeTunFakeIpMode(allowTunFakeIp);
  const allowFakeIpResolution =
    normalizedFakeIpMode === true || (normalizedFakeIpMode === "dns" && ipVer === 0 && cleanHost.includes("."));

  for (const rec of records) {
    const addr = String(rec?.address ?? "").trim();
    if (!addr) continue;
    const isLoop = isLoopbackIp(addr);
    if (policy === "loopback" && !explicitlyAllowedByHostList && !isLoop) {
      return {
        allowed: false,
        code: "HOST_NOT_ALLOWED",
        reason: `Host ${cleanHost}:${port} resolved to non-loopback IP ${addr} under network=loopback`,
        resolvedIp: addr
      };
    }
    if (isLoop && loopbackExplicit) {
      continue;
    }
    if (isTunFakeIp(addr)) {
      if (allowFakeIpResolution) {
        continue;
      }
      return {
        allowed: false,
        code: "TUN_FAKE_IP_BLOCKED",
        reason: `Blocked connection via local proxy TUN Fake-IP ${addr} (${cleanHost}:${port}, RFC 2544 198.18.0.0/15); enable allowTunFakeIp or bypass Fake-IP DNS (distinct from private/metadata SSRF)`,
        resolvedIp: addr,
        fakeIp: true
      };
    }
    if (isPrivateOrReservedIp(addr, { allowTunFakeIp: true })) {
      return {
        allowed: false,
        code: "PRIVATE_IP_BLOCKED",
        reason: `Blocked connection to private/reserved/metadata IP ${addr} (${cleanHost}:${port})`,
        resolvedIp: addr
      };
    }
  }

  const pinned = records[0];
  return {
    allowed: true,
    pinnedIp: pinned.address,
    pinnedFamily: pinned.family || (net.isIP(pinned.address) || 4)
  };
}

/**
 * 构造注入受控子进程（或容器）的标准代理环境变量。
 */
export function buildProxyEnv(proxyUrl, { containerHost = false, allowLoopback = false } = {}) {
  const effectiveUrl = containerHost
    ? String(proxyUrl).replace("://127.0.0.1:", "://host.docker.internal:")
    : String(proxyUrl);
  // 仅当网络策略显式放行 loopback 时才豁免 localhost/127.0.0.1/::1，默认强制经过滤代理以防 SSRF 绕过
  const noProxy = allowLoopback === true ? "localhost,127.0.0.1,::1" : "";
  return {
    HTTP_PROXY: effectiveUrl,
    HTTPS_PROXY: effectiveUrl,
    ALL_PROXY: effectiveUrl,
    http_proxy: effectiveUrl,
    https_proxy: effectiveUrl,
    all_proxy: effectiveUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    EQUAXIS_SANDBOX_PROXY: "1"
  };
}

/**
 * 创建纯 Node 宿主机侧本地 HTTP / HTTPS CONNECT 域白名单过滤代理。
 */
export function createNetworkFilterProxy({
  allowedHosts = [],
  policy = "allowlist",
  allowLoopback = false,
  allowTunFakeIp = false,
  maxDenialHistory = DEFAULT_MAX_DENIALS,
  lookupImpl = dns.lookup
} = {}) {
  let currentPolicy = String(policy || "allowlist");
  let currentAllowedHosts = [...new Set(allowedHosts.map((h) => String(h).trim()).filter(Boolean))];
  let currentAllowLoopback = Boolean(allowLoopback);
  let currentAllowTunFakeIp = normalizeTunFakeIpMode(allowTunFakeIp);
  const denials = [];
  let nextDenialId = 0;
  const activeSockets = new Set();

  let server = null;
  let boundPort = null;

  function recordDenial(entry) {
    nextDenialId += 1;
    denials.push({
      id: nextDenialId,
      timestampMs: Date.now(),
      timestamp: new Date().toISOString(),
      ...entry
    });
    if (denials.length > maxDenialHistory) {
      denials.splice(0, denials.length - maxDenialHistory);
    }
  }

  function trackSocket(sock) {
    activeSockets.add(sock);
    sock.once("close", () => activeSockets.delete(sock));
  }

  function rejectConnect(clientSocket, verdict, host, port) {
    recordDenial({
      method: "CONNECT",
      host,
      port,
      target: `${host}:${port}`,
      code: verdict.code,
      reason: verdict.reason,
      ...(verdict.resolvedIp ? { resolvedIp: verdict.resolvedIp } : {}),
      ...(verdict.fakeIp ? { fakeIp: true } : {})
    });
    try {
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nX-Equaxis-Sandbox-Deny: ${verdict.code}\r\nConnection: close\r\n\r\n${verdict.reason}\n`
      );
    } catch {
      clientSocket.destroy();
    }
  }

  async function handleConnect(req, clientSocket, head) {
    trackSocket(clientSocket);
    let upstream = null;
    const cleanupPair = () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    // 立即在入口绑定 clientSocket error 监听，防止异步 DNS/拒绝响应窗口期遇到 TCP RST 抛出未捕获异常崩溃宿主进程
    clientSocket.once("error", cleanupPair);

    const parsed = parseHostPort(req.url, 443);
    if (!parsed) {
      if (!clientSocket.destroyed && clientSocket.writable) {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      }
      return;
    }

    const verdict = await resolveAndValidateTarget(parsed.host, parsed.port, {
      policy: currentPolicy,
      allowedHosts: currentAllowedHosts,
      allowLoopback: currentAllowLoopback,
      allowTunFakeIp: currentAllowTunFakeIp,
      lookupImpl
    });

    if (clientSocket.destroyed) {
      return;
    }
    if (!verdict.allowed) {
      rejectConnect(clientSocket, verdict, parsed.host, parsed.port);
      return;
    }

    upstream = net.connect({
      host: verdict.pinnedIp,
      port: parsed.port,
      family: verdict.pinnedFamily
    });
    trackSocket(upstream);

    upstream.once("connect", () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: Equaxis-Sandbox-Proxy\r\n\r\n");
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.once("error", () => {
      try {
        if (!clientSocket.writableEnded) {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        }
      } catch {
        // catch-ok: 客户端 socket 可能已提前关闭，尽力回写 502 即可
      }
      cleanupPair();
    });
  }

  async function handleHttpRequest(req, res) {
    if (req.socket) trackSocket(req.socket);
    let urlObj;
    try {
      urlObj = new URL(req.url);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad proxy request URL");
      return;
    }

    if (urlObj.protocol !== "http:") {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Unsupported protocol for plain HTTP proxy (use CONNECT for HTTPS)");
      return;
    }

    const host = urlObj.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    const port = urlObj.port ? Number(urlObj.port) : 80;

    const verdict = await resolveAndValidateTarget(host, port, {
      policy: currentPolicy,
      allowedHosts: currentAllowedHosts,
      allowLoopback: currentAllowLoopback,
      allowTunFakeIp: currentAllowTunFakeIp,
      lookupImpl
    });

    if (req.destroyed || res.destroyed) {
      return;
    }

    if (!verdict.allowed) {
      recordDenial({
        method: req.method || "GET",
        host,
        port,
        target: `${host}:${port}`,
        url: req.url,
        code: verdict.code,
        reason: verdict.reason,
        ...(verdict.resolvedIp ? { resolvedIp: verdict.resolvedIp } : {}),
        ...(verdict.fakeIp ? { fakeIp: true } : {})
      });
      res.writeHead(403, {
        "Content-Type": "application/json",
        "X-Equaxis-Sandbox-Deny": verdict.code
      });
      res.end(JSON.stringify({ error: verdict.reason, code: verdict.code, target: `${host}:${port}` }));
      return;
    }

    const forwardHeaders = { ...req.headers };
    delete forwardHeaders["proxy-connection"];
    delete forwardHeaders["proxy-authenticate"];
    delete forwardHeaders["proxy-authorization"];
    forwardHeaders.host = urlObj.host;

    const upstreamReq = http.request(
      {
        host: verdict.pinnedIp,
        port,
        family: verdict.pinnedFamily,
        method: req.method,
        path: `${urlObj.pathname}${urlObj.search}`,
        headers: forwardHeaders
      },
      (upstreamRes) => {
        upstreamRes.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain" });
            res.end("Upstream response error");
          } else if (!res.destroyed) {
            res.destroy();
          }
        });
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );

    res.once("close", () => {
      if (!res.writableEnded && !upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    });

    upstreamReq.on("error", (err) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
      }
      res.end(`Upstream proxy error: ${err instanceof Error ? err.message : String(err)}`);
    });

    req.pipe(upstreamReq);
  }

  return {
    get running() {
      return Boolean(server && boundPort !== null);
    },
    get port() {
      return boundPort;
    },
    get url() {
      return boundPort !== null ? `http://127.0.0.1:${boundPort}` : null;
    },

    async start() {
      if (server && boundPort !== null) {
        return { host: "127.0.0.1", port: boundPort, url: `http://127.0.0.1:${boundPort}` };
      }
      server = http.createServer((req, res) => {
        void handleHttpRequest(req, res);
      });
      server.on("connect", (req, socket, head) => {
        void handleConnect(req, socket, head);
      });

      await new Promise((resolve, reject) => {
        const onErr = (err) => reject(err);
        server.once("error", onErr);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", onErr);
          const addr = server.address();
          boundPort = typeof addr === "object" && addr ? addr.port : null;
          resolve();
        });
      });

      return { host: "127.0.0.1", port: boundPort, url: `http://127.0.0.1:${boundPort}` };
    },

    updatePolicy({
      policy: nextPolicy,
      allowedHosts: nextHosts,
      allowLoopback: nextLoop,
      allowTunFakeIp: nextTunFakeIp
    } = {}) {
      if (typeof nextPolicy === "string" && nextPolicy.trim()) {
        currentPolicy = nextPolicy.trim();
      }
      if (Array.isArray(nextHosts)) {
        currentAllowedHosts = [...new Set(nextHosts.map((h) => String(h).trim()).filter(Boolean))];
      }
      if (typeof nextLoop === "boolean") {
        currentAllowLoopback = nextLoop;
      }
      if (nextTunFakeIp !== undefined) {
        currentAllowTunFakeIp = normalizeTunFakeIpMode(nextTunFakeIp);
      }
    },

    allowHost(hostPattern) {
      const clean = String(hostPattern ?? "").trim();
      if (clean && !currentAllowedHosts.includes(clean)) {
        currentAllowedHosts.push(clean);
      }
    },

    snapshotPolicy() {
      return {
        policy: currentPolicy,
        allowedHosts: [...currentAllowedHosts],
        allowLoopback: currentAllowLoopback,
        allowTunFakeIp: currentAllowTunFakeIp
      };
    },

    get lastDenialId() {
      return nextDenialId;
    },

    getDenials({ sinceMs = 0, sinceId = 0 } = {}) {
      return denials
        .filter((item) => item.timestampMs >= sinceMs && (item.id ?? 0) > sinceId)
        .map((item) => ({ ...item }));
    },

    drainDenials({ sinceMs = 0, sinceId = 0 } = {}) {
      const matched = [];
      for (let i = denials.length - 1; i >= 0; i -= 1) {
        if (denials[i].timestampMs >= sinceMs && (denials[i].id ?? 0) > sinceId) {
          matched.unshift(denials[i]);
          denials.splice(i, 1);
        }
      }
      return matched;
    },

    async close() {
      for (const sock of activeSockets) {
        try {
          sock.destroy();
        } catch {
          // catch-ok: 关闭代理时尽力销毁残留连接 socket
        }
      }
      activeSockets.clear();
      if (!server) {
        boundPort = null;
        return;
      }
      const closing = server;
      server = null;
      boundPort = null;
      await new Promise((resolve) => {
        closing.close(() => resolve());
      });
    }
  };
}

/**
 * 启动宿主机侧受限权限（0o600）Unix Domain Socket 过滤代理桥接，
 * 复用现有域名白名单/DNS Pinning 代理，供 Linux `--unshare-net` 命名空间内仅通过单一 UDS 通道访问外部网络。
 */
export async function startUnixSocketProxyBridge(options = {}) {
  const ownsProxy = !options.proxy;
  const targetProxy =
    options.proxy ??
    createNetworkFilterProxy({
      allowedHosts: options.allowedHosts,
      policy: options.policy ?? "allowlist",
      allowLoopback: Boolean(options.allowLoopback),
      allowTunFakeIp: normalizeTunFakeIpMode(options.allowTunFakeIp),
      maxDenialHistory: options.maxDenialHistory ?? DEFAULT_MAX_DENIALS,
      lookupImpl: options.lookupImpl ?? dns.lookup
    });

  let ownsDir = false;
  let socketDir = null;
  let socketPath = typeof options.socketPath === "string" ? options.socketPath.trim() : "";
  const isNamedPipe = socketPath.startsWith("\\\\.\\pipe\\");

  try {
    if (!targetProxy.running) {
      await targetProxy.start();
    }
    const proxyPort = targetProxy.port;
    if (!Number.isInteger(proxyPort) || proxyPort <= 0 || proxyPort > 65535) {
      throw new Error("startUnixSocketProxyBridge: target proxy did not bind a valid local port");
    }

    if (!socketPath) {
      if (process.platform === "win32") {
        throw new Error("startUnixSocketProxyBridge: Unix domain socket files are unsupported on win32");
      }
      const prefix = String(options.tempDirPrefix ?? "eqx-netns-");
      let baseTmp = os.tmpdir();
      // Linux sun_path 长度上限为 108 字节；若自定义 TMPDIR 过长则回退标准 /tmp
      if (Buffer.byteLength(path.join(baseTmp, `${prefix}123456`, "p.sock")) > 100 && fs.existsSync("/tmp")) {
        baseTmp = "/tmp";
      }
      socketDir = fs.mkdtempSync(path.join(baseTmp, prefix));
      fs.chmodSync(socketDir, 0o700);
      ownsDir = true;
      socketPath = path.join(socketDir, "p.sock");
    } else if (!isNamedPipe) {
      const parentDir = path.dirname(socketPath);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    }

    const activeBridgeSockets = new Set();
    const trackBridgeSocket = (sock) => {
      activeBridgeSockets.add(sock);
      sock.once("close", () => activeBridgeSockets.delete(sock));
    };

    let udsServer = net.createServer((clientSocket) => {
      trackBridgeSocket(clientSocket);
      const upstream = net.connect({ host: "127.0.0.1", port: proxyPort });
      trackBridgeSocket(upstream);

      const destroyPair = () => {
        if (!upstream.destroyed) upstream.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      };

      clientSocket.once("error", destroyPair);
      upstream.once("error", destroyPair);

      upstream.once("connect", () => {
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      udsServer.once("error", onError);
      udsServer.listen(socketPath, () => {
        udsServer.removeListener("error", onError);
        try {
          if (!isNamedPipe) {
            fs.chmodSync(socketPath, 0o600);
          }
          resolve();
        } catch (err) {
          try {
            udsServer.close();
          } catch {
            // catch-ok: 启动失败回滚时尽力关闭 UDS 监听句柄
          }
          reject(err);
        }
      });
    });

    let closed = false;
    return {
      socketPath,
      hostSocketPath: socketPath,
      socketDir,
      mode: isNamedPipe ? null : 0o600,
      proxy: targetProxy,
      proxyPort,
      proxyUrl: targetProxy.url,
      ownsProxy,
      get running() {
        return !closed && Boolean(udsServer);
      },
      get lastDenialId() {
        return targetProxy.lastDenialId;
      },
      getDenials(opts) {
        return targetProxy.getDenials(opts);
      },
      drainDenials(opts) {
        return targetProxy.drainDenials(opts);
      },
      allowHost(hostPattern) {
        return targetProxy.allowHost(hostPattern);
      },
      updatePolicy(opts) {
        return targetProxy.updatePolicy(opts);
      },
      snapshotPolicy() {
        return targetProxy.snapshotPolicy();
      },
      async close() {
        if (closed) return;
        closed = true;
        for (const sock of activeBridgeSockets) {
          try {
            sock.destroy();
          } catch {
            // catch-ok: 关闭桥接服务时尽力销毁活动连接 socket
          }
        }
        activeBridgeSockets.clear();
        if (udsServer) {
          const closing = udsServer;
          udsServer = null;
          await new Promise((resolve) => {
            closing.close(() => resolve());
          });
        }
        if (ownsProxy) {
          await targetProxy.close();
        }
        if (!isNamedPipe && socketPath) {
          try {
            fs.rmSync(socketPath, { force: true });
          } catch {
            // catch-ok: 关闭时尽力移除本地 UDS socket 文件
          }
        }
        if (ownsDir && socketDir) {
          try {
            fs.rmSync(socketDir, { recursive: true, force: true });
          } catch {
            // catch-ok: 关闭时尽力清理临时 socket 目录
          }
        }
      }
    };
  } catch (err) {
    if (ownsProxy && targetProxy.running) {
      await targetProxy.close().catch(() => {});
    }
    if (!isNamedPipe && socketPath) {
      try {
        fs.rmSync(socketPath, { force: true });
      } catch {
        // catch-ok: 启动或收尾异常时尽力移除残留 UDS socket 文件
      }
    }
    if (ownsDir && socketDir) {
      try {
        fs.rmSync(socketDir, { recursive: true, force: true });
      } catch {
        // catch-ok: 启动或收尾异常时尽力移除临时 socket 目录
      }
    }
    throw err;
  }
}
