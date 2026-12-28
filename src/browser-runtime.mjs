import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeToolSubprocessEnv } from "#sandbox/os-backends";

const MAX_NETWORK_BY_ID = 500;
import {
  CdpSession,
  MAX_BUFFER_ITEMS,
  killProcessSafe,
  pushBounded,
  resolveKeyDescriptor
} from "./browser-runtime/cdp-session.mjs";
import {
  detectLocalBrowsers,
  fetchJsonWithTimeout,
  probeCdpEndpoint
} from "./browser-runtime/discovery.mjs";
import {
  buildClickExpression,
  buildCollapsibleInspectExpression,
  buildFillExpression,
  buildManagedLaunchArgs,
  buildSelectOptionExpression,
  buildSnapshotExpression,
  normalizeBrowserSelector,
  waitForDevToolsWebSocketUrl
} from "./browser-runtime/page-actions.mjs";
import {
  DEFAULT_BROWSER_CONFIG,
  clampInt,
  clearManagedBrowserProfile,
  defaultBrowserProfileDir,
  domainMatchesRule,
  isLoopbackHostname,
  sanitizeBrowserConfig,
  toHttpOriginFromCdp,
  validateBrowserUrl,
  validateCdpEndpoint,
  validateDomainRule
} from "./browser-runtime/policy.mjs";

