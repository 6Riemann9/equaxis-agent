import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-preview-mgr-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const { PreviewManager } = await loadMainModule("preview-manager");

const RETRYABLE_RM_ERROR_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * 带指数退避重试的跨平台临时目录清理助手，消除 Windows 子进程刚退出时的句柄释放竞态（EPERM / EBUSY / ENOTEMPTY）。
 */
async function removeDirWithRetry(dirPath, options = {}) {
  if (!dirPath) return;
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 14;
  const baseDelayMs =
    Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0 ? options.baseDelayMs : 25;
  const maxDelayMs =
    Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0 ? options.maxDelayMs : 250;
  const rmImpl =
    options.rmImpl ?? ((target) => fs.promises.rm(target, { recursive: true, force: true }));

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rmImpl(dirPath);
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_ERROR_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      const delayMs = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(1.6, attempt)));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

test("PreviewManager discovers scripts, detects listening URL, buffers logs, and cleans up process tree", async (t) => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-test-"));
  const serverScript = path.join(tempWorkspace, "dev-server.mjs");

  fs.writeFileSync(
    serverScript,
    `
console.log("  VITE v6.2.0  ready in 42 ms");
console.log("  ➜  Local:   http://0.0.0.0:43123/");
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );

  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({
      name: "preview-fixture",
      scripts: {
        test: "echo test",
        dev: "node dev-server.mjs"
      }
    }),
    "utf8"
  );

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    await manager.dispose();
    await removeDirWithRetry(tempWorkspace);
  });

  const initialState = manager.getState(tempWorkspace);
  assert.equal(initialState.status, "stopped");
  assert.equal(initialState.scripts[0]?.name, "dev");

  const events = [];
  const off = manager.onPreviewEvent((state) => events.push(state));

  await manager.start(tempWorkspace, "dev");

  const runningState = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const check = () => {
      const current = manager.getState(tempWorkspace);
      if (current.status === "running" && current.url) {
        resolve(current);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for preview URL. State: ${JSON.stringify(current)}`));
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });

  assert.equal(runningState.url, "http://127.0.0.1:43123/");
  assert.ok(runningState.logs.some((entry) => entry.text.includes("ready in 42 ms")));
  assert.ok(events.some((ev) => ev.status === "running"));

  const stopped = await manager.stop(tempWorkspace);
  off();
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.pid, undefined);
});

test("PreviewManager strips sensitive credentials and bridge token from preview child environment", async (t) => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-env-"));
  const envProbeScript = path.join(tempWorkspace, "probe-env.mjs");

  fs.writeFileSync(
    envProbeScript,
    `
console.log("ENV_PROBE=" + JSON.stringify({
  bridgeToken: process.env.EQUAXIS_DESKTOP_TOKEN ?? null,
  openai: process.env.OPENAI_API_KEY ?? null,
  anthropic: process.env.ANTHROPIC_API_KEY ?? null,
  awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
  safeFlag: process.env.EQUAXIS_PREVIEW_SAFE_FLAG ?? null,
  forceColor: process.env.FORCE_COLOR ?? null
}));
console.log("http://127.0.0.1:43129/");
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );

  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({
      name: "preview-env-fixture",
      scripts: {
        dev: "node probe-env.mjs"
      }
    }),
    "utf8"
  );

  const prevEnv = {
    EQUAXIS_DESKTOP_TOKEN: process.env.EQUAXIS_DESKTOP_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    EQUAXIS_PREVIEW_SAFE_FLAG: process.env.EQUAXIS_PREVIEW_SAFE_FLAG
  };
  process.env.EQUAXIS_DESKTOP_TOKEN = "secret-bridge-token";
  process.env.OPENAI_API_KEY = "sk-test-openai";
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
  process.env.EQUAXIS_PREVIEW_SAFE_FLAG = "kept";

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    try {
      await manager.dispose();
      await removeDirWithRetry(tempWorkspace);
    } finally {
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });

  await manager.start(tempWorkspace, "dev");

  const probeLog = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => {
      const state = manager.getState(tempWorkspace);
      const hit = state.logs.find((entry) => entry.text.includes("ENV_PROBE="));
      if (hit) {
        resolve(hit.text);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for ENV_PROBE log. State: ${JSON.stringify(state)}`));
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });

  const payload = JSON.parse(probeLog.slice(probeLog.indexOf("ENV_PROBE=") + "ENV_PROBE=".length));
  assert.equal(payload.bridgeToken, null);
  assert.equal(payload.openai, null);
  assert.equal(payload.anthropic, null);
  assert.equal(payload.awsSecret, null);
  assert.equal(payload.safeFlag, "kept");
  assert.equal(payload.forceColor, "0");
});

