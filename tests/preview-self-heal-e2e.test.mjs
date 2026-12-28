import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { BrowserController } from "../src/browser-runtime.mjs";
import {
  diagnosePreviewIssues,
  inspectPreviewPage,
  runPreviewSelfHealLoop
} from "../src/preview-inspect.mjs";

/**
 * 启动绑定 127.0.0.1 随机端口的真实本地 HTTP 预览服务，
 * 按需从临时目录实时读取 index.html 与 app.js，并提供 /api/data 测试接口。
 */
async function startLocalPreviewServer(workDir) {
  const requestLog = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    const send = (status, contentType, body) => {
      requestLog.push({ method: req.method || "GET", pathname, status });
      res.writeHead(status, {
        "Content-Type": contentType,
        Connection: "close"
      });
      res.end(body);
    };

    if (pathname === "/" || pathname === "/index.html") {
      const htmlPath = path.join(workDir, "index.html");
      if (!fs.existsSync(htmlPath)) {
        send(404, "text/plain; charset=utf-8", "index.html missing");
        return;
      }
      send(200, "text/html; charset=utf-8", fs.readFileSync(htmlPath, "utf8"));
      return;
    }

    if (pathname === "/app.js") {
      const jsPath = path.join(workDir, "app.js");
      if (!fs.existsSync(jsPath)) {
        send(404, "text/plain; charset=utf-8", "app.js missing");
        return;
      }
      send(200, "application/javascript; charset=utf-8", fs.readFileSync(jsPath, "utf8"));
      return;
    }

    if (pathname === "/api/data") {
      send(
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
          ok: true,
          message: "Data loaded: 42 items",
          items: ["alpha", "beta"]
        })
      );
      return;
    }

    if (pathname === "/api/error") {
      send(500, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Server Boom" }));
      return;
    }

    send(404, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: `Not Found: ${pathname}` }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/`;

  return {
    url: baseUrl,
    requestLog,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

/**
 * 构建基于真实 HTTP 拉取与轻量 DOM + vm 执行的受控本地 CDP 环境，
 * 不依赖外部 Chrome，完整驱动 BrowserController 收集 Console 与 Network 诊断事件。
 */
function createHttpBackedBrowserController(tempRoot, { redirectUrl } = {}) {
  const fakeChrome = path.join(tempRoot, "chrome.exe");
  fs.writeFileSync(fakeChrome, "stub", "utf8");

  let currentUrl = "about:blank";
  let currentTitle = "Blank";
  let domState = { text: "", interactive: [] };
  let reqSeq = 0;

  function scanScriptBlocks(input) {
    const lower = input.toLowerCase();
    const collected = [];
    let stripped = "";
    let pos = 0;

    while (pos < input.length) {
      let start = pos;
      let foundStart = -1;
      while (start < lower.length) {
        const idx = lower.indexOf("<script", start);
        if (idx === -1) break;
        const ch = lower[idx + 7] ?? "";
        if (!ch || /[\s>/]/.test(ch)) {
          foundStart = idx;
          break;
        }
        start = idx + 7;
      }
      if (foundStart === -1) {
        stripped += input.slice(pos);
        break;
      }
      const openEnd = input.indexOf(">", foundStart + 7);
      if (openEnd === -1) {
        stripped += input.slice(pos);
        break;
      }
      let closePos = openEnd + 1;
      let foundClose = -1;
      while (closePos < lower.length) {
        const idx = lower.indexOf("</script", closePos);
        if (idx === -1) break;
        const ch = lower[idx + 8] ?? "";
        if (!ch || /[\s>]/.test(ch)) {
          foundClose = idx;
          break;
        }
        closePos = idx + 8;
      }
      if (foundClose === -1) {
        stripped += input.slice(pos, openEnd + 1);
        pos = openEnd + 1;
        continue;
      }
      const closeEnd = input.indexOf(">", foundClose + 8);
      if (closeEnd === -1) {
        stripped += input.slice(pos, foundClose);
        break;
      }
      collected.push({
        attrs: input.slice(foundStart + 7, openEnd),
        body: input.slice(openEnd + 1, foundClose)
      });
      stripped += `${input.slice(pos, foundStart)} `;
      pos = closeEnd + 1;
    }

    return { stripped, collected };
  }

  function parseHtmlState(html) {
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html);
    const title = titleMatch ? titleMatch[1].trim() : "";

    const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    const bodyHtml = bodyMatch ? bodyMatch[1] : html;
    const bodyWithoutScripts = scanScriptBlocks(bodyHtml).stripped;

    const elements = new Map();
    const openIdRe = /<([a-z0-9-]+)\b([^>]*\bid=["']([^"']+)["'][^>]*)>/gi;
    let m;
    while ((m = openIdRe.exec(bodyWithoutScripts)) !== null) {
      const tag = m[1].toLowerCase();
      const id = m[3];
      const contentStart = m.index + m[0].length;
      const openTagRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
      const closeTagRe = new RegExp(`</${tag}>`, "gi");
      let depth = 1;
      let cursor = contentStart;
      let endIdx = contentStart;
      while (depth > 0 && cursor < bodyWithoutScripts.length) {
        openTagRe.lastIndex = cursor;
        closeTagRe.lastIndex = cursor;
        const nextOpen = openTagRe.exec(bodyWithoutScripts);
        const nextClose = closeTagRe.exec(bodyWithoutScripts);
        if (!nextClose) break;
        if (nextOpen && nextOpen.index < nextClose.index) {
          depth += 1;
          cursor = nextOpen.index + nextOpen[0].length;
        } else {
          depth -= 1;
          endIdx = nextClose.index;
          cursor = nextClose.index + nextClose[0].length;
        }
      }
      const rawInner = bodyWithoutScripts.slice(contentStart, endIdx);
      const innerText = rawInner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      elements.set(`#${id}`, {
        id,
        tagName: tag,
        textContent: innerText
      });
    }

    const interactive = [];
    const buttonRe = /<button([^>]*)>([\s\S]*?)<\/button>/gi;
    while ((m = buttonRe.exec(bodyWithoutScripts)) !== null) {
      const idMatch = /\bid=["']([^"']+)["']/i.exec(m[1]);
      const label = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      interactive.push({
        role: "button",
        ...(idMatch ? { id: idMatch[1] } : {}),
        label
      });
    }

    const linkRe = /<a([^>]*\bhref=["'][^"']+["'][^>]*)>([\s\S]*?)<\/a>/gi;
    while ((m = linkRe.exec(bodyWithoutScripts)) !== null) {
      const idMatch = /\bid=["']([^"']+)["']/i.exec(m[1]);
      const label = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      interactive.push({
        role: "a",
        ...(idMatch ? { id: idMatch[1] } : {}),
        label
      });
    }

    const staticText = bodyWithoutScripts
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const scripts = [];
    for (const item of scanScriptBlocks(html).collected) {
      const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(item.attrs);
      if (srcMatch) {
        scripts.push({ type: "external", src: srcMatch[1] });
      } else if (item.body.trim()) {
        scripts.push({ type: "inline", code: item.body });
      }
    }

    return { title, staticText, elements, interactive, scripts };
  }

  async function loadAndExecutePage(ws, targetUrl) {
    if (redirectUrl) {
      currentUrl = redirectUrl;
      currentTitle = "Redirected";
      domState = { text: "Redirected", interactive: [] };
      return;
    }

    currentUrl = targetUrl;
    const docReqId = `req-${++reqSeq}`;
    ws.emit("message", {
      data: JSON.stringify({
        method: "Network.requestWillBeSent",
        params: { requestId: docReqId, request: { url: targetUrl, method: "GET" }, type: "Document" }
      })
    });

    const docRes = await globalThis.fetch(targetUrl);
    ws.emit("message", {
      data: JSON.stringify({
        method: "Network.responseReceived",
        params: { requestId: docReqId, response: { status: docRes.status } }
      })
    });

    const html = await docRes.text();
    const parsed = parseHtmlState(html);
    currentTitle = parsed.title;

    const pendingFetches = [];
    const emitConsole = (level, args) => {
      ws.emit("message", {
        data: JSON.stringify({
          method: "Runtime.consoleAPICalled",
          params: {
            type: level,
            args: args.map((val) => ({ value: typeof val === "string" ? val : String(val) }))
          }
        })
      });
    };

    const pageConsole = {
      log: (...args) => emitConsole("log", args),
      info: (...args) => emitConsole("info", args),
      warn: (...args) => emitConsole("warning", args),
      error: (...args) => emitConsole("error", args)
    };

    const pageDocument = {
      title: parsed.title,
      querySelector(selector) {
        return parsed.elements.get(selector) ?? null;
      }
    };

    const pageFetch = (input, init = {}) => {
      const resolved = new URL(String(input), targetUrl).toString();
      const method = String(init?.method ?? "GET").toUpperCase();
      const reqId = `req-${++reqSeq}`;
      ws.emit("message", {
        data: JSON.stringify({
          method: "Network.requestWillBeSent",
          params: { requestId: reqId, request: { url: resolved, method }, type: "Fetch" }
        })
      });

      const task = globalThis
        .fetch(resolved, init)
        .then((resp) => {
          ws.emit("message", {
            data: JSON.stringify({
              method: "Network.responseReceived",
              params: { requestId: reqId, response: { status: resp.status } }
            })
          });
          return resp;
        })
        .catch((err) => {
          ws.emit("message", {
            data: JSON.stringify({
              method: "Network.loadingFailed",
              params: { requestId: reqId, errorText: err instanceof Error ? err.message : String(err) }
            })
          });
          throw err;
        });

      pendingFetches.push(task);
      return task;
    };

    const sandbox = {
      console: pageConsole,
      document: pageDocument,
      fetch: pageFetch,
      window: { location: { href: targetUrl } },
      Error,
      TypeError,
      ReferenceError
    };

    for (const script of parsed.scripts) {
      let code = script.code ?? "";
      let scriptFilename = targetUrl;

      if (script.type === "external") {
        const scriptUrl = new URL(script.src, targetUrl).toString();
        scriptFilename = scriptUrl;
        const sReqId = `req-${++reqSeq}`;
        ws.emit("message", {
          data: JSON.stringify({
            method: "Network.requestWillBeSent",
            params: { requestId: sReqId, request: { url: scriptUrl, method: "GET" }, type: "Script" }
          })
        });

        try {
          const sRes = await globalThis.fetch(scriptUrl);
          ws.emit("message", {
            data: JSON.stringify({
              method: "Network.responseReceived",
              params: { requestId: sReqId, response: { status: sRes.status } }
            })
          });
          if (!sRes.ok) {
            emitConsole("error", [`Failed to load script ${scriptUrl}: HTTP ${sRes.status}`]);
            continue;
          }
          code = await sRes.text();
        } catch (err) {
          ws.emit("message", {
            data: JSON.stringify({
              method: "Network.loadingFailed",
              params: { requestId: sReqId, errorText: err instanceof Error ? err.message : String(err) }
            })
          });
          continue;
        }
      }

      try {
        vm.runInNewContext(code, sandbox, { filename: scriptFilename });
      } catch (err) {
        const errText = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        emitConsole("error", [`Uncaught ${errText}`]);
      }
    }

    if (pendingFetches.length > 0) {
      await Promise.allSettled(pendingFetches);
      // 等待微任务链中 .then() 更新 DOM 或打印错误完成
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    const dynamicSegments = [...parsed.elements.values()]
      .map((el) => el.textContent)
      .filter(Boolean);
    const mergedText = [parsed.staticText, ...dynamicSegments].filter(Boolean).join(" ").trim();
    domState = {
      text: mergedText,
      interactive: parsed.interactive
    };
  }

  class LocalHttpCdpWebSocket {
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
      for (const fn of this.listeners.get(type) ?? []) {
        fn(payload);
      }
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === "Page.navigate") {
        loadAndExecutePage(this, msg.params.url)
          .then(() => {
            this.emit("message", { data: JSON.stringify({ id: msg.id, result: { frameId: "main-frame" } }) });
          })
          .catch((err) => {
            this.emit("message", {
              data: JSON.stringify({
                id: msg.id,
                error: { message: err instanceof Error ? err.message : String(err) }
              })
            });
          });
        return;
      }

      queueMicrotask(() => {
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
              text: domState.text,
              interactive: domState.interactive
            };
          }
          this.emit("message", { data: JSON.stringify({ id: msg.id, result: { result: { value } } }) });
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
      return new Response(JSON.stringify({ Browser: "Chrome/135.0.0.0", "Protocol-Version": "1.3" }), {
        status: 200
      });
    }
    if (s.endsWith("/json/list")) {
      return new Response(
        JSON.stringify([
          {
            id: "preview-tab-1",
            type: "page",
            title: currentTitle,
            url: currentUrl,
            webSocketDebuggerUrl: "ws://127.0.0.1:19555/devtools/page/preview-tab-1"
          }
        ]),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 200 });
  };

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 525252;
    child.killed = false;
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
    };
    setTimeout(() => {
      child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:19555/devtools/browser/local\n");
    }, 5);
    return child;
  };

  return new BrowserController({
    fetchImpl,
    WebSocketImpl: LocalHttpCdpWebSocket,
    spawnImpl,
    browserConfig: {
      mode: "managed",
      executablePath: fakeChrome,
      headless: true,
      persistProfile: false
    }
  });
}

