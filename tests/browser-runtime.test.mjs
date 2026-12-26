import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BrowserController,
  clearManagedBrowserProfile,
  detectLocalBrowsers,
  domainMatchesRule,
  probeCdpEndpoint,
  validateBrowserUrl,
  validateCdpEndpoint,
  validateDomainRule
} from "../src/browser-runtime.mjs";
import { waitForDevToolsWebSocketUrl } from "../src/browser-runtime/page-actions.mjs";
import { getLazyService } from "../src/lazy-lifecycle.mjs";
import { evaluateConnectorPolicy } from "../src/harness/loop-guard.mjs";
import { classifyToolCall, RISK, validateToolInput } from "../src/policy.mjs";

function createFakeCdpEnvironment() {
  const events = [];
  const emittedConsole = [];
  const serverPort = 19333;
  let currentUrl = "about:blank";
  let currentTitle = "New Tab";
  let forceRedirectToBlocked = false;
  let redirectTarget = "http://evil.blocked.test/steal";
  const sockets = [];

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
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
      for (const fn of this.listeners.get(type) ?? []) {
        fn(payload);
      }
    }
    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      events.push(msg);
      queueMicrotask(() => {
        if (msg.method === "Page.navigate") {
          currentUrl = forceRedirectToBlocked ? redirectTarget : msg.params.url;
          currentTitle = "Mock Loaded Page";
          this.emit("message", {
            data: JSON.stringify({
              method: "Runtime.consoleAPICalled",
              params: { type: "log", args: [{ value: "hello console" }] }
            })
          });
          this.emit("message", {
            data: JSON.stringify({
              method: "Network.requestWillBeSent",
              params: { requestId: "req-1", request: { url: currentUrl, method: "GET" }, type: "Document" }
            })
          });
          this.emit("message", {
            data: JSON.stringify({
              method: "Network.responseReceived",
              params: { requestId: "req-1", response: { status: 200 } }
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
              text: "Interactive Content",
              interactive: [{ role: "button", id: "submit-btn", label: "Submit" }]
            };
          } else if (expr.includes("scrollIntoView")) {
            value = { found: true, x: 42, y: 84 };
          } else if (expr.includes("focus()")) {
            value = { found: true };
          } else if (expr === "1 + 2") {
            value = 3;
          }
          this.emit("message", { data: JSON.stringify({ id: msg.id, result: { result: { value } } }) });
          return;
        }
        if (msg.method === "Page.captureScreenshot") {
          this.emit("message", {
            data: JSON.stringify({
              id: msg.id,
              result: { data: Buffer.from("fake-png-bytes").toString("base64") }
            })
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
      return new Response(
        JSON.stringify({ Browser: "Chrome/135.0.0.0", "Protocol-Version": "1.3" }),
        { status: 200 }
      );
    }
    if (s.endsWith("/json/list")) {
      return new Response(
        JSON.stringify([
          {
            id: "tab-1",
            type: "page",
            title: currentTitle,
            url: currentUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/page/tab-1`
          }
        ]),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 200 });
  };

  return {
    FakeWebSocket,
    fetchImpl,
    events,
    emittedConsole,
    setForceBlockedRedirect: (flag, target) => {
      forceRedirectToBlocked = flag;
      if (target) redirectTarget = target;
    }
  };
}

test("browser URL, domain allowlist/blocklist, CDP endpoint, and local browser detection checks", () => {
  assert.equal(validateDomainRule("Docs.Example.COM."), "docs.example.com");
  assert.equal(validateDomainRule("*.GitHub.com"), "*.github.com");
  assert.throws(() => validateDomainRule("https://github.com"), /Invalid domain rule/);
  assert.throws(() => validateDomainRule("*"), /too broad/);

  assert.equal(domainMatchesRule("api.github.com", "*.github.com"), true);
  assert.equal(domainMatchesRule("github.com", "*.github.com"), true);
  assert.equal(domainMatchesRule("evilgithub.com", "*.github.com"), false);

  assert.equal(
    validateBrowserUrl("https://api.github.com/repos", {
      allowLocalhost: false,
      allowedDomains: ["*.github.com"],
      blockedDomains: ["blocked.github.com"]
    }),
    "https://api.github.com/repos"
  );
  assert.throws(
    () => validateBrowserUrl("http://127.0.0.1:30142/", { allowLocalhost: false }),
    /disabled/i
  );
  assert.throws(
    () => validateBrowserUrl("https://user:pass@github.com", {}),
    /credentials/i
  );
  assert.throws(
    () => validateBrowserUrl("file:///etc/passwd", {}),
    /Unsupported browser URL protocol/i
  );
  assert.throws(
    () =>
      validateBrowserUrl("https://blocked.github.com/a", {
        allowedDomains: ["*.github.com"],
        blockedDomains: ["blocked.github.com"]
      }),
    /blockedDomains/i
  );
  assert.throws(
    () =>
      validateBrowserUrl("https://other.org/", {
        allowedDomains: ["*.github.com"]
      }),
    /allowedDomains/i
  );

  assert.equal(validateCdpEndpoint("http://127.0.0.1:9222/"), "http://127.0.0.1:9222");
  assert.equal(validateCdpEndpoint("ws://localhost:9222/devtools/browser/1"), "ws://localhost:9222/devtools/browser/1");
  assert.throws(() => validateCdpEndpoint("http://192.168.1.10:9222"), /loopback/i);
  assert.throws(() => validateCdpEndpoint("http://user:pw@127.0.0.1:9222"), /credentials/i);

  const winBrowsers = detectLocalBrowsers({
    platform: "win32",
    env: {
      LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local",
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)"
    },
    existsSync: (p) =>
      p.endsWith("Google\\Chrome\\Application\\chrome.exe") ||
      p.endsWith("Microsoft\\Edge\\Application\\msedge.exe")
  });
  assert.ok(winBrowsers.some((b) => b.id === "chrome"));
  assert.ok(winBrowsers.some((b) => b.id === "edge"));

  const linuxBrowsers = detectLocalBrowsers({
    platform: "linux",
    existsSync: (p) => p === "/usr/bin/chromium" || p === "/usr/bin/google-chrome"
  });
  assert.deepEqual(
    linuxBrowsers.map((b) => b.executablePath),
    ["/usr/bin/google-chrome", "/usr/bin/chromium"]
  );
});

test("probeCdpEndpoint probes real loopback HTTP server and reports failures cleanly", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Browser: "Edge/134.0", "Protocol-Version": "1.3" }));
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "1", type: "page", title: "Home", url: "https://example.com", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }]));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const { port } = server.address();

  const ok = await probeCdpEndpoint(`http://127.0.0.1:${port}`);
  assert.equal(ok.ok, true);
  assert.equal(ok.browserVersion, "Edge/134.0");
  assert.equal(ok.tabs.length, 1);

  const badHost = await probeCdpEndpoint("http://10.0.0.5:9222");
  assert.equal(badHost.ok, false);
  assert.match(badHost.error, /loopback/i);
});

test("BrowserController runs managed & CDP lifecycles, enforces redirect policy, and cleans up temp profile", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-browser-ctrl-"));
  const fakeChrome = path.join(tempRoot, "chrome.exe");
  fs.writeFileSync(fakeChrome, "stub", "utf8");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const env = createFakeCdpEnvironment();
  let spawnCalls = [];
  let killed = false;
  let createdTempProfile = null;

  const spawnImpl = (execPath, args) => {
    spawnCalls.push({ execPath, args });
    const profArg = args.find((a) => a.startsWith("--user-data-dir="));
    createdTempProfile = profArg ? profArg.slice("--user-data-dir=".length) : null;
    if (createdTempProfile && !fs.existsSync(createdTempProfile)) {
      fs.mkdirSync(createdTempProfile, { recursive: true });
    }
    const child = new EventEmitter();
    child.pid = 424242;
    child.killed = false;
    child.stderr = new EventEmitter();
    child.kill = () => {
      killed = true;
      child.killed = true;
    };
    setTimeout(() => {
      child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:19333/devtools/browser/abc\n");
    }, 5);
    return child;
  };

  const controller = new BrowserController({
    fetchImpl: env.fetchImpl,
    WebSocketImpl: env.FakeWebSocket,
    spawnImpl,
    browserConfig: {
      mode: "managed",
      executablePath: fakeChrome,
      headless: true,
      persistProfile: false,
      allowedDomains: ["example.com", "127.0.0.1"],
      blockedDomains: ["evil.blocked.test"]
    },
    proxyConfig: { mode: "custom", proxyUrl: "http://127.0.0.1:7890", noProxy: "localhost,127.0.0.1" }
  });

  const status = await controller.launch();
  assert.equal(status.running, true);
  assert.equal(status.ownedProcess, true);
  assert.ok(spawnCalls[0].args.includes("--headless=new"));
  assert.ok(spawnCalls[0].args.includes("--proxy-server=http://127.0.0.1:7890"));
  assert.ok(spawnCalls[0].args.includes("--proxy-bypass-list=localhost;127.0.0.1"));

  const nav = await controller.navigate("https://example.com/app");
  assert.equal(nav.url, "https://example.com/app");

  const snap = await controller.snapshot();
  assert.equal(snap.text, "Interactive Content");
  assert.equal(snap.interactive[0].id, "submit-btn");

  const beforeClickIdx = env.events.length;
  await controller.click("#submit-btn");
  const clickSeq = env.events.slice(beforeClickIdx);
  const bringFrontIdx = clickSeq.findIndex((e) => e.method === "Page.bringToFront");
  const mouseEvents = clickSeq
    .map((e, idx) => ({ idx, ...e }))
    .filter((e) => e.method === "Input.dispatchMouseEvent");
  assert.ok(bringFrontIdx >= 0, "click() 应先调用 Page.bringToFront 唤醒窗口焦点");
  assert.deepEqual(
    mouseEvents.map((e) => ({
      type: e.params?.type,
      button: e.params?.button,
      buttons: e.params?.buttons
    })),
    [
      { type: "mouseMoved", button: "none", buttons: 0 },
      { type: "mousePressed", button: "left", buttons: 1 },
      { type: "mouseReleased", button: "left", buttons: 0 }
    ]
  );
  assert.ok(bringFrontIdx < mouseEvents[0].idx, "Page.bringToFront 必须早于鼠标派发");
  await controller.fill("#name", "Equaxis");
  await controller.press("Enter");
  await controller.scroll({ deltaY: 200 });
  const shotPath = path.join(tempRoot, "shot.png");
  const shot = await controller.screenshot({ savePath: shotPath });
  assert.equal(fs.existsSync(shotPath), true);
  assert.equal(shot.mimeType, "image/png");
  assert.equal((await controller.evaluate("1 + 2")).value, 3);
  assert.ok(controller.getConsoleLogs().some((l) => l.text.includes("hello console")));
  assert.ok(controller.getNetworkRequests().some((r) => r.status === 200));

  // Redirect landing on a blocked domain must throw and revert page away from blocked host
  env.setForceBlockedRedirect(true, "http://evil.blocked.test/steal");
  await assert.rejects(() => controller.navigate("https://example.com/redir"), /blockedDomains/i);
  env.setForceBlockedRedirect(false);

  await controller.stop();
  assert.equal(killed, true);
  assert.equal(fs.existsSync(createdTempProfile), false);
  assert.equal(controller.getConsoleLogs().length, 0);
  assert.equal(controller.getNetworkRequests().length, 0);

  // Guard clearManagedBrowserProfile against home/root deletion
  await assert.rejects(() => clearManagedBrowserProfile(os.homedir()), /unsafe/i);
  const safeProfile = path.join(tempRoot, "persisted-prof");
  fs.mkdirSync(safeProfile, { recursive: true });
  fs.writeFileSync(path.join(safeProfile, "Cookies"), "secret", "utf8");
  await clearManagedBrowserProfile(safeProfile);
  assert.equal(fs.existsSync(safeProfile), true);
  assert.equal(fs.existsSync(path.join(safeProfile, "Cookies")), false);
});

test(".pi/extensions/browser.ts stays idle on registration, integrates policy & connector governance, and recovers", async (t) => {
  const mod = await import("../.pi/extensions/browser.ts");
  const browserExt = mod.default;
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    on(ev, fn) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); }
  };

  let failLoad = true;
  let disposed = false;
  const tempSettings = path.join(os.tmpdir(), `equaxis-bext-${Date.now()}.json`);
  fs.writeFileSync(tempSettings, JSON.stringify({ browser: { mode: "disabled" } }), "utf8");
  t.after(() => fs.rmSync(tempSettings, { force: true }));

  browserExt(mockPi, {
    desktopSettingsPath: tempSettings,
    loadBrowserRuntime: async () => {
      if (failLoad) throw new Error("browser module offline");
      return {
        BrowserController: class StubController {
          constructor() {
            this.config = { mode: "disabled" };
          }
          configure(cfg) { this.config = { ...this.config, ...cfg }; }
          getStatus() { return { running: false, mode: this.config.mode, tabs: [] }; }
          detectBrowsers() { return []; }
          async dispose() { disposed = true; }
        }
      };
    }
  });

  const svc = getLazyService(mockPi, "browser");
  assert.equal(svc.status, "idle");

  const tool = tools.get("browser_action");
  const degraded = await tool.execute("c1", { action: "status" });
  assert.equal(svc.status, "degraded");
  assert.equal(degraded.details.degraded, true);

  failLoad = false;
  await svc.reset();
  const recovered = await tool.execute("c2", { action: "status" });
  assert.equal(svc.status, "ready");
  assert.equal(recovered.details.mode, "disabled");

  for (const fn of handlers.get("session_shutdown") ?? []) {
    await fn();
  }
  assert.equal(disposed, true);

  // Policy + connector governance alignment
  assert.equal(validateToolInput("browser_action", { action: "navigate" })?.code, "MISSING_ARGUMENT");
  assert.equal(validateToolInput("browser_action", { action: "navigate", url: "file:///a" })?.code, "INVALID_URL_SCHEME");
  assert.equal(validateToolInput("browser_action", { action: "navigate", url: "https://example.com" }), null);
  assert.equal(classifyToolCall("browser_action", { action: "snapshot" }, { approval: {} }, tempSettings).risk, RISK.LOW);
  assert.equal(classifyToolCall("browser_action", { action: "click", selector: "#btn" }, { approval: {} }, tempSettings).risk, RISK.MEDIUM);
  assert.deepEqual(evaluateConnectorPolicy("browser_action", JSON.stringify({ browser: "ask" })), {
    matched: true,
    connector: "browser",
    policy: "ask"
  });
});

test("B-P1-4: clearManagedBrowserProfile 拒绝根目录/主目录/符号链接/越界目录，并安全清理受管子目录", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bprof-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const managedParent = path.join(root, "managed-profiles");
  const outsideTarget = path.join(root, "outside-user-data");
  const insideValid = path.join(managedParent, "default-profile");
  const symlinkProfile = path.join(managedParent, "symlink-profile");

  fs.mkdirSync(managedParent, { recursive: true });
  fs.mkdirSync(outsideTarget, { recursive: true });
  fs.mkdirSync(insideValid, { recursive: true });
  fs.writeFileSync(path.join(outsideTarget, "important.txt"), "keep-me", "utf8");
  fs.writeFileSync(path.join(insideValid, "Cookies"), "stale", "utf8");
  fs.symlinkSync(outsideTarget, symlinkProfile, process.platform === "win32" ? "junction" : "dir");

  await assert.rejects(
    () => clearManagedBrowserProfile(path.parse(root).root),
    /Refusing to clear unsafe/
  );
  await assert.rejects(
    () => clearManagedBrowserProfile(os.homedir()),
    /Refusing to clear unsafe/
  );
  await assert.rejects(
    () => clearManagedBrowserProfile(outsideTarget, { allowedParentDir: managedParent }),
    /must be inside/
  );
  await assert.rejects(
    () => clearManagedBrowserProfile(symlinkProfile, { allowedParentDir: managedParent }),
    /symbolic link|junction/i
  );
  assert.equal(fs.readFileSync(path.join(outsideTarget, "important.txt"), "utf8"), "keep-me");

  const cleared = await clearManagedBrowserProfile(insideValid, { allowedParentDir: managedParent });
  assert.equal(cleared.cleared, true);
  assert.equal(fs.existsSync(path.join(insideValid, "Cookies")), false);
  assert.equal(fs.existsSync(insideValid), true);
});

test("B-P2-3: networkById 有界 FIFO 上限与 stop() 清理，且 waitForDevToolsWebSocketUrl 退出即注销监听器", async (t) => {
  // 1) BrowserController networkById FIFO 上限（<= 500）且 stop() 清空
  const wsSockets = [];
  class BoundCheckWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      wsSockets.push(this);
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
        this.emit("message", { data: JSON.stringify({ id: msg.id, result: {} }) });
      });
    }
    close() {
      this.readyState = 3;
      this.emit("close", {});
    }
  }

  const ctrl = new BrowserController({
    browserConfig: { mode: "cdp", cdpEndpoint: "http://127.0.0.1:19444", allowedDomains: ["example.com"] },
    WebSocketImpl: BoundCheckWebSocket,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return [{ id: "t-bound", type: "page", url: "https://example.com", webSocketDebuggerUrl: "ws://127.0.0.1:19444/devtools/page/t-bound" }];
      }
    })
  });
  await ctrl.openOrPickTarget("http://127.0.0.1:19444");
  const ws = wsSockets.at(-1);
  for (let i = 0; i < 560; i += 1) {
    ws.emit("message", {
      data: JSON.stringify({
        method: "Network.requestWillBeSent",
        params: { requestId: `req-${i}`, request: { url: `https://example.com/${i}`, method: "GET" }, type: "XHR" }
      })
    });
  }
  assert.equal(ctrl.networkById.size, 500, "networkById 必须严格封顶 500 条防止长跑 OOM");
  assert.equal(ctrl.networkById.has("req-0"), false);
  assert.equal(ctrl.networkById.has("req-559"), true);
  await ctrl.stop();
  assert.equal(ctrl.networkById.size, 0, "stop() 后必须清空 networkById");

  // 2) waitForDevToolsWebSocketUrl 无论成功或失败退出都卸载 stderr/stdout/child 监听器
  const makeFakeChild = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout = new EventEmitter();
    return child;
  };
  const countAll = (c) =>
    c.stderr.listenerCount("data") +
    c.stdout.listenerCount("data") +
    c.listenerCount("error") +
    c.listenerCount("exit") +
    c.listenerCount("close");

  const okChild = makeFakeChild();
  const okPromise = waitForDevToolsWebSocketUrl(okChild, 2000);
  assert.ok(countAll(okChild) >= 5);
  okChild.stderr.emit("data", "DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc\n");
  const wsUrl = await okPromise;
  assert.equal(wsUrl, "ws://127.0.0.1:9222/devtools/browser/abc");
  assert.equal(countAll(okChild), 0, "解析成功后必须立即清理全部监听器");

  const errChild = makeFakeChild();
  const errPromise = waitForDevToolsWebSocketUrl(errChild, 2000);
  errChild.emit("error", new Error("spawn EACCES"));
  await assert.rejects(() => errPromise, /spawn EACCES/);
  assert.equal(countAll(errChild), 0, "error 失败退出后必须立即清理全部监听器");
});