function rawLoopbackRequest({ port, reqPath = "/", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: reqPath,
        headers
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("PreviewManager openTarget serves static HTML and relative assets, handles file:// & quotes, and enforces loopback/path guardrails", async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-static-"));
  const workspace = path.join(baseDir, "ws");
  const subDir = path.join(workspace, "sub dir");
  const outsideDir = path.join(baseDir, "outside");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const snakeHtml = path.join(workspace, "snake.html");
  const styleCss = path.join(workspace, "style.css");
  const appJs = path.join(workspace, "app.js");
  const subIndexHtml = path.join(subDir, "index.html");
  const outsideHtml = path.join(outsideDir, "secret.html");

  fs.writeFileSync(snakeHtml, "<!doctype html><html><body>Snake Game</body></html>", "utf8");
  fs.writeFileSync(styleCss, "body { color: #fff; }", "utf8");
  fs.writeFileSync(appJs, "console.log('snake');", "utf8");
  fs.writeFileSync(subIndexHtml, "<h1>Nested Index</h1>", "utf8");
  fs.writeFileSync(outsideHtml, "<h1>Outside Secret</h1>", "utf8");

  let symlinkCreated = false;
  const escapedLink = path.join(workspace, "escape.html");
  try {
    fs.symlinkSync(outsideHtml, escapedLink);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks
  }

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    await manager.dispose();
    await removeDirWithRetry(baseDir);
  });

  // 1. 相对路径打开静态 HTML，检查 mode/targetPath/revision 与同工作区关联 CSS/JS 资源 MIME 及 Cache-Control
  const s1 = await manager.openTarget(workspace, "snake.html");
  assert.equal(s1.status, "running");
  assert.equal(s1.mode, "static");
  assert.equal(s1.targetPath, "snake.html");
  assert.equal(s1.revision, 1);
  assert.match(s1.url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/snake\.html$/);

  const htmlRes = await fetch(s1.url);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(htmlRes.headers.get("cache-control"), "no-store");
  assert.match(await htmlRes.text(), /Snake Game/);

  const origin = new URL(s1.url).origin;
  const port = Number(new URL(s1.url).port);

  const cssRes = await fetch(`${origin}/style.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

  const jsRes = await fetch(`${origin}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type") ?? "", /application\/javascript/);

  // 2. 路径遍历、符号链接逃逸与非回环 Host 头必须返回 403
  const traversalRes = await rawLoopbackRequest({
    port,
    reqPath: "/%2e%2e/outside/secret.html",
    headers: { Host: `127.0.0.1:${port}` }
  });
  assert.equal(traversalRes.status, 403);

  const badHostRes = await rawLoopbackRequest({
    port,
    reqPath: "/snake.html",
    headers: { Host: `attacker.example:${port}` }
  });
  assert.equal(badHostRes.status, 403);

  if (symlinkCreated) {
    const symlinkRes = await rawLoopbackRequest({
      port,
      reqPath: "/escape.html",
      headers: { Host: `127.0.0.1:${port}` }
    });
    assert.equal(symlinkRes.status, 403);
    await assert.rejects(() => manager.openTarget(workspace, "escape.html"), /outside authorized/i);
  }

  // 3. 支持带引号的 file:// URI 与含空格目录自动加载 index.html，且 revision 递增
  const quotedFileUri = `"${pathToFileURL(snakeHtml).href}"`;
  const s2 = await manager.openTarget(workspace, quotedFileUri);
  assert.equal(s2.mode, "static");
  assert.equal(s2.targetPath, "snake.html");
  assert.equal(s2.revision, 2);

  const s3 = await manager.openTarget(workspace, `"${subDir}"`);
  assert.equal(s3.mode, "static");
  assert.equal(s3.targetPath, "sub dir/index.html");
  assert.equal(s3.revision, 3);
  const subRes = await fetch(s3.url);
  assert.equal(subRes.status, 200);
  assert.match(await subRes.text(), /Nested Index/);

  // 4. 拒绝工作区外路径、不存在文件与非回环远程 URL，且不破坏当前正常运行的静态预览
  await assert.rejects(() => manager.openTarget(workspace, outsideHtml), /outside authorized/i);
  await assert.rejects(() => manager.openTarget(workspace, "../outside/secret.html"), /outside authorized/i);
  await assert.rejects(() => manager.openTarget(workspace, "missing.html"), /does not exist/i);
  await assert.rejects(() => manager.openTarget(workspace, "missing-dir/missing.html"), /does not exist/i);
  await assert.rejects(
    () => manager.openTarget(workspace, path.join(workspace, "abs-missing.html")),
    /does not exist/i
  );
  await assert.rejects(() => manager.openTarget(workspace, "https://example.com/"), /localhost\/loopback/i);
  await assert.rejects(() => manager.openTarget(workspace, "javascript:alert(1)"), /Unsupported preview/i);

  const intactState = manager.getState(workspace);
  assert.equal(intactState.status, "running");
  assert.equal(intactState.url, s3.url);

  // 5. 支持 localhost:port 简写与同源 dev server 保活
  const s4 = await manager.openTarget(workspace, "localhost:45678/game");
  assert.equal(s4.mode, "url");
  assert.equal(s4.url, "http://localhost:45678/game");
  assert.equal(s4.revision, 4);

  // 6. stop() 关闭静态服务后原端口不再响应
  const stopped = await manager.stop(workspace);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.url, undefined);
  await assert.rejects(() => fetch(s3.url));
});