test("E2E 自修闭环：真实 127.0.0.1 HTTP 服务 + CDP BrowserController 捕获 Console Error 与 404，自动修改源码并二次复测通过", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-self-heal-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const htmlPath = path.join(workDir, "index.html");
  const jsPath = path.join(workDir, "app.js");

  // 初始植入缺陷：1) 缺少 #dashboard-panel 与交互按钮；2) app.js 触发 console.error 并请求 404 接口 /api/missing-data
  fs.writeFileSync(
    htmlPath,
    `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>Equaxis Preview App</title>
  </head>
  <body>
    <main id="app">
      <h1>Preview Dashboard</h1>
      <div id="status">Loading...</div>
    </main>
    <script src="/app.js"></script>
  </body>
</html>
`,
    "utf8"
  );

  fs.writeFileSync(
    jsPath,
    `(function () {
  var panel = document.querySelector("#dashboard-panel");
  if (!panel) {
    console.error("Missing required DOM element #dashboard-panel");
  } else {
    panel.textContent = "Dashboard Ready";
  }

  fetch("/api/missing-data")
    .then(function (res) {
      if (!res.ok) {
        document.querySelector("#status").textContent = "API Error " + res.status;
        return null;
      }
      return res.json();
    })
    .then(function (data) {
      if (data && data.message) {
        document.querySelector("#status").textContent = data.message;
      }
    });
})();
`,
    "utf8"
  );

  const server = await startLocalPreviewServer(workDir);
  t.after(() => server.close());

  const controller = createHttpBackedBrowserController(workDir);
  t.after(() => controller.dispose());

  const observedAttempts = [];
  const appliedFixes = [];

  const result = await runPreviewSelfHealLoop({
    controller,
    url: server.url,
    maxAttempts: 3,
    inspectOptions: {
      requireNonEmptyText: true,
      requireInteractive: true,
      requiredText: ["Dashboard Ready", "Data loaded: 42 items"],
      domAssertions: [
        {
          name: "refresh-button-exists",
          role: "button",
          id: "refresh-btn",
          label: "Refresh"
        }
      ]
    },
    onDiagnose(diagnosis, attempt) {
      observedAttempts.push({
        attempt,
        healthy: diagnosis.healthy,
        issueCount: diagnosis.issueCount,
        kinds: diagnosis.issues.map((i) => i.kind)
      });
    },
    async applyFix(diagnosis, attempt) {
      appliedFixes.push({ attempt, repairPrompt: diagnosis.repairPrompt });

      // 依据诊断结果真实修改临时目录中的源码文件
      const hasMissingDomOrInteractive = diagnosis.issues.some(
        (item) =>
          (item.kind === "console_error" && item.message.includes("#dashboard-panel")) ||
          item.kind === "dom_assertion"
      );
      if (hasMissingDomOrInteractive) {
        const prevHtml = fs.readFileSync(htmlPath, "utf8");
        const fixedHtml = prevHtml.replace(
          `<div id="status">Loading...</div>`,
          `<div id="status">Loading...</div>\n      <div id="dashboard-panel"></div>\n      <button id="refresh-btn">Refresh</button>`
        );
        fs.writeFileSync(htmlPath, fixedHtml, "utf8");
      }

      const has404 = diagnosis.issues.some(
        (item) => item.kind === "network_error" && item.detail?.status === 404
      );
      if (has404) {
        const prevJs = fs.readFileSync(jsPath, "utf8");
        fs.writeFileSync(jsPath, prevJs.replace("/api/missing-data", "/api/data"), "utf8");
      }

      return { fixedFiles: ["index.html", "app.js"] };
    }
  });

  // 1. 验证第 1 轮精准捕获 Console Error + HTTP 404 + DOM 健康断言
  assert.equal(result.initialDiagnosis.healthy, false);
  const initialKinds = new Set(result.initialDiagnosis.issues.map((i) => i.kind));
  assert.equal(initialKinds.has("console_error"), true);
  assert.equal(initialKinds.has("network_error"), true);
  assert.equal(initialKinds.has("dom_assertion"), true);

  const consoleIssue = result.initialDiagnosis.issues.find((i) => i.kind === "console_error");
  assert.match(consoleIssue.message, /#dashboard-panel/);

  const networkIssue = result.initialDiagnosis.issues.find((i) => i.kind === "network_error");
  assert.equal(networkIssue.detail.status, 404);
  assert.match(networkIssue.detail.url, /\/api\/missing-data$/);
  assert.match(result.initialDiagnosis.repairPrompt, /console=1, network=1/);

  // 2. 验证自动修复与第 2 轮复测完全健康
  assert.equal(appliedFixes.length, 1);
  assert.equal(result.healed, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.history.length, 2);
  assert.equal(result.history[0].fixApplied, true);
  assert.deepEqual(result.history[0].fixResult, { fixedFiles: ["index.html", "app.js"] });
  assert.equal(result.history[1].fixApplied, false);

  assert.equal(result.finalDiagnosis.healthy, true);
  assert.equal(result.finalDiagnosis.issueCount, 0);
  assert.deepEqual(result.finalDiagnosis.issues, []);
  assert.equal(result.finalDiagnosis.repairPrompt, "");

  const secondInspect = result.history[1].inspectResult;
  assert.equal(secondInspect.consoleErrors.length, 0);
  assert.equal(secondInspect.failedRequests.length, 0);
  assert.match(secondInspect.snapshot.text, /Dashboard Ready/);
  assert.match(secondInspect.snapshot.text, /Data loaded: 42 items/);
  assert.equal(secondInspect.snapshot.interactive.length, 1);
  assert.equal(secondInspect.snapshot.interactive[0].id, "refresh-btn");

  // 3. 验证真实 HTTP 服务器收到了第 1 轮 404 与第 2 轮 200 请求
  assert.ok(
    server.requestLog.some((r) => r.pathname === "/api/missing-data" && r.status === 404),
    "HTTP server must observe initial 404 request"
  );
  assert.ok(
    server.requestLog.some((r) => r.pathname === "/api/data" && r.status === 200),
    "HTTP server must observe fixed 200 /api/data request"
  );
  assert.equal(observedAttempts.length, 2);
});

