import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const VALID_BROWSER_MODES = new Set(["managed", "cdp", "disabled"]);
const MAX_BUFFER_ITEMS = 200;

export function defaultBrowserProfileDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".equaxis", "browser-profile");
}

export const DEFAULT_BROWSER_CONFIG = Object.freeze({
  mode: "managed",
  executablePath: "",
  cdpEndpoint: "http://127.0.0.1:9222",
  headless: false,
  persistProfile: true,
  profileDir: defaultBrowserProfileDir(),
  allowLocalhost: true,
  allowedDomains: Object.freeze([]),
  blockedDomains: Object.freeze([]),
  useSystemProxy: true,
  timeoutMs: 15000,
  viewportWidth: 1280,
  viewportHeight: 800
});

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizeHostname(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
}

export function isLoopbackHostname(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost")) return true;
  if (net.isIPv4(host) && host.startsWith("127.")) return true;
  return false;
}

/**
 * 校验并规范化域名匹配规则（支持精确域名与 `*.domain.tld` 通配）。
 */
export function validateDomainRule(rawRule) {
  if (typeof rawRule !== "string" || rawRule.includes("\0")) {
    throw new Error("Domain rule must be a string without null bytes");
  }
  const trimmed = rawRule.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed) {
    throw new Error("Domain rule cannot be empty");
  }
  if (/[\s/?#@\\:]/.test(trimmed) && !trimmed.startsWith("[")) {
    throw new Error(`Invalid domain rule "${rawRule}" (must be host or *.domain without scheme/path/port)`);
  }
  if (trimmed === "*" || trimmed === "*.") {
    throw new Error(`Domain rule "${rawRule}" is too broad`);
  }
  const hostPart = trimmed.startsWith("*.") ? trimmed.slice(2) : trimmed;
  if (!hostPart || hostPart.includes("*")) {
    throw new Error(`Invalid wildcard in domain rule "${rawRule}"`);
  }
  const cleanHost = normalizeHostname(hostPart);
  if (!/^[a-z0-9.-]+$/.test(cleanHost) && !net.isIP(cleanHost)) {
    throw new Error(`Invalid characters in domain rule "${rawRule}"`);
  }
  return trimmed.startsWith("*.") ? `*.${cleanHost}` : cleanHost;
}

export function domainMatchesRule(hostname, rawRule) {
  const host = normalizeHostname(hostname);
  const rule = String(rawRule ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!host || !rule) return false;
  if (rule.startsWith("*.")) {
    const suffix = normalizeHostname(rule.slice(2));
    return Boolean(suffix) && (host === suffix || host.endsWith(`.${suffix}`));
  }
  return host === normalizeHostname(rule);
}

/**
 * 按浏览器安全策略校验目标 URL：仅允许 HTTP/HTTPS，拦截凭据与黑名单/白名单违规访问。
 */
export function validateBrowserUrl(rawUrl, policy = {}) {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new Error("Browser URL must be a clean non-empty HTTP/HTTPS URL");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid browser URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported browser URL protocol "${parsed.protocol}" (only http/https allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Browser URLs containing embedded credentials are blocked");
  }

  const host = normalizeHostname(parsed.hostname);
  const blockedDomains = Array.isArray(policy.blockedDomains) ? policy.blockedDomains : [];
  for (const rule of blockedDomains) {
    if (domainMatchesRule(host, rule)) {
      throw new Error(`URL blocked by blockedDomains policy (${rule}): ${parsed.hostname}`);
    }
  }

  if (isLoopbackHostname(host)) {
    if (policy.allowLocalhost === false) {
      throw new Error(`Loopback / localhost navigation is disabled by browser policy: ${parsed.hostname}`);
    }
    return parsed.toString();
  }

  const allowedDomains = Array.isArray(policy.allowedDomains)
    ? policy.allowedDomains.map((d) => String(d).trim()).filter(Boolean)
    : [];
  if (allowedDomains.length > 0) {
    const allowed = allowedDomains.some((rule) => domainMatchesRule(host, rule));
    if (!allowed) {
      throw new Error(`Domain "${parsed.hostname}" is not permitted by browser allowedDomains allowlist`);
    }
  }

  return parsed.toString();
}

/**
 * 强校验 CDP 端点，仅允许本机 loopback 地址（防连接远程未授权浏览器调试端口）。
 */
