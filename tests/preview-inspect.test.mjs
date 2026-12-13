import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { BrowserController } from "../src/browser-runtime.mjs";
import { getLazyService } from "../src/lazy-lifecycle.mjs";
import { classifyToolCall, RISK, validateToolInput } from "../src/policy.mjs";
import {
  diagnosePreviewIssues,
  inspectPreviewPage,
  validateLoopbackPreviewUrl
} from "../src/preview-inspect.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("only passive disclosure reports are classified as read-only snapshots", () => {
  const risk = expandCollapsibles => classifyToolCall("browser_action",
    { action: "snapshot", includeCollapsibles: true, expandCollapsibles }, { approval: {} }, repoRoot).risk;
  assert.equal(risk(undefined), RISK.LOW);
  assert.equal(risk(false), RISK.LOW);
  assert.equal(risk([]), RISK.LOW);
  assert.equal(risk(["#settings"]), RISK.MEDIUM);
  assert.equal(risk(true), RISK.MEDIUM);
});

test("inspection forwards disclosure options and surfaces empty and failed expansions", async () => {
  const url = "http://127.0.0.1:8040/";
  const options = { includeCollapsibles: true, expandCollapsibles: ["details"], restoreCollapsed: false };
  const collapsibles = [
    { selector: "#a", summary: "Empty", expandedAfter: true, emptyWhenExpanded: true },
    { selector: "#b", summary: "Missing", expandedAfter: false, expansionRequested: true }
  ];
  const result = await inspectPreviewPage({
    async navigate() { return { url }; },
    async snapshot(input) {
      assert.deepEqual(input, { maxChars: 6000, ...options });
      return { url, text: "", collapsibles };
    }
  }, { url, ...options });
  assert.deepEqual(result.snapshot.collapsibles, collapsibles);
  assert.match(result.summary, /Collapsible Regions \(2\)/);
  assert.match(result.summary, /#a .*emptyWhenExpanded/);
  assert.match(result.summary, /#b .*expansion failed/);
});

test("validateLoopbackPreviewUrl allows loopback http/https URLs and blocks remote, metadata, file/javascript, and credential URLs", () => {
  assert.equal(validateLoopbackPreviewUrl("http://localhost:3000/"), "http://localhost:3000/");
  assert.equal(
    validateLoopbackPreviewUrl("http://127.0.0.1:5173/app?tab=1#top"),
    "http://127.0.0.1:5173/app?tab=1#top"
  );
  assert.equal(validateLoopbackPreviewUrl("https://[::1]:8443/preview"), "https://[::1]:8443/preview");
  assert.equal(validateLoopbackPreviewUrl("HTTP://LOCALHOST:4173"), "http://localhost:4173/");

  const blockedCases = [
    "",
    "   ",
    "not-a-url",
    "http://localhost:3000/\nSet-Cookie: a=1",
    "http://localhost:3000/\0",
    "https://example.com/",
    "http://localhost.evil.com:3000/",
    "http://sub.localhost:3000/",
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://10.0.0.1:8080/",
    "http://172.16.0.1:3000/",
    "http://192.168.1.10:5173/",
    "http://0.0.0.0:3000/",
    "http://127.0.0.2:3000/",
    "http://[::ffff:127.0.0.1]:3000/",
    "http://[::ffff:169.254.169.254]/",
    "file:///etc/passwd",
    "file:///C:/Windows/win.ini",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "ws://127.0.0.1:9222/devtools/page/1",
    "http://user:pass@localhost:3000/",
    "http://admin@127.0.0.1:5173/",
    "http://@localhost:3000/"
  ];

  for (const raw of blockedCases) {
    assert.throws(
      () => validateLoopbackPreviewUrl(raw),
      /loopback|protocol|credentials|invalid|non-empty/i,
      `Expected URL to be rejected: ${JSON.stringify(raw)}`
    );
  }
});

test("inspectPreviewPage validates loopback URL before navigation and blocks non-loopback redirects", async () => {
  let navigateCalls = 0;
  const mockController = {
    async navigate() {
      navigateCalls += 1;
      return { ok: true, url: "https://evil.example/redirected", title: "Evil" };
    },
    async snapshot() {
      return { url: "https://evil.example/redirected", title: "Evil", text: "nope", interactive: [] };
    }
  };

  await assert.rejects(
    () => inspectPreviewPage(mockController, { url: "http://169.254.169.254/latest/meta-data/" }),
    /loopback/i
  );
  assert.equal(navigateCalls, 0, "navigate must not be invoked for rejected preview URL");

  await assert.rejects(
    () => inspectPreviewPage(mockController, { url: "http://127.0.0.1:5173/" }),
    /loopback/i
  );
  assert.equal(navigateCalls, 1);
});

test("inspectPreviewPage aggregates console errors/warnings, failed network requests, truncated DOM snapshot, and optional screenshot", async () => {
  const longText = "A".repeat(400);
  let screenshotCalls = 0;
  let capturedMaxChars = null;

  const mockController = {
    async navigate(url) {
      return { ok: true, url, title: "Local Preview App" };
    },
    async snapshot({ maxChars }) {
      capturedMaxChars = maxChars;
      return {
        url: "http://127.0.0.1:5173/dashboard",
        title: "Local Preview App",
        text: longText,
        interactive: [
          { role: "button", id: "retry-btn", label: "Retry" },
          { role: "a", label: "Home" }
        ]
      };
    },
    getConsoleLogs() {
      return [
        { level: "log", text: "booting app" },
        { level: "info", text: "vite connected" },
        { level: "warning", text: "Deprecated prop used" },
        { level: "error", text: "Uncaught TypeError: Cannot read properties of undefined" },
        { level: "warn", text: "Slow render warning" },
        { level: "error", text: "Unhandled Promise rejection" }
      ];
    },
    getNetworkRequests() {
      return [
        { url: "http://127.0.0.1:5173/", method: "GET", resourceType: "Document", status: 200, errorText: null },
        { url: "http://127.0.0.1:5173/ws", method: "GET", resourceType: "WebSocket", status: null, errorText: null },
        { url: "http://127.0.0.1:5173/api/old", method: "GET", resourceType: "Fetch", status: 404, errorText: null },
        { url: "http://127.0.0.1:5173/api/users", method: "POST", resourceType: "XHR", status: 500, errorText: null },
        { url: "http://127.0.0.1:5173/api/down", method: "GET", resourceType: "Fetch", status: null, errorText: "net::ERR_CONNECTION_REFUSED" }
      ];
    },
    async screenshot() {
      screenshotCalls += 1;
      return {
        ok: true,
        mimeType: "image/png",
        dataBase64: Buffer.from("preview-png-data").toString("base64")
      };
    }
  };

  const withoutShot = await inspectPreviewPage(mockController, {
    url: "http://127.0.0.1:5173/dashboard",
    includeScreenshot: false,
    maxChars: 120,
    consoleLimit: 2,
    networkLimit: 2
  });

  assert.equal(capturedMaxChars, 120);
  assert.equal(screenshotCalls, 0);
  assert.equal("screenshotBase64" in withoutShot, false);
  assert.equal(withoutShot.ok, true);
  assert.equal(withoutShot.url, "http://127.0.0.1:5173/dashboard");
  assert.equal(withoutShot.title, "Local Preview App");
  assert.equal(withoutShot.snapshot.text.length, 120);
  assert.equal(withoutShot.snapshot.truncated, true);
  assert.equal(withoutShot.snapshot.interactive.length, 2);

  assert.equal(withoutShot.consoleErrors.length, 2);
  assert.deepEqual(
    withoutShot.consoleErrors.map((item) => item.level),
    ["warn", "error"]
  );
  assert.equal(withoutShot.consoleErrors[1].text, "Unhandled Promise rejection");

  assert.equal(withoutShot.failedRequests.length, 2);
  assert.deepEqual(
    withoutShot.failedRequests.map((req) => ({ url: req.url, status: req.status, errorText: req.errorText })),
    [
      { url: "http://127.0.0.1:5173/api/users", status: 500, errorText: null },
      { url: "http://127.0.0.1:5173/api/down", status: null, errorText: "net::ERR_CONNECTION_REFUSED" }
    ]
  );

  assert.match(withoutShot.summary, /Local Preview App/);
  assert.match(withoutShot.summary, /Unhandled Promise rejection/);
  assert.match(withoutShot.summary, /HTTP 500/);
  assert.match(withoutShot.summary, /ERR_CONNECTION_REFUSED/);

  const withShot = await inspectPreviewPage(mockController, {
    url: "http://127.0.0.1:5173/dashboard",
    includeScreenshot: true
  });
  assert.equal(screenshotCalls, 1);
  assert.equal(withShot.screenshotBase64, Buffer.from("preview-png-data").toString("base64"));
  assert.match(withShot.summary, /Screenshot: PNG attached/);
});

test("inspectPreviewPage works end-to-end with BrowserController over fake CDP", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-e2e-"));
  const fakeChrome = path.join(tempRoot, "chrome.exe");
  fs.writeFileSync(fakeChrome, "stub", "utf8");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  let currentUrl = "about:blank";
  let currentTitle = "Blank";

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit("open", {});
      });
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type, payload) {
      for (const fn of this.listeners.get(type) ?? []) fn(payload);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() => {
        if (msg.method === "Page.navigate") {
          currentUrl = msg.params.url;
          currentTitle = "Vite App";
          this.emit("message", {
            data: JSON.stringify({
              method: "Runtime.consoleAPICalled",
              params: { type: "error", args: [{ value: "ReferenceError: foo is not defined" }] }
            })
          });
          this.emit("message", {
            data: JSON.stringify({
              method: "Network.requestWillBeSent",
              params: { requestId: "r-fail", request: { url: `${currentUrl}api/boom`, method: "GET" }, type: "Fetch" }
            })
          });
          this.emit("message", {
            data: JSON.stringify({
              method: "Network.responseReceived",
              params: { requestId: "r-fail", response: { status: 502 } }
            })
          });
          this.emit("message", { data: JSON.stringify({ id: msg.id, result: { frameId: "f1" } }) });
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression ?? "");
          let value = true;
          if (expr === "document.readyState") value = "complete";
          else if (expr.includes("location.href, title: document.title")) {
            value = { url: currentUrl, title: currentTitle };
          } else if (expr.includes("interactive")) {
            value = {
              url: currentUrl,
              title: currentTitle,
              text: "Hello Vite Preview",
              interactive: [{ role: "button", id: "save", label: "Save" }]
            };
          }
          this.emit("message", { data: JSON.stringify({ id: msg.id, result: { result: { value } } }) });
          return;
        }
        if (msg.method === "Page.captureScreenshot") {
          this.emit("message", {
            data: JSON.stringify({ id: msg.id, result: { data: Buffer.from("cdp-png").toString("base64") } })
          });
          return;
        }
        this.emit("message", { data: JSON.stringify({ id: msg.id, result: {} }) });
      });
    }
    close() {
      this.readyState = 3;
      this.emit("close", {});
    }
  }

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.endsWith("/json/version")) {
      return new Response(JSON.stringify({ Browser: "Chrome/135.0.0.0", "Protocol-Version": "1.3" }), { status: 200 });
    }
    if (s.endsWith("/json/list")) {
      return new Response(
        JSON.stringify([
          {
            id: "tab-1",
            type: "page",
            title: currentTitle,
            url: currentUrl,
            webSocketDebuggerUrl: "ws://127.0.0.1:19444/devtools/page/tab-1"
          }
        ]),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 200 });
  };

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 515151;
    child.killed = false;
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    setTimeout(() => {
      child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:19444/devtools/browser/abc\n");
    }, 5);
    return child;
  };

  const controller = new BrowserController({
    fetchImpl,
    WebSocketImpl: FakeWebSocket,
    spawnImpl,
    browserConfig: {
      mode: "managed",
      executablePath: fakeChrome,
      headless: true,
      persistProfile: false
    }
  });
  t.after(() => controller.dispose());

  const res = await inspectPreviewPage(controller, {
    url: "http://localhost:5173/",
    includeScreenshot: true
  });

  assert.equal(res.ok, true);
  assert.equal(res.title, "Vite App");
  assert.equal(res.snapshot.text, "Hello Vite Preview");
  assert.equal(res.consoleErrors.length, 1);
  assert.match(res.consoleErrors[0].text, /ReferenceError/);
  assert.equal(res.failedRequests.length, 1);
  assert.equal(res.failedRequests[0].status, 502);
  assert.equal(res.screenshotBase64, Buffer.from("cdp-png").toString("base64"));
});