test("E2E 自修闭环：捕获未捕获运行时异常（TypeError/SyntaxError）并在修复后恢复健康", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-runtime-err-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const htmlPath = path.join(workDir, "index.html");
  const jsPath = path.join(workDir, "app.js");

  fs.writeFileSync(
    htmlPath,
    `<!doctype html>
<html>
  <head><title>Runtime Crash Test</title></head>
  <body>
    <div id="mount"></div>
    <script src="/app.js"></script>
  </body>
</html>`,
    "utf8"
  );

  // 初始 JS 含语法错误，导致脚本无法挂载内容
  fs.writeFileSync(jsPath, `const broken = (;`, "utf8");

  const server = await startLocalPreviewServer(workDir);
  t.after(() => server.close());

  const controller = createHttpBackedBrowserController(workDir);
  t.after(() => controller.dispose());

  const result = await runPreviewSelfHealLoop({
    controller,
    url: server.url,
    maxAttempts: 3,
    inspectOptions: {
      requireNonEmptyText: true,
      requiredText: "Mounted Successfully"
    },
    applyFix() {
      fs.writeFileSync(
        jsPath,
        `document.querySelector("#mount").textContent = "Mounted Successfully";`,
        "utf8"
      );
    }
  });

  assert.equal(result.initialDiagnosis.healthy, false);
  const syntaxIssue = result.initialDiagnosis.issues.find((i) => i.kind === "console_error");
  assert.ok(syntaxIssue, "must detect SyntaxError console issue");
  assert.equal(syntaxIssue.detail.isRuntimeException, true);
  assert.match(syntaxIssue.message, /SyntaxError/i);

  assert.equal(result.healed, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.finalDiagnosis.healthy, true);
});