export function validateCdpEndpoint(rawEndpoint) {
  const raw = typeof rawEndpoint === "string" ? rawEndpoint.trim() : "";
  if (!raw || /[\s\0]/.test(raw)) {
    throw new Error("CDP endpoint cannot be empty or contain whitespace");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid CDP endpoint URL: ${raw}`);
  }
  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:" &&
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:"
  ) {
    throw new Error(`Unsupported CDP protocol "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("CDP endpoint cannot contain embedded credentials");
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error(`CDP endpoint must bind to loopback (127.0.0.1 / localhost / ::1), got "${parsed.hostname}"`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function toHttpOriginFromCdp(cdpEndpoint) {
  const parsed = new URL(validateCdpEndpoint(cdpEndpoint));
  const proto = parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https:" : "http:";
  return `${proto}//${parsed.host}`;
}

export function sanitizeBrowserConfig(raw = {}, base = DEFAULT_BROWSER_CONFIG) {
  const mode = VALID_BROWSER_MODES.has(raw.mode) ? raw.mode : base.mode;
  let cdpEndpoint = base.cdpEndpoint;
  if (typeof raw.cdpEndpoint === "string" && raw.cdpEndpoint.trim()) {
    cdpEndpoint = validateCdpEndpoint(raw.cdpEndpoint);
  }
  const executablePath =
    typeof raw.executablePath === "string" && !raw.executablePath.includes("\0")
      ? raw.executablePath.trim().slice(0, 512)
      : base.executablePath;

  const allowedDomains = Array.isArray(raw.allowedDomains)
    ? [...new Set(raw.allowedDomains.map((r) => validateDomainRule(String(r))))]
    : [...base.allowedDomains];
  const blockedDomains = Array.isArray(raw.blockedDomains)
    ? [...new Set(raw.blockedDomains.map((r) => validateDomainRule(String(r))))]
    : [...base.blockedDomains];

  let profileDir = base.profileDir;
  if (typeof raw.profileDir === "string" && raw.profileDir.trim() && !raw.profileDir.includes("\0")) {
    profileDir = path.resolve(raw.profileDir.trim().slice(0, 512));
  }

  return {
    mode,
    executablePath,
    cdpEndpoint,
    headless: typeof raw.headless === "boolean" ? raw.headless : base.headless,
    persistProfile: typeof raw.persistProfile === "boolean" ? raw.persistProfile : base.persistProfile,
    profileDir,
    allowLocalhost: typeof raw.allowLocalhost === "boolean" ? raw.allowLocalhost : base.allowLocalhost,
    allowedDomains,
    blockedDomains,
    useSystemProxy: typeof raw.useSystemProxy === "boolean" ? raw.useSystemProxy : base.useSystemProxy,
    timeoutMs: clampInt(raw.timeoutMs, 3000, 120000, base.timeoutMs),
    viewportWidth: clampInt(raw.viewportWidth, 320, 3840, base.viewportWidth),
    viewportHeight: clampInt(raw.viewportHeight, 240, 2160, base.viewportHeight)
  };
}

/**
 * 探测本机常见 Chromium 内核浏览器（Chrome / Edge / Brave / Chromium）可执行路径。
 */
export function detectLocalBrowsers(options = {}) {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? fs.existsSync;

  const candidates = [];
  if (platform === "win32") {
    const bases = [
      env.LOCALAPPDATA,
      env.ProgramFiles,
      env["ProgramFiles(x86)"]
    ].filter((v) => typeof v === "string" && v.trim().length > 0);
    const rels = [
      { id: "chrome", name: "Google Chrome", channel: "stable", rel: ["Google", "Chrome", "Application", "chrome.exe"] },
      { id: "chrome-beta", name: "Google Chrome Beta", channel: "beta", rel: ["Google", "Chrome Beta", "Application", "chrome.exe"] },
      { id: "chrome-canary", name: "Google Chrome Canary", channel: "canary", rel: ["Google", "Chrome SxS", "Application", "chrome.exe"] },
      { id: "edge", name: "Microsoft Edge", channel: "stable", rel: ["Microsoft", "Edge", "Application", "msedge.exe"] },
      { id: "edge-beta", name: "Microsoft Edge Beta", channel: "beta", rel: ["Microsoft", "Edge Beta", "Application", "msedge.exe"] },
      { id: "brave", name: "Brave Browser", channel: "stable", rel: ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"] },
      { id: "chromium", name: "Chromium", channel: "stable", rel: ["Chromium", "Application", "chrome.exe"] }
    ];
    for (const base of bases) {
      for (const spec of rels) {
        candidates.push({
          id: spec.id,
          name: spec.name,
          channel: spec.channel,
          executablePath: pathApi.join(base, ...spec.rel)
        });
      }
    }
  } else if (platform === "darwin") {
    candidates.push(
      { id: "chrome", name: "Google Chrome", channel: "stable", executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      { id: "chrome-canary", name: "Google Chrome Canary", channel: "canary", executablePath: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary" },
      { id: "edge", name: "Microsoft Edge", channel: "stable", executablePath: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
      { id: "brave", name: "Brave Browser", channel: "stable", executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
      { id: "chromium", name: "Chromium", channel: "stable", executablePath: "/Applications/Chromium.app/Contents/MacOS/Chromium" }
    );
  } else {
    candidates.push(
      { id: "chrome", name: "Google Chrome", channel: "stable", executablePath: "/usr/bin/google-chrome" },
      { id: "chrome-stable", name: "Google Chrome Stable", channel: "stable", executablePath: "/usr/bin/google-chrome-stable" },
      { id: "chromium", name: "Chromium", channel: "stable", executablePath: "/usr/bin/chromium" },
      { id: "chromium-browser", name: "Chromium Browser", channel: "stable", executablePath: "/usr/bin/chromium-browser" },
      { id: "edge", name: "Microsoft Edge", channel: "stable", executablePath: "/usr/bin/microsoft-edge" },
      { id: "brave", name: "Brave Browser", channel: "stable", executablePath: "/usr/bin/brave-browser" },
      { id: "snap-chromium", name: "Chromium (Snap)", channel: "stable", executablePath: "/snap/bin/chromium" }
    );
  }

  const seenPaths = new Set();
  const found = [];
  for (const cand of candidates) {
    try {
      if (!exists(cand.executablePath)) continue;
      const resolved = pathApi.resolve(cand.executablePath);
      const key = platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      found.push({ ...cand, executablePath: resolved });
    } catch {
      // ignore unreadable candidate path
    }
  }
  return found;
}

async function fetchJsonWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测本机 CDP `/json/version` 与 `/json/list` 端点可用性。
 */
export async function probeCdpEndpoint(cdpEndpoint, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = clampInt(options.timeoutMs, 500, 60000, 5000);
  const startedAt = performance.now();

  let validated = String(cdpEndpoint ?? "");
  let httpOrigin;
  try {
    validated = validateCdpEndpoint(cdpEndpoint);
    httpOrigin = toHttpOriginFromCdp(validated);
  } catch (err) {
    return {
      ok: false,
      cdpEndpoint: validated,
      tabs: [],
      latencyMs: Math.round(performance.now() - startedAt),
      error: err instanceof Error ? err.message : String(err)
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      cdpEndpoint: validated,
      tabs: [],
      latencyMs: Math.round(performance.now() - startedAt),
      error: "Fetch API is unavailable in this runtime"
    };
  }

  try {
    const versionRes = await fetchJsonWithTimeout(
      fetchImpl,
      `${httpOrigin}/json/version`,
      { method: "GET" },
      timeoutMs
    );
    if (!versionRes.ok) {
      return {
        ok: false,
        cdpEndpoint: validated,
        tabs: [],
        latencyMs: Math.round(performance.now() - startedAt),
        error: `CDP /json/version returned HTTP ${versionRes.status}`
      };
    }
    const ver = await versionRes.json();

    let tabs = [];
    try {
      const listRes = await fetchJsonWithTimeout(
        fetchImpl,
        `${httpOrigin}/json/list`,
        { method: "GET" },
        timeoutMs
      );
      if (listRes.ok) {
        const rawTabs = await listRes.json();
        if (Array.isArray(rawTabs)) {
          tabs = rawTabs
            .filter((t) => t && typeof t === "object" && (!t.type || t.type === "page"))
            .map((t) => ({
              id: String(t.id ?? ""),
              title: String(t.title ?? ""),
              url: String(t.url ?? ""),
              type: String(t.type ?? "page"),
              ...(typeof t.webSocketDebuggerUrl === "string"
                ? { webSocketDebuggerUrl: t.webSocketDebuggerUrl }
                : {})
            }));
        }
      }
    } catch {
      // /json/list failure is non-fatal if /json/version succeeded
    }

    return {
      ok: true,
      cdpEndpoint: validated,
      browserVersion: typeof ver?.Browser === "string" ? ver.Browser : undefined,
      protocolVersion: typeof ver?.["Protocol-Version"] === "string" ? ver["Protocol-Version"] : undefined,
      webSocketDebuggerUrl:
        typeof ver?.webSocketDebuggerUrl === "string" ? ver.webSocketDebuggerUrl : undefined,
      tabs,
      latencyMs: Math.round(performance.now() - startedAt)
    };
  } catch (err) {
    return {
      ok: false,
      cdpEndpoint: validated,
      tabs: [],
      latencyMs: Math.round(performance.now() - startedAt),
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

function decodeWsMessageData(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data ?? "");
}

/**
 * 轻量 Chrome DevTools Protocol WebSocket 客户端，零第三方依赖。
 */
export class CdpSession {
  constructor(wsUrl, options = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.defaultTimeoutMs = clampInt(options.timeoutMs, 1000, 120000, 15000);
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.closeListeners = new Set();
    this.closed = false;
  }

  get isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1 && !this.closed);
  }

  async connect(timeoutMs = this.defaultTimeoutMs) {
    if (typeof this.WebSocketImpl !== "function") {
      throw new Error("WebSocket implementation is unavailable in this Node runtime");
    }
    if (this.isOpen) return;

    await new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      this.closed = false;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const handleOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const handleMessage = (evOrRaw) => {
        const rawData = evOrRaw && typeof evOrRaw === "object" && "data" in evOrRaw ? evOrRaw.data : evOrRaw;
        let msg;
        try {
          msg = JSON.parse(decodeWsMessageData(rawData));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? ""}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
          return;
        }
        if (typeof msg.method === "string") {
          const set = this.eventListeners.get(msg.method);
          if (set) {
            for (const fn of [...set]) {
              try {
                fn(msg.params ?? {});
              } catch {
                // listener errors must not break CDP dispatch
              }
            }
          }
        }
      };

      const handleError = (errEvent) => {
        const msg =
          errEvent?.message ||
          errEvent?.error?.message ||
          "CDP WebSocket connection error";
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(msg));
        }
      };

      const handleClose = () => {
        this.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("CDP WebSocket closed before connecting"));
        }
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("CDP session closed"));
        }
        this.pending.clear();
        for (const fn of [...this.closeListeners]) {
          try {
            fn();
          } catch {
            // ignore
          }
        }
      };

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", handleOpen);
        ws.addEventListener("message", handleMessage);
        ws.addEventListener("error", handleError);
        ws.addEventListener("close", handleClose);
      } else if (typeof ws.on === "function") {
        ws.on("open", handleOpen);
        ws.on("message", handleMessage);
        ws.on("error", handleError);
        ws.on("close", handleClose);
      } else {
        clearTimeout(timer);
        reject(new Error("Unsupported WebSocket interface (missing addEventListener/on)"));
      }
    });
  }

  on(method, listener) {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  onClose(listener) {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async send(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      throw new Error("CDP session is not connected");
    }
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close() {
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP session closed"));
    }
    this.pending.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

function resolveKeyDescriptor(rawKey) {
  const key = String(rawKey ?? "").trim();
  const special = {
    Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
    Tab: { key: "Tab", code: "Tab", keyCode: 9 },
    Escape: { key: "Escape", code: "Escape", keyCode: 27 },
    Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
    Delete: { key: "Delete", code: "Delete", keyCode: 46 },
    Space: { key: " ", code: "Space", keyCode: 32, text: " " },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 }
  };
  if (special[key]) return special[key];
  if (key.length === 1) {
    const upper = key.toUpperCase();
    return {
      key,
      code: /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(key) ? `Digit${key}` : key,
      keyCode: upper.charCodeAt(0),
      text: key
    };
  }
  return { key, code: key, keyCode: 0 };
}

function killProcessSafe(child) {
  if (!child || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = nodeSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      killer.unref?.();
    } catch {
      // ignore
    }
  }
}