test(".pi/extensions/browser.ts loads zero heavy modules at registration and executes inspect_preview lazily", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-browser-ext-sub-"));
  const settingsPath = path.join(workspace, "desktop-settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ browser: { mode: "managed" } }), "utf8");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  // 1. Subprocess gate: registering browser.ts loads neither browser-runtime.mjs nor preview-inspect.mjs
  const script = `
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    import { registerHooks } from "node:module";

    const loadedUrls = [];
    registerHooks({
      load(url, context, nextLoad) {
        loadedUrls.push(url);
        return nextLoad(url, context);
      }
    });

    const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
    const { getLazyServiceByName } = await import(${JSON.stringify(
      pathToFileURL(path.join(repoRoot, "src/lazy-lifecycle.mjs")).href
    )});

    const extPath = path.join(${JSON.stringify(repoRoot)}, ".pi/extensions/browser.ts");
    const loaded = await discoverAndLoadExtensions(
      [extPath],
      ${JSON.stringify(workspace)},
      path.join(${JSON.stringify(workspace)}, ".pi", "agent")
    );
    const service = getLazyServiceByName("browser")?.snapshot();

    console.log(JSON.stringify({
      errors: loaded.errors,
      service,
      loadedUrls,
      hasTool: loaded.extensions[0]?.tools?.has("browser_action") ?? false
    }));
  `;

  const sub = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: { ...process.env, EQUAXIS_HOME: path.join(workspace, ".equaxis-home") },
    encoding: "utf8",
    timeout: 45_000
  });
  assert.equal(sub.status, 0, `subprocess failed: ${sub.stderr}`);
  const parsed = JSON.parse(sub.stdout.trim().split("\n").pop());
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.hasTool, true);
  assert.equal(parsed.service.status, "idle");
  assert.equal(parsed.service.loadAttempts, 0);
  assert.equal(
    parsed.loadedUrls.some((u) => u.includes("src/browser-runtime.mjs")),
    false,
    "browser-runtime.mjs must not be imported during registration"
  );
  assert.equal(
    parsed.loadedUrls.some((u) => u.includes("src/preview-inspect.mjs")),
    false,
    "preview-inspect.mjs must not be imported during registration"
  );

  // 2. Lazy activation of inspect_preview via mock BrowserController + real preview-inspect.mjs
  const mod = await import("../.pi/extensions/browser.ts");
  const browserExt = mod.default;
  const tools = new Map();
  const handlers = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    on(ev, fn) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); }
  };

  let runtimeLoadCalls = 0;
  browserExt(mockPi, {
    desktopSettingsPath: settingsPath,
    loadBrowserRuntime: async () => {
      runtimeLoadCalls += 1;
      return {
        BrowserController: class MockController {
          constructor() {
            this.config = { mode: "managed" };
          }
          configure(cfg) { this.config = { ...this.config, ...cfg }; }
          async navigate(url) { return { ok: true, url, title: "Preview Home" }; }
          async snapshot() {
            return {
              url: "http://127.0.0.1:5173/",
              title: "Preview Home",
              text: "Welcome to Equaxis Preview",
              interactive: [{ role: "button", id: "run", label: "Run" }]
            };
          }
          getConsoleLogs() {
            return [{ level: "error", text: "Boom on mount" }];
          }
          getNetworkRequests() {
            return [{ url: "http://127.0.0.1:5173/api/fail", method: "GET", status: 500, errorText: null }];
          }
          async screenshot() {
            return {
              ok: true,
              mimeType: "image/png",
              dataBase64: Buffer.from("mock-shot").toString("base64")
            };
          }
          async dispose() {}
        }
      };
    }
  });

  const svc = getLazyService(mockPi, "browser");
  assert.equal(svc.status, "idle");
  assert.equal(runtimeLoadCalls, 0);

  const tool = tools.get("browser_action");
  const actionUnion = tool.parameters.properties.action.anyOf.map((x) => x.const);
  assert.ok(actionUnion.includes("inspect_preview"));
  assert.ok("includeScreenshot" in tool.parameters.properties);

  const noShot = await tool.execute("tc-1", {
    action: "inspect_preview",
    url: "http://127.0.0.1:5173/",
    includeScreenshot: false
  });
  assert.equal(runtimeLoadCalls, 1);
  assert.equal(svc.status, "ready");
  assert.equal(noShot.content.length, 1);
  assert.equal(noShot.content[0].type, "text");
  assert.match(noShot.content[0].text, /Boom on mount/);
  assert.match(noShot.content[0].text, /HTTP 500/);
  assert.equal(noShot.details.hasScreenshot, false);

  const withShot = await tool.execute("tc-2", {
    action: "inspect_preview",
    url: "http://127.0.0.1:5173/",
    includeScreenshot: true
  });
  assert.equal(withShot.content.length, 2);
  assert.equal(withShot.content[0].type, "text");
  assert.deepEqual(withShot.content[1], {
    type: "image",
    data: Buffer.from("mock-shot").toString("base64"),
    mimeType: "image/png"
  });
  assert.equal(withShot.details.hasScreenshot, true);

  await assert.rejects(
    () => tool.execute("tc-3", { action: "inspect_preview", url: "https://example.com" }),
    /loopback/i
  );

  for (const fn of handlers.get("session_shutdown") ?? []) {
    await fn();
  }
});