test("达到 maxAttempts 上限时安全止损，并对 maxAttempts 强制执行 1..10 夹紧防死循环", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-max-attempts-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  fs.writeFileSync(
    path.join(workDir, "index.html"),
    `<!doctype html><html><head><title>Unfixed App</title></head><body><div>Still Broken</div><script src="/app.js"></script></body></html>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, "app.js"),
    `console.error("Persistent runtime failure"); fetch("/api/never-fixed");`,
    "utf8"
  );

  const server = await startLocalPreviewServer(workDir);
  t.after(() => server.close());

  const controller = createHttpBackedBrowserController(workDir);
  t.after(() => controller.dispose());

  let fixCalls = 0;
  const stopped = await runPreviewSelfHealLoop({
    controller,
    url: server.url,
    maxAttempts: 2,
    applyFix() {
      fixCalls += 1;
      // 故意不修复问题，触发止损
    }
  });

  assert.equal(stopped.healed, false);
  assert.equal(stopped.attempts, 2);
  assert.equal(stopped.history.length, 2);
  assert.equal(fixCalls, 1);
  assert.equal(stopped.history[0].fixApplied, true);
  assert.equal(stopped.history[1].fixApplied, false);
  assert.equal(stopped.finalDiagnosis.healthy, false);
  assert.equal(stopped.finalDiagnosis.issueCount, 2);

  // maxAttempts 下限夹紧（0 / 负数 -> 1）
  let lowerFixCalls = 0;
  const clampedLow = await runPreviewSelfHealLoop({
    controller,
    url: server.url,
    maxAttempts: 0,
    applyFix() {
      lowerFixCalls += 1;
    }
  });
  assert.equal(clampedLow.healed, false);
  assert.equal(clampedLow.attempts, 1);
  assert.equal(lowerFixCalls, 0);

  // maxAttempts 上限夹紧（99 -> 10）
  let highInspectCount = 0;
  let highFixCalls = 0;
  const neverFixedMockController = {
    async navigate(url) {
      highInspectCount += 1;
      return { ok: true, url, title: "Broken" };
    },
    async snapshot() {
      return { url: "http://127.0.0.1:3000/", title: "Broken", text: "Broken", interactive: [] };
    },
    getConsoleLogs() {
      return [{ level: "error", text: "Always failing" }];
    },
    getNetworkRequests() {
      return [];
    }
  };
  const clampedHigh = await runPreviewSelfHealLoop({
    controller: neverFixedMockController,
    url: "http://127.0.0.1:3000/",
    maxAttempts: 99,
    applyFix() {
      highFixCalls += 1;
    }
  });
  assert.equal(clampedHigh.healed, false);
  assert.equal(clampedHigh.attempts, 10);
  assert.equal(highInspectCount, 10);
  assert.equal(highFixCalls, 9);
});

test("拒绝非回环地址、危险协议、带凭据 URL 以及导航后的非回环重定向", async (t) => {
  let navigateCalls = 0;
  let fixCalls = 0;
  const mockController = {
    async navigate() {
      navigateCalls += 1;
      return { ok: true, url: "http://127.0.0.1:3000/", title: "OK" };
    },
    async snapshot() {
      return { url: "http://127.0.0.1:3000/", title: "OK", text: "OK", interactive: [] };
    }
  };

  const blockedUrls = [
    "https://example.com/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1:8080/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "http://user:pass@127.0.0.1:3000/"
  ];

  for (const badUrl of blockedUrls) {
    await assert.rejects(
      () =>
        runPreviewSelfHealLoop({
          controller: mockController,
          url: badUrl,
          applyFix() {
            fixCalls += 1;
          }
        }),
      /loopback|protocol|credentials|invalid|non-empty/i,
      `Expected non-loopback or unsafe URL to be rejected: ${badUrl}`
    );
  }
  assert.equal(navigateCalls, 0);
  assert.equal(fixCalls, 0);

  // 验证真实 BrowserController 在导航被重定向至外网域名时也会拦截并中止自修闭环
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-redirect-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const redirectController = createHttpBackedBrowserController(tempRoot, {
    redirectUrl: "https://evil.example.com/steal"
  });
  t.after(() => redirectController.dispose());

  let redirectFixCalls = 0;
  await assert.rejects(
    () =>
      runPreviewSelfHealLoop({
        controller: redirectController,
        url: "http://127.0.0.1:5173/",
        applyFix() {
          redirectFixCalls += 1;
        }
      }),
    /loopback/i
  );
  assert.equal(redirectFixCalls, 0);
});

test("页面首轮即健康时直接通过且不触发 applyFix，并兼容 inspectPreviewPage + diagnosePreviewIssues 独立调用", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-healthy-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  fs.writeFileSync(
    path.join(workDir, "index.html"),
    `<!doctype html>
<html>
  <head><title>Healthy App</title></head>
  <body>
    <div id="status">Loading...</div>
    <button id="ok-btn">Submit</button>
    <script src="/app.js"></script>
  </body>
</html>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(workDir, "app.js"),
    `fetch("/api/data").then(function (r) { return r.json(); }).then(function (d) { document.querySelector("#status").textContent = d.message; });`,
    "utf8"
  );

  const server = await startLocalPreviewServer(workDir);
  t.after(() => server.close());

  const controller = createHttpBackedBrowserController(workDir);
  t.after(() => controller.dispose());

  const directInspect = await inspectPreviewPage(controller, { url: server.url });
  const directDiag = diagnosePreviewIssues(directInspect, {
    requireNonEmptyText: true,
    requireInteractive: true,
    requiredText: "Data loaded: 42 items"
  });
  assert.equal(directDiag.healthy, true);
  assert.equal(directDiag.issueCount, 0);
  assert.equal(directDiag.repairPrompt, "");

  let fixCalls = 0;
  const loopRes = await runPreviewSelfHealLoop({
    controller,
    url: server.url,
    inspectOptions: {
      requireNonEmptyText: true,
      requireInteractive: true,
      requiredText: "Data loaded: 42 items"
    },
    applyFix() {
      fixCalls += 1;
    }
  });

  assert.equal(loopRes.healed, true);
  assert.equal(loopRes.attempts, 1);
  assert.equal(fixCalls, 0);
  assert.equal(loopRes.initialDiagnosis, loopRes.finalDiagnosis);
  assert.equal(loopRes.history.length, 1);
  assert.equal(loopRes.history[0].fixApplied, false);
});