function pushBounded(arr, item, maxItems = MAX_BUFFER_ITEMS) {
  arr.push(item);
  if (arr.length > maxItems) {
    arr.splice(0, arr.length - maxItems);
  }
}

/**
 * 清理托管浏览器的用户数据目录（拒绝根目录与主目录，保护宿主机文件系统）。
 */
export async function clearManagedBrowserProfile(profileDir, options = {}) {
  const target = path.resolve(String(profileDir ?? "").trim());
  const homeDir = path.resolve(os.homedir());
  const rootDir = path.parse(target).root;
  if (!target || target === rootDir || target === homeDir) {
    throw new Error(`Refusing to clear unsafe browser profile path: ${profileDir}`);
  }
  if (options.allowedParentDir) {
    const parent = path.resolve(options.allowedParentDir);
    const rel = path.relative(parent, target);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Browser profile path must be inside ${parent}: ${target}`);
    }
  }
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
  fs.mkdirSync(target, { recursive: true });
  return { cleared: true, profileDir: target };
}

/**
 * 双模式浏览器控制器：支持 Equaxis 托管 Chromium 启动与连接用户本机 Chrome/Edge CDP。
 */
export class BrowserController {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
    this.fsImpl = options.fsImpl ?? fs;
    this.detectImpl = options.detectImpl ?? detectLocalBrowsers;

    this.config = sanitizeBrowserConfig(options.browserConfig ?? {});
    this.proxyConfig = options.proxyConfig ?? { mode: "system", proxyUrl: "", noProxy: "" };

    this.session = null;
    this.childProcess = null;
    this.ownedByController = false;
    this.tempProfileDir = null;
    this.activeTargetId = null;
    this.activeCdpEndpoint = null;
    this.activeExecutablePath = null;
    this.browserVersion = null;
    this.activeUrl = "";
    this.activeTitle = "";
    this.tabs = [];
    this.lastError = null;
    this.consoleLogs = [];
    this.networkRequests = [];
    this.networkById = new Map();
    this.needsRestartOnConfigChange = false;
  }

  configure(browserConfig, proxyConfig) {
    const nextConfig = sanitizeBrowserConfig(browserConfig ?? {}, this.config);
    const nextProxy = proxyConfig ?? this.proxyConfig;
    const restartSensitiveChanged =
      nextConfig.mode !== this.config.mode ||
      nextConfig.executablePath !== this.config.executablePath ||
      nextConfig.cdpEndpoint !== this.config.cdpEndpoint ||
      nextConfig.headless !== this.config.headless ||
      nextConfig.persistProfile !== this.config.persistProfile ||
      nextConfig.profileDir !== this.config.profileDir ||
      nextConfig.useSystemProxy !== this.config.useSystemProxy ||
      JSON.stringify(nextProxy) !== JSON.stringify(this.proxyConfig);

    this.config = nextConfig;
    this.proxyConfig = nextProxy;
    if (restartSensitiveChanged && this.isConnected()) {
      this.needsRestartOnConfigChange = true;
    }
  }

  isConnected() {
    return Boolean(this.session && this.session.isOpen);
  }

  detectBrowsers() {
    return this.detectImpl();
  }

  async testConnection(overrideConfig) {
    let cfg = this.config;
    if (overrideConfig) {
      try {
        cfg = sanitizeBrowserConfig(overrideConfig, this.config);
      } catch (err) {
        return {
          ok: false,
          mode: overrideConfig.mode ?? this.config.mode,
          cdpEndpoint:
            typeof overrideConfig.cdpEndpoint === "string"
              ? overrideConfig.cdpEndpoint
              : this.config.cdpEndpoint,
          tabs: [],
          detectedBrowsers: this.detectBrowsers(),
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
    if (cfg.mode === "disabled") {
      return {
        ok: false,
        mode: "disabled",
        tabs: [],
        detectedBrowsers: this.detectBrowsers(),
        error: "Browser tool is disabled"
      };
    }

    if (cfg.mode === "cdp") {
      const probe = await probeCdpEndpoint(cfg.cdpEndpoint, {
        fetchImpl: this.fetchImpl,
        timeoutMs: Math.min(cfg.timeoutMs, 8000)
      });
      return {
        ok: probe.ok,
        mode: "cdp",
        cdpEndpoint: probe.cdpEndpoint,
        browserVersion: probe.browserVersion,
        tabs: probe.tabs,
        latencyMs: probe.latencyMs,
        detectedBrowsers: this.detectBrowsers(),
        ...(probe.error ? { error: probe.error } : {})
      };
    }

    const detected = this.detectBrowsers();
    const resolvedExec = cfg.executablePath
      ? path.resolve(cfg.executablePath)
      : detected[0]?.executablePath ?? "";
    const execExists = Boolean(resolvedExec && this.fsImpl.existsSync(resolvedExec));
    return {
      ok: execExists,
      mode: "managed",
      executablePath: resolvedExec || undefined,
      tabs: [],
      detectedBrowsers: detected,
      ...(execExists
        ? {}
        : {
            error: resolvedExec
              ? `Configured browser executable not found: ${resolvedExec}`
              : "No local Chrome, Edge, Brave, or Chromium executable was detected"
          })
    };
  }

  getStatus() {
    return {
      running: this.isConnected(),
      mode: this.config.mode,
      ownedProcess: this.ownedByController,
      ...(this.browserVersion ? { browserVersion: this.browserVersion } : {}),
      ...(this.activeCdpEndpoint ? { cdpEndpoint: this.activeCdpEndpoint } : {}),
      ...(this.activeExecutablePath ? { executablePath: this.activeExecutablePath } : {}),
      profileDir: this.tempProfileDir ?? this.config.profileDir,
      activeUrl: this.activeUrl,
      activeTitle: this.activeTitle,
      tabs: [...this.tabs],
      consoleCount: this.consoleLogs.length,
      networkCount: this.networkRequests.length,
      ...(this.lastError ? { lastError: this.lastError } : {})
    };
  }

  async attachToPageWebSocket(wsUrl, cdpEndpoint, version) {
    const session = new CdpSession(wsUrl, {
      WebSocketImpl: this.WebSocketImpl,
      timeoutMs: this.config.timeoutMs
    });
    await session.connect(this.config.timeoutMs);
    session.onClose(() => {
      if (this.session === session) {
        this.session = null;
      }
    });

    session.on("Runtime.consoleAPICalled", (p) => {
      const text = Array.isArray(p.args)
        ? p.args.map((a) => (a?.value !== undefined ? String(a.value) : a?.description ?? "")).join(" ")
        : "";
      pushBounded(this.consoleLogs, {
        level: String(p.type ?? "log"),
        text,
        timestamp: Date.now()
      });
    });

    session.on("Log.entryAdded", (p) => {
      const entry = p.entry ?? {};
      pushBounded(this.consoleLogs, {
        level: String(entry.level ?? "info"),
        text: String(entry.text ?? ""),
        url: typeof entry.url === "string" ? entry.url : undefined,
        timestamp: Date.now()
      });
    });

    session.on("Network.requestWillBeSent", (p) => {
      const reqId = String(p.requestId ?? "");
      const rec = {
        requestId: reqId,
        url: String(p.request?.url ?? ""),
        method: String(p.request?.method ?? "GET"),
        resourceType: String(p.type ?? ""),
        status: null,
        errorText: null,
        timestamp: Date.now()
      };
      if (reqId) this.networkById.set(reqId, rec);
      pushBounded(this.networkRequests, rec);
    });

    session.on("Network.responseReceived", (p) => {
      const rec = this.networkById.get(String(p.requestId ?? ""));
      if (rec) {
        rec.status = typeof p.response?.status === "number" ? p.response.status : null;
      }
    });

    session.on("Network.loadingFailed", (p) => {
      const rec = this.networkById.get(String(p.requestId ?? ""));
      if (rec) {
        rec.errorText = String(p.errorText ?? "failed");
      }
    });

    await Promise.allSettled([
      session.send("Page.enable"),
      session.send("Runtime.enable"),
      session.send("DOM.enable"),
      session.send("Network.enable"),
      session.send("Log.enable")
    ]);

    this.session = session;
    this.activeCdpEndpoint = cdpEndpoint;
    if (version) this.browserVersion = version;
    this.needsRestartOnConfigChange = false;
    this.lastError = null;
  }

  async openOrPickTarget(cdpEndpoint) {
    const httpOrigin = toHttpOriginFromCdp(cdpEndpoint);
    const probe = await probeCdpEndpoint(cdpEndpoint, {
      fetchImpl: this.fetchImpl,
      timeoutMs: Math.min(this.config.timeoutMs, 8000)
    });
    if (!probe.ok) {
      throw new Error(probe.error || `Cannot reach CDP endpoint at ${cdpEndpoint}`);
    }

    let tabs = probe.tabs;
    let chosen = tabs.find((t) => t.webSocketDebuggerUrl);
    if (!chosen) {
      // Chrome 110+ defaults to PUT /json/new; older builds accept GET.
      let res = await fetchJsonWithTimeout(
        this.fetchImpl,
        `${httpOrigin}/json/new?about:blank`,
        { method: "PUT" },
        5000
      ).catch(() => null);
      if (!res || !res.ok) {
        res = await fetchJsonWithTimeout(
          this.fetchImpl,
          `${httpOrigin}/json/new?about:blank`,
          { method: "GET" },
          5000
        );
      }
      if (!res.ok) {
        throw new Error(`Unable to open a target tab via ${httpOrigin}/json/new (HTTP ${res.status})`);
      }
      const created = await res.json();
      chosen = {
        id: String(created.id ?? ""),
        title: String(created.title ?? ""),
        url: String(created.url ?? "about:blank"),
        type: String(created.type ?? "page"),
        webSocketDebuggerUrl: created.webSocketDebuggerUrl
      };
      tabs = [chosen, ...tabs];
    }

    if (!chosen.webSocketDebuggerUrl) {
      throw new Error(`Target tab "${chosen.id}" exposed no webSocketDebuggerUrl`);
    }

    this.tabs = tabs;
    this.activeTargetId = chosen.id;
    this.activeUrl = chosen.url || "about:blank";
    this.activeTitle = chosen.title || "";
    await this.attachToPageWebSocket(chosen.webSocketDebuggerUrl, cdpEndpoint, probe.browserVersion);
    return this.getStatus();
  }

  async launch() {
    if (this.config.mode === "disabled") {
      throw new Error("Browser execution is disabled in Equaxis Desktop settings");
    }

    if (this.isConnected() && !this.needsRestartOnConfigChange) {
      return this.getStatus();
    }

    if (this.isConnected() || this.childProcess) {
      await this.stop();
    }

    if (this.config.mode === "cdp") {
      this.ownedByController = false;
      this.activeExecutablePath = null;
      return await this.openOrPickTarget(this.config.cdpEndpoint);
    }

    // Managed local Chromium launch
    const detected = this.detectBrowsers();
    const execPath = this.config.executablePath
      ? path.resolve(this.config.executablePath)
      : detected[0]?.executablePath ?? "";
    if (!execPath || !this.fsImpl.existsSync(execPath)) {
      throw new Error(
        execPath
          ? `Configured Chromium executable does not exist: ${execPath}`
          : "No local Chrome, Edge, Brave, or Chromium installation found; configure an executable path or switch to CDP mode"
      );
    }

    let userDataDir;
    if (this.config.persistProfile) {
      userDataDir = path.resolve(this.config.profileDir);
      this.fsImpl.mkdirSync(userDataDir, { recursive: true });
      this.tempProfileDir = null;
    } else {
      userDataDir = this.fsImpl.mkdtempSync(path.join(os.tmpdir(), "equaxis-browser-ephemeral-"));
      this.tempProfileDir = userDataDir;
    }

    const args = [
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      `--window-size=${this.config.viewportWidth},${this.config.viewportHeight}`
    ];
    if (this.config.headless) {
      args.push("--headless=new");
    }
    if (this.config.useSystemProxy) {
      if (this.proxyConfig?.mode === "custom" && this.proxyConfig?.proxyUrl) {
        args.push(`--proxy-server=${this.proxyConfig.proxyUrl}`);
        if (this.proxyConfig.noProxy) {
          args.push(`--proxy-bypass-list=${this.proxyConfig.noProxy.replace(/,/g, ";")}`);
        }
      } else if (this.proxyConfig?.mode === "direct") {
        args.push("--no-proxy-server");
      }
    }
    args.push("about:blank");

    const child = this.spawnImpl(execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: Boolean(this.config.headless)
    });
    this.childProcess = child;
    this.ownedByController = true;
    this.activeExecutablePath = execPath;

    let wsBrowserUrl;
    try {
      wsBrowserUrl = await new Promise((resolve, reject) => {
        let stderrBuf = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`Timed out waiting for Chromium DevTools endpoint (${this.config.timeoutMs}ms)`));
        }, this.config.timeoutMs);

        const onData = (chunk) => {
          stderrBuf += String(chunk ?? "");
          const match = /DevTools listening on (ws:\/\/[^\s\r\n]+)/i.exec(stderrBuf);
          if (match && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(match[1].trim());
          }
        };

        child.stderr?.on("data", onData);
        child.once("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Browser process exited early (code ${code}): ${stderrBuf.slice(-400)}`));
        });
      });
    } catch (err) {
      await this.stop();
      throw err;
    }

    const parsedWs = new URL(wsBrowserUrl);
    const cdpHttp = `http://${parsedWs.host}`;
    try {
      return await this.openOrPickTarget(cdpHttp);
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async ensureConnected() {
    if (!this.isConnected() || this.needsRestartOnConfigChange) {
      await this.launch();
    }
    return this.session;
  }

  async stop() {
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    if (this.ownedByController && this.childProcess) {
      killProcessSafe(this.childProcess);
    }
    this.childProcess = null;
    this.ownedByController = false;
    this.needsRestartOnConfigChange = false;

    if (this.tempProfileDir) {
      try {
        this.fsImpl.rmSync(this.tempProfileDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50
        });
      } catch {
        // best-effort temp cleanup
      }
      this.tempProfileDir = null;
    }

    return this.getStatus();
  }

  async refreshActiveMetadata() {
    if (!this.isConnected()) return;
    try {
      const res = await this.session.send("Runtime.evaluate", {
        expression: "({ url: location.href, title: document.title })",
        returnByValue: true
      });
      const val = res?.result?.value;
      if (val && typeof val === "object") {
        if (typeof val.url === "string") this.activeUrl = val.url;
        if (typeof val.title === "string") this.activeTitle = val.title;
      }
    } catch {
      // ignore during rapid navigation
    }
  }

  async navigate(url, opts = {}) {
    const validatedUrl = validateBrowserUrl(url, this.config);
    const session = await this.ensureConnected();

    await session.send("Page.navigate", { url: validatedUrl }, opts.timeoutMs ?? this.config.timeoutMs);
    await this.waitForDocumentReady(opts.timeoutMs ?? this.config.timeoutMs);
    await this.refreshActiveMetadata();

    if (this.activeUrl && this.activeUrl !== "about:blank") {
      try {
        validateBrowserUrl(this.activeUrl, this.config);
      } catch (err) {
        await session.send("Page.navigate", { url: "about:blank" }).catch(() => undefined);
        this.activeUrl = "about:blank";
        throw err;
      }
    }

    return {
      ok: true,
      url: this.activeUrl || validatedUrl,
      title: this.activeTitle
    };
  }

  async waitForDocumentReady(timeoutMs = this.config.timeoutMs) {
    if (!this.isConnected()) return;
    const deadline = Date.now() + Math.min(timeoutMs, 10000);
    while (Date.now() < deadline) {
      try {
        const res = await this.session.send("Runtime.evaluate", {
          expression: "document.readyState",
          returnByValue: true
        });
        const state = res?.result?.value;
        if (state === "complete" || state === "interactive" || !state) {
          return;
        }
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  async snapshot({ maxChars = 6000 } = {}) {
    const session = await this.ensureConnected();
    const limit = clampInt(maxChars, 500, 30000, 6000);
    const expr = `(() => {
      const title = document.title || "";
      const url = location.href || "";
      const text = (document.body ? document.body.innerText : "") || "";
      const nodes = [...document.querySelectorAll("a[href], button, input, select, textarea, [role='button']")]
        .slice(0, 40)
        .map((el) => {
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute("role") || tag;
          const label = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "").trim().slice(0, 80);
          return { role, id: el.id || undefined, name: el.getAttribute("name") || undefined, type: el.getAttribute("type") || undefined, label };
        });
      return { url, title, text: text.slice(0, ${limit}), interactive: nodes };
    })()`;
    const res = await session.send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true
    });
    const val = res?.result?.value ?? { url: this.activeUrl, title: this.activeTitle, text: "", interactive: [] };
    this.activeUrl = String(val.url ?? this.activeUrl);
    this.activeTitle = String(val.title ?? this.activeTitle);
    return val;
  }

  async click(selector) {
    const cleanSel = String(selector ?? "").trim();
    if (!cleanSel) throw new Error("selector is required for browser click");
    const session = await this.ensureConnected();
    const expr = `((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        return { found: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      el.click();
      return { found: true, domClicked: true };
    })(${JSON.stringify(cleanSel)})`;
    const res = await session.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    const info = res?.result?.value;
    if (!info?.found) {
      throw new Error(`Element not found for selector: ${cleanSel}`);
    }
    if (!info.domClicked && typeof info.x === "number" && typeof info.y === "number") {
      await session.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: info.x,
        y: info.y,
        button: "left",
        clickCount: 1
      });
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: info.x,
        y: info.y,
        button: "left",
        clickCount: 1
      });
    }
    await this.refreshActiveMetadata();
    return { ok: true, selector: cleanSel, url: this.activeUrl };
  }

  async fill(selector, value) {
    const cleanSel = String(selector ?? "").trim();
    if (!cleanSel) throw new Error("selector is required for browser fill");
    const session = await this.ensureConnected();
    const expr = `((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
        setter.call(el, val);
      } else {
        el.value = val;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { found: true };
    })(${JSON.stringify(cleanSel)}, ${JSON.stringify(String(value ?? ""))})`;
    const res = await session.send("Runtime.evaluate", { expression: expr, returnByValue: true });
    if (!res?.result?.value?.found) {
      throw new Error(`Element not found for selector: ${cleanSel}`);
    }
    return { ok: true, selector: cleanSel };
  }

  async press(key) {
    const session = await this.ensureConnected();
    const desc = resolveKeyDescriptor(key);
    await session.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.keyCode,
      ...(desc.text ? { text: desc.text } : {})
    });
    await session.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.keyCode
    });
    return { ok: true, key: desc.key };
  }

  async scroll({ deltaY = 480 } = {}) {
    const session = await this.ensureConnected();
    const y = Number.isFinite(Number(deltaY)) ? Number(deltaY) : 480;
    await session.send("Runtime.evaluate", {
      expression: `window.scrollBy(0, ${Math.trunc(y)})`,
      returnByValue: true
    });
    return { ok: true, deltaY: Math.trunc(y) };
  }

  async screenshot({ fullPage = false, savePath } = {}) {
    const session = await this.ensureConnected();
    const params = {
      format: "png",
      ...(fullPage ? { captureBeyondViewport: true } : {})
    };
    const res = await session.send("Page.captureScreenshot", params);
    const dataBase64 = String(res?.data ?? "");
    if (!dataBase64) {
      throw new Error("CDP Page.captureScreenshot returned empty image payload");
    }
    await this.refreshActiveMetadata();

    let savedPath;
    if (typeof savePath === "string" && savePath.trim()) {
      const target = path.resolve(savePath.trim());
      this.fsImpl.mkdirSync(path.dirname(target), { recursive: true });
      this.fsImpl.writeFileSync(target, Buffer.from(dataBase64, "base64"));
      savedPath = target;
    }

    return {
      ok: true,
      mimeType: "image/png",
      dataBase64,
      dataUrl: `data:image/png;base64,${dataBase64}`,
      url: this.activeUrl,
      title: this.activeTitle,
      capturedAt: new Date().toISOString(),
      ...(savedPath ? { savedPath } : {})
    };
  }

  async evaluate(expression) {
    const cleanExpr = String(expression ?? "").trim();
    if (!cleanExpr) throw new Error("expression is required for browser evaluate");
    const session = await this.ensureConnected();
    const res = await session.send("Runtime.evaluate", {
      expression: cleanExpr,
      awaitPromise: true,
      returnByValue: true
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Browser evaluation exception");
    }
    return { ok: true, value: res?.result?.value };
  }

  getConsoleLogs({ limit = 50 } = {}) {
    const n = clampInt(limit, 1, MAX_BUFFER_ITEMS, 50);
    return this.consoleLogs.slice(-n);
  }

  getNetworkRequests({ limit = 50 } = {}) {
    const n = clampInt(limit, 1, MAX_BUFFER_ITEMS, 50);
    return this.networkRequests.slice(-n);
  }

  async listTabs() {
    if (!this.activeCdpEndpoint) return [...this.tabs];
    const probe = await probeCdpEndpoint(this.activeCdpEndpoint, {
      fetchImpl: this.fetchImpl,
      timeoutMs: Math.min(this.config.timeoutMs, 5000)
    });
    if (probe.ok) {
      this.tabs = probe.tabs;
    }
    return [...this.tabs];
  }

  async selectTab(targetId) {
    const tabs = await this.listTabs();
    const match = tabs.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    if (!match) {
      throw new Error(`Browser tab not found: ${targetId}`);
    }
    if (this.session) {
      this.session.close();
    }
    this.activeTargetId = match.id;
    this.activeUrl = match.url;
    this.activeTitle = match.title;
    await this.attachToPageWebSocket(match.webSocketDebuggerUrl, this.activeCdpEndpoint);
    return this.getStatus();
  }

  async closeTab(targetId) {
    if (!this.activeCdpEndpoint) return { ok: false };
    const httpOrigin = toHttpOriginFromCdp(this.activeCdpEndpoint);
    await fetchJsonWithTimeout(
      this.fetchImpl,
      `${httpOrigin}/json/close/${encodeURIComponent(String(targetId))}`,
      { method: "GET" },
      5000
    ).catch(() => undefined);
    await this.listTabs();
    return { ok: true, tabs: [...this.tabs] };
  }

  async dispose() {
    await this.stop();
  }
}