test("PreviewManager openTarget preserves running dev server child when navigating within same origin", async (t) => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-keepalive-"));
  const serverScript = path.join(tempWorkspace, "dev-server.mjs");

  fs.writeFileSync(
    serverScript,
    `
console.log("Local: http://127.0.0.1:44123/");
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({ name: "keepalive-fixture", scripts: { dev: "node dev-server.mjs" } }),
    "utf8"
  );

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    await manager.dispose();
    await removeDirWithRetry(tempWorkspace);
  });

  await manager.start(tempWorkspace, "dev");
  const running = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => {
      const cur = manager.getState(tempWorkspace);
      if (cur.status === "running" && cur.url) {
        resolve(cur);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for dev server. State: ${JSON.stringify(cur)}`));
        return;
      }
      setTimeout(poll, 40);
    };
    poll();
  });

  assert.ok(running.pid);
  const navigated = await manager.openTarget(tempWorkspace, "http://127.0.0.1:44123/play");
  assert.equal(navigated.status, "running");
  assert.equal(navigated.mode, "script");
  assert.equal(navigated.scriptName, "dev");
  assert.equal(navigated.pid, running.pid);
  assert.equal(navigated.url, "http://127.0.0.1:44123/play");
});

test("removeDirWithRetry retries transient EPERM/EBUSY/ENOTEMPTY errors with backoff and surfaces non-retryable errors", async () => {
  const transientCodes = ["EPERM", "EBUSY", "ENOTEMPTY"];
  let attempts = 0;
  await removeDirWithRetry("mock-win-dir", {
    maxAttempts: 6,
    baseDelayMs: 2,
    maxDelayMs: 10,
    rmImpl: async () => {
      if (attempts < transientCodes.length) {
        const err = new Error(`transient ${transientCodes[attempts]}`);
        err.code = transientCodes[attempts];
        attempts += 1;
        throw err;
      }
      attempts += 1;
    }
  });
  assert.equal(attempts, 4);

  // ENOENT 视为已清理完毕，静默返回
  await removeDirWithRetry("missing-dir", {
    rmImpl: async () => {
      const err = new Error("missing");
      err.code = "ENOENT";
      throw err;
    }
  });

  // 不可恢复异常（如 EINVAL）必须立即向上抛出，不做无意义等待
  let fatalAttempts = 0;
  await assert.rejects(
    () =>
      removeDirWithRetry("invalid-dir", {
        maxAttempts: 5,
        baseDelayMs: 50,
        rmImpl: async () => {
          fatalAttempts += 1;
          const err = new Error("invalid path");
          err.code = "EINVAL";
          throw err;
        }
      }),
    /invalid path/
  );
  assert.equal(fatalAttempts, 1);
});

test("PreviewManager buffers split stdout URL chunks without stalling in starting and normalizes Windows cwd keys", async (t) => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-chunk-"));
  const chunkScript = path.join(tempWorkspace, "chunked-server.mjs");

  fs.writeFileSync(
    chunkScript,
    `
process.stdout.write("  ➜  Local:   http://localhost:4");
setTimeout(() => {
  process.stdout.write("3155/\\n");
}, 80);
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({ name: "chunk-fixture", scripts: { dev: "node chunked-server.mjs" } }),
    "utf8"
  );

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    await manager.dispose();
    await removeDirWithRetry(tempWorkspace);
  });

  await manager.start(tempWorkspace, "dev");
  const runningState = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => {
      const current = manager.getState(tempWorkspace);
      if (current.status === "running" && current.url) {
        resolve(current);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for chunked URL. State: ${JSON.stringify(current)}`));
        return;
      }
      setTimeout(poll, 40);
    };
    poll();
  });
  assert.equal(runningState.url, "http://localhost:43155/");

  const altCwd =
    process.platform === "win32" && /^[A-Za-z]:/.test(tempWorkspace)
      ? `${tempWorkspace[0].toLowerCase()}${tempWorkspace.slice(1)}`
      : tempWorkspace;
  assert.equal(manager.getState(altCwd).url, "http://localhost:43155/");
  const stopped = await manager.stop(altCwd);
  assert.equal(stopped.status, "stopped");
  assert.equal(manager.getState(tempWorkspace).status, "stopped");
});