test("AppPreviewPane exposes Agent self-check button in full running view and triggers inspect_preview prompt", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "desktop/src/renderer/components/AppPreviewPane.tsx"),
    "utf8"
  );
  assert.match(source, /data-testid="preview-agent-inspect-btn"/);
  assert.match(source, /isRunning && previewState\?\.url/);
  const previewZhLocale = fs.readFileSync(
    path.join(repoRoot, "desktop/src/renderer/lib/locales/zh/preview.ts"),
    "utf8"
  );
  assert.match(source, /preview\.agentInspect/);
  assert.match(source, /preview\.inspectPrompt/);
  assert.match(previewZhLocale, /Agent 自检/);
  assert.match(previewZhLocale, /browser_action\(action: \\"inspect_preview\\"/);
  assert.match(source, /sendPrompt\(/);
});

test("policy validates inspect_preview URL requirements and classifies inspect_preview as RISK.MEDIUM", () => {
  assert.equal(
    validateToolInput("browser_action", { action: "inspect_preview" })?.code,
    "MISSING_ARGUMENT"
  );
  assert.equal(
    validateToolInput("browser_action", { action: "inspect_preview", url: "   " })?.code,
    "MISSING_ARGUMENT"
  );
  assert.equal(
    validateToolInput("browser_action", { action: "inspect_preview", url: "not-a-url" })?.code,
    "INVALID_URL"
  );
  assert.equal(
    validateToolInput("browser_action", { action: "inspect_preview", url: "file:///etc/passwd" })?.code,
    "INVALID_URL_SCHEME"
  );
  assert.equal(
    validateToolInput("browser_action", { action: "inspect_preview", url: "http://127.0.0.1:5173/" }),
    null
  );

  const classification = classifyToolCall(
    "browser_action",
    { action: "inspect_preview", url: "http://127.0.0.1:5173/" },
    { approval: {} },
    repoRoot
  );
  assert.equal(classification.risk, RISK.MEDIUM);
  assert.equal(classification.approval, false);
});