export {
  CdpSession,
  DEFAULT_BROWSER_CONFIG,
  clearManagedBrowserProfile,
  defaultBrowserProfileDir,
  detectLocalBrowsers,
  domainMatchesRule,
  isLoopbackHostname,
  probeCdpEndpoint,
  sanitizeBrowserConfig,
  validateBrowserUrl,
  validateCdpEndpoint,
  validateDomainRule
};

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
      if (this.session === session) this.session = null;
    });

    session.on("Runtime.consoleAPICalled", (p) => {
      const text = Array.isArray(p.args)
        ? p.args.map((a) => (a?.value !== undefined ? String(a.value) : a?.description ?? "")).join(" ")
        : "";
      pushBounded(this.consoleLogs, { level: String(p.type ?? "log"), text, timestamp: Date.now() });
    });

    session.on("Runtime.exceptionThrown", (p) => {
      const details = p?.exceptionDetails ?? {};
      const exc = details.exception;
      const excDesc =
        typeof exc?.description === "string" && exc.description.trim() ? exc.description.trim() : "";
      const excVal = !excDesc && exc?.value !== undefined ? String(exc.value) : "";
      const excText = excDesc || excVal;
      const baseText = typeof details.text === "string" ? details.text.trim() : "";
      let text;
      if (excText && baseText && !excText.toLowerCase().includes(baseText.toLowerCase())) {
        text = `${baseText} ${excText}`;
      } else {
        text = excText || baseText || "Uncaught exception";
      }
      const firstFrame = Array.isArray(details.stackTrace?.callFrames) ? details.stackTrace.callFrames[0] : null;
      const url =
        typeof details.url === "string" && details.url
          ? details.url
          : typeof firstFrame?.url === "string" && firstFrame.url
            ? firstFrame.url
            : undefined;
      const lineNumber =
        typeof details.lineNumber === "number" && Number.isFinite(details.lineNumber)
          ? details.lineNumber
          : typeof firstFrame?.lineNumber === "number" && Number.isFinite(firstFrame.lineNumber)
            ? firstFrame.lineNumber
            : undefined;
      const columnNumber =
        typeof details.columnNumber === "number" && Number.isFinite(details.columnNumber)
          ? details.columnNumber
          : typeof firstFrame?.columnNumber === "number" && Number.isFinite(firstFrame.columnNumber)
            ? firstFrame.columnNumber
            : undefined;
      pushBounded(this.consoleLogs, {
        level: "error",
        text,
        isUncaught: true,
        ...(url ? { url } : {}),
        ...(lineNumber !== undefined ? { lineNumber } : {}),
        ...(columnNumber !== undefined ? { columnNumber } : {}),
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
      if (reqId) {
        if (this.networkById.has(reqId)) {
          this.networkById.delete(reqId);
        } else if (this.networkById.size >= MAX_NETWORK_BY_ID) {
          const oldestKey = this.networkById.keys().next().value;
          if (oldestKey !== undefined) {
            this.networkById.delete(oldestKey);
          }
        }
        this.networkById.set(reqId, rec);
      }
      pushBounded(this.networkRequests, rec);
    });

    session.on("Network.responseReceived", (p) => {
      const rec = this.networkById.get(String(p.requestId ?? ""));
      if (rec) rec.status = typeof p.response?.status === "number" ? p.response.status : null;
    });

    session.on("Network.loadingFailed", (p) => {
      const rec = this.networkById.get(String(p.requestId ?? ""));
      if (rec) rec.errorText = String(p.errorText ?? "failed");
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

    const args = buildManagedLaunchArgs(this.config, this.proxyConfig, userDataDir);
    const child = this.spawnImpl(execPath, args, {
      env: sanitizeToolSubprocessEnv(this.env ?? process.env, { scrubSecrets: true }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: Boolean(this.config.headless)
    });
    this.childProcess = child;
    this.ownedByController = true;
    this.activeExecutablePath = execPath;

    let wsBrowserUrl;
    try {
      wsBrowserUrl = await waitForDevToolsWebSocketUrl(child, this.config.timeoutMs);
    } catch (err) {
      await this.stop();
      throw err;
    }

    const parsedWs = new URL(wsBrowserUrl);
    try {
      return await this.openOrPickTarget(`http://${parsedWs.host}`);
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
    this.consoleLogs.length = 0;
    this.networkRequests.length = 0;
    this.networkById.clear();
    this.tabs = [];
    this.activeTargetId = null;
    this.activeUrl = "";
    this.activeTitle = "";

    if (this.tempProfileDir) {
      try {
        this.fsImpl.rmSync(this.tempProfileDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50
        });
      } catch {
        // catch-ok: 临时浏览器配置目录清理属于 best-effort，文件锁占用时安全忽略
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
      // catch-ok: 页面快速导航或上下文销毁期间刷新标题/URL 失败属于预期瞬态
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

    return { ok: true, url: this.activeUrl || validatedUrl, title: this.activeTitle };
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
        if (state === "complete" || state === "interactive" || !state) return;
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  async snapshot({ maxChars = 6000, includeCollapsibles, expandCollapsibles, restoreCollapsed } = {}) {
    const session = await this.ensureConnected();
    const limit = clampInt(maxChars, 500, 30000, 6000);
    const res = await session.send("Runtime.evaluate", {
      expression: buildSnapshotExpression(limit),
      returnByValue: true
    });
    const val = res?.result?.value ?? { url: this.activeUrl, title: this.activeTitle, text: "", interactive: [] };
    if (includeCollapsibles || expandCollapsibles === true || (Array.isArray(expandCollapsibles) && expandCollapsibles.length)) {
      const inspection = await session.send("Runtime.evaluate", {
        expression: buildCollapsibleInspectExpression({
          expandAll: expandCollapsibles === true, expandSelectors: expandCollapsibles, restoreAfter: restoreCollapsed
        }),
        awaitPromise: true, returnByValue: true
      });
      if (inspection?.exceptionDetails || !Array.isArray(inspection?.result?.value)) {
        throw new Error("Could not inspect collapsible regions. Check the CSS selectors and page state.");
      }
      val.collapsibles = inspection.result.value;
    }
    this.activeUrl = String(val.url ?? this.activeUrl);
    this.activeTitle = String(val.title ?? this.activeTitle);
    return val;
  }

  async click(selector) {
    const cleanSel = String(selector ?? "").trim();
    if (!cleanSel) throw new Error("selector is required for browser click");
    const session = await this.ensureConnected();
    const res = await session.send("Runtime.evaluate", {
      expression: buildClickExpression(cleanSel),
      returnByValue: true
    });
    const info = res?.result?.value;
    if (!info?.found) throw new Error(`Element not found for selector: ${cleanSel}`);
    if (!info.domClicked && typeof info.x === "number" && typeof info.y === "number") {
      await session.send("Page.bringToFront").catch(() => undefined);
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: info.x,
        y: info.y,
        button: "none",
        buttons: 0
      });
      await session.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: info.x,
        y: info.y,
        button: "left",
        buttons: 1,
        clickCount: 1
      });
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: info.x,
        y: info.y,
        button: "left",
        buttons: 0,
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
    const res = await session.send("Runtime.evaluate", {
      expression: buildFillExpression(cleanSel, value),
      returnByValue: true
    });
    if (!res?.result?.value?.found) throw new Error(`Element not found for selector: ${cleanSel}`);
    return { ok: true, selector: cleanSel };
  }

  async selectOption(selector, value) {
    const cleanSel = String(selector ?? "").trim();
    if (!cleanSel) throw new Error("selector is required for browser select_option");
    const session = await this.ensureConnected();
    const res = await session.send("Runtime.evaluate", {
      expression: buildSelectOptionExpression(cleanSel, value),
      returnByValue: true
    });
    const info = res?.result?.value;
    if (!info?.found) throw new Error(`Select element not found for selector: ${cleanSel}`);
    if (!info.matched) throw new Error(`Option not found in ${cleanSel}: ${String(value ?? "")}`);
    return { ok: true, selector: cleanSel, value: info.value, label: info.label };
  }

  async back(opts = {}) {
    const session = await this.ensureConnected();
    await session.send("Runtime.evaluate", { expression: "history.back()", returnByValue: true });
    await this.waitForDocumentReady(opts.timeoutMs ?? this.config.timeoutMs);
    await this.refreshActiveMetadata();
    if (this.activeUrl && this.activeUrl !== "about:blank") validateBrowserUrl(this.activeUrl, this.config);
    return { ok: true, url: this.activeUrl, title: this.activeTitle };
  }

  async forward(opts = {}) {
    const session = await this.ensureConnected();
    await session.send("Runtime.evaluate", { expression: "history.forward()", returnByValue: true });
    await this.waitForDocumentReady(opts.timeoutMs ?? this.config.timeoutMs);
    await this.refreshActiveMetadata();
    if (this.activeUrl && this.activeUrl !== "about:blank") validateBrowserUrl(this.activeUrl, this.config);
    return { ok: true, url: this.activeUrl, title: this.activeTitle };
  }

  async reload(opts = {}) {
    const session = await this.ensureConnected();
    await session.send("Page.reload", { ignoreCache: false });
    await this.waitForDocumentReady(opts.timeoutMs ?? this.config.timeoutMs);
    await this.refreshActiveMetadata();
    return { ok: true, url: this.activeUrl, title: this.activeTitle };
  }

  async waitFor({ selector, text, timeoutMs = 8000 } = {}) {
    const cleanSel = typeof selector === "string" && selector.trim() ? normalizeBrowserSelector(selector) : "";
    const cleanText = typeof text === "string" ? text.trim() : "";
    if (!cleanSel && !cleanText) throw new Error("selector or text is required for browser wait_for");
    const session = await this.ensureConnected();
    const limitMs = clampInt(timeoutMs, 200, 30000, 8000);
    const deadline = Date.now() + limitMs;
    while (Date.now() < deadline) {
      const expr = `(() => {
        const selOk = ${cleanSel ? `Boolean(document.querySelector(${JSON.stringify(cleanSel)}))` : "true"};
        const txtOk = ${cleanText ? `Boolean((document.body?.innerText || "").includes(${JSON.stringify(cleanText)}))` : "true"};
        return selOk && txtOk;
      })()`;
      const res = await session.send("Runtime.evaluate", { expression: expr, returnByValue: true });
      if (res?.result?.value === true) {
        await this.refreshActiveMetadata();
        return { ok: true, matched: true, url: this.activeUrl, title: this.activeTitle };
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out after ${limitMs}ms waiting for ${cleanSel || cleanText}`);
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
    const params = { format: "png", ...(fullPage ? { captureBeyondViewport: true } : {}) };
    const res = await session.send("Page.captureScreenshot", params);
    const dataBase64 = String(res?.data ?? "");
    if (!dataBase64) throw new Error("CDP Page.captureScreenshot returned empty image payload");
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
    if (probe.ok) this.tabs = probe.tabs;
    return [...this.tabs];
  }

  async selectTab(targetId) {
    const tabs = await this.listTabs();
    const match = tabs.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    if (!match) throw new Error(`Browser tab not found: ${targetId}`);
    if (this.session) this.session.close();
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
