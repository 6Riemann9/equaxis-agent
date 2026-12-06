import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { clampInt, toHttpOriginFromCdp, validateCdpEndpoint } from "./policy.mjs";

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
      // catch-ok: 跳过无读取权限或路径解析失败的候选浏览器可执行路径
    }
  }
  return found;
}

export async function fetchJsonWithTimeout(fetchImpl, url, init, timeoutMs) {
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
      // catch-ok: /json/version 已成功时，/json/list 标签页探测失败允许降级为空列表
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