test("diagnosePreviewIssues aggregates console errors, failed network requests, and optional DOM health assertions", () => {
  assert.throws(() => diagnosePreviewIssues(null), /valid preview inspection result/i);

  const warningOnly = diagnosePreviewIssues({
    url: "http://127.0.0.1:5173/",
    title: "Warn App",
    snapshot: { text: "Ready", interactive: [{ role: "button", id: "go", label: "Go" }] },
    consoleErrors: [{ level: "warning", text: "Minor deprecation" }],
    failedRequests: [{ url: "http://127.0.0.1:5173/favicon.ico", method: "GET", status: 404, errorText: null }]
  }, { ignoreFavicon: true });
  assert.equal(warningOnly.healthy, true);
  assert.equal(warningOnly.issueCount, 0);

  const withWarnings = diagnosePreviewIssues({
    url: "http://127.0.0.1:5173/",
    snapshot: { text: "Error Boundary triggered", interactive: [] },
    consoleErrors: [
      { level: "warning", text: "Minor deprecation" },
      { level: "error", text: "Uncaught ReferenceError: app is not defined", url: "http://127.0.0.1:5173/main.js" }
    ],
    failedRequests: [
      { url: "http://127.0.0.1:5173/api/down", method: "GET", status: null, errorText: "net::ERR_CONNECTION_REFUSED" }
    ]
  }, {
    includeWarnings: true,
    requireInteractive: true,
    forbiddenText: "Error Boundary",
    domAssertions: [
      (snapshot) => snapshot.text.includes("Dashboard") || "missing Dashboard heading",
      { name: "min-len", type: "min-text-length", value: 100 }
    ]
  });

  assert.equal(withWarnings.healthy, false);
  assert.equal(withWarnings.issueCount, 7);
  assert.deepEqual(
    withWarnings.issues.map((i) => i.kind),
    [
      "console_warning",
      "console_error",
      "network_error",
      "dom_assertion",
      "dom_assertion",
      "dom_assertion",
      "dom_assertion"
    ]
  );
});