test("AT-ECO-06 回归：BrowserController 捕获 CDP Runtime.exceptionThrown（无 console.error）并驱动 diagnosePreviewIssues 与自修恢复", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-cdp-exc-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const fakeChrome = path.join(workDir, "chrome.exe");
  fs.writeFileSync(fakeChrome, "stub", "utf8");

  let pageBroken = true;
  let currentUrl = "about:blank";
  let currentTitle = "Uncaught Exception Page";

  class ExceptionEmittingCdpWebSocket {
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
          if (pageBroken) {
            // 仅触发真实 Chromium CDP Runtime.exceptionThrown，绝不调用 Runtime.consoleAPICalled
            this.emit("message", {
              data: JSON.stringify({
                method: "Runtime.exceptionThrown",
                params: {
                  timestamp: Date.now(),
                  exceptionDetails: {
                    exceptionId: 1,
                    text: "Uncaught",
                    lineNumber: 0,
                    columnNumber: 34,
                    url: `${currentUrl}app.js`,
                    exception: {
                      type: "object",
                      subtype: "error",
                      className: "TypeError",
                      description: "TypeError: Cannot read properties of undefined (reading 'boom')"
                    }
                  }
                }
              })
            });
            // 额外覆盖 throw 字符串字面量且仅在 stackTrace.callFrames 带位置信息的场景
            this.emit("message", {
              data: JSON.stringify({
                method: "Runtime.exceptionThrown",
                params: {
                  timestamp: Date.now(),
                  exceptionDetails: {
                    exceptionId: 2,
                    text: "Uncaught (in promise)",
                    stackTrace: {
                      callFrames: [
                        { url: `${currentUrl}worker.js`, lineNumber: 12, columnNumber: 7 }
                      ]
                    },
                    exception: {
                      type: "string",
                      value: "custom_async_failure"
                    }
                  }
                }
              })
            });
          }
          this.emit("message", { data: JSON.stringify({ id: msg.id, result: { frameId: "main" } }) });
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
              text: pageBroken ? "Buggy App" : "Healthy App",
              interactive: [{ role: "button", id: "go", label: "Go" }]
            };
          }
          this.emit("message", { data: JSON.stringify({ id: msg.id, result: { result: { value } } }) });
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
            id: "exc-tab-1",
            type: "page",
            title: currentTitle,
            url: currentUrl,
            webSocketDebuggerUrl: "ws://127.0.0.1:19566/devtools/page/exc-tab-1"
          }
        ]),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 200 });
  };

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 525299;
    child.killed = false;
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    setTimeout(() => {
      child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:19566/devtools/browser/local\n");
    }, 5);
    return child;
  };

  const controller = new BrowserController({
    fetchImpl,
    WebSocketImpl: ExceptionEmittingCdpWebSocket,
    spawnImpl,
    browserConfig: {
      mode: "managed",
      executablePath: fakeChrome,
      headless: true,
      persistProfile: false
    }
  });
  t.after(() => controller.dispose());

  const loopRes = await runPreviewSelfHealLoop({
    controller,
    url: "http://127.0.0.1:19567/",
    maxAttempts: 2,
    applyFix() {
      pageBroken = false;
    }
  });

  assert.equal(loopRes.initialDiagnosis.healthy, false);
  assert.equal(loopRes.initialDiagnosis.issueCount, 2);
  const [firstIssue, secondIssue] = loopRes.initialDiagnosis.issues;
  assert.equal(firstIssue.kind, "console_error");
  assert.equal(firstIssue.detail.isRuntimeException, true);
  assert.match(firstIssue.detail.text, /TypeError.*boom/);
  assert.equal(firstIssue.detail.url, "http://127.0.0.1:19567/app.js");
  assert.equal(firstIssue.detail.lineNumber, 0);
  assert.equal(firstIssue.detail.columnNumber, 34);

  assert.equal(secondIssue.kind, "console_error");
  assert.equal(secondIssue.detail.isRuntimeException, true);
  assert.match(secondIssue.detail.text, /Uncaught \(in promise\) custom_async_failure/);
  assert.equal(secondIssue.detail.url, "http://127.0.0.1:19567/worker.js");
  assert.equal(secondIssue.detail.lineNumber, 12);
  assert.equal(secondIssue.detail.columnNumber, 7);

  assert.equal(loopRes.healed, true);
  assert.equal(loopRes.attempts, 2);
  assert.equal(loopRes.finalDiagnosis.healthy, true);
  assert.equal(loopRes.finalDiagnosis.issueCount, 0);
});