test("policy rejects unspecified and IPv4-mapped IPv6 loopback/unspecified addresses when allowLocalhost is false", () => {
  const blockedWhenNoLocalhost = [
    "http://0.0.0.0:8080/",
    "http://[::]:8080/",
    "http://[0:0:0:0:0:0:0:0]:8080/",
    "http://[::ffff:7f00:1]:8080/",
    "http://[::ffff:127.0.0.1]:8080/",
    "http://[::ffff:0:0]:8080/",
    "http://[::ffff:0.0.0.0]:8080/"
  ];
  for (const url of blockedWhenNoLocalhost) {
    assert.throws(
      () => validateBrowserUrl(url, { allowLocalhost: false }),
      /loopback|localhost/i,
      `expected blocked when allowLocalhost=false: ${url}`
    );
  }
  assert.equal(validateBrowserUrl("http://[::ffff:7f00:1]:8080/", { allowLocalhost: true }).startsWith("http://"), true);
  assert.throws(() => validateCdpEndpoint("http://0.0.0.0:9222"), /loopback/i);
  assert.throws(() => validateCdpEndpoint("http://[::]:9222"), /loopback/i);
});

test("killProcessSafe terminates child and grandchild processes on Windows without leaving orphans", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows taskkill /T process-tree order verification");
    return;
  }
  const { spawn } = await import("node:child_process");
  const { killProcessSafe } = await import("../src/browser-runtime/cdp-session.mjs");
  const child = spawn(
    process.execPath,
    [
      "-e",
      "const { spawn } = require('node:child_process'); const gc = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'ignore', windowsHide: true }); console.log(gc.pid); setTimeout(()=>{}, 30000);"
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
  );
  const gcPid = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for grandchild pid")), 5000);
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
      const n = Number(out.trim());
      if (n > 0) {
        clearTimeout(timer);
        resolve(n);
      }
    });
  });
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(isAlive(gcPid), true);
  killProcessSafe(child);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && (isAlive(gcPid) || isAlive(child.pid))) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const gcAlive = isAlive(gcPid);
  if (gcAlive) {
    try { process.kill(gcPid, "SIGKILL"); } catch { /* catch-ok: cleanup fallback */ }
  }
  assert.equal(isAlive(child.pid), false, "managed browser parent must be terminated");
  assert.equal(gcAlive, false, "managed browser grandchild must be terminated (no orphan renderer)");
});

