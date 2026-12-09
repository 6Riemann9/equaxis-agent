import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const {
  readDesktopSettings,
  updateDesktopSettings
} = await loadMainModule("desktop-settings");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");

async function startMockCdpServer() {
  let activeUrl = "about:blank";
  let activeTitle = "Blank";
  const httpServer = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Browser: "Chromium/135.0-Mock", "Protocol-Version": "1.3" }));
      return;
    }
    if (req.url === "/json/list") {
      const addr = httpServer.address();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: "mock-tab-1",
            type: "page",
            title: activeTitle,
            url: activeUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/mock-tab-1`
          }
        ])
      );
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === "Page.navigate") {
        activeUrl = msg.params.url;
        activeTitle = "Desktop Integration Page";
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: "frame-1" } }));
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        const expr = String(msg.params?.expression ?? "");
        const value =
          expr === "document.readyState"
            ? "complete"
            : expr.includes("location.href")
              ? { url: activeUrl, title: activeTitle }
              : null;
        ws.send(JSON.stringify({ id: msg.id, result: { result: { value } } }));
        return;
      }
      if (msg.method === "Page.captureScreenshot") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { data: Buffer.from("desktop-mock-png").toString("base64") }
          })
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const { port } = httpServer.address();
  return {
    port,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise((r) => wss.close(() => httpServer.close(r)));
    }
  };
}

test("desktop-settings strictly validates browser settings, domain rules, and unsafe profile dirs", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-p4-settings-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const settingsFile = path.join(tempDir, "desktop-settings.json");

  const defaults = readDesktopSettings(settingsFile);
  assert.equal(defaults.browser.mode, "managed");
  assert.equal(defaults.browser.cdpEndpoint, "http://127.0.0.1:9222");
  assert.equal(defaults.browser.allowLocalhost, true);
  assert.equal(defaults.browser.useSystemProxy, true);

  // Reject non-loopback CDP endpoint, bad domain rule, and unsafe profileDir
  assert.throws(
    () => updateDesktopSettings({ browser: { cdpEndpoint: "http://example.com:9222" } }, settingsFile),
    /loopback/i
  );
  assert.throws(
    () => updateDesktopSettings({ browser: { cdpEndpoint: "" } }, settingsFile),
    /empty/i
  );
  assert.throws(
    () => updateDesktopSettings({ browser: { allowedDomains: ["https://bad.com/path"] } }, settingsFile),
    /Invalid domain rule/i
  );
  assert.throws(
    () => updateDesktopSettings({ browser: { profileDir: os.homedir() } }, settingsFile),
    /unsafe browser\.profileDir/i
  );

  const customProfile = path.join(tempDir, "custom-prof");
  const updated = updateDesktopSettings(
    {
      browser: {
        mode: "cdp",
        cdpEndpoint: "http://localhost:9229/",
        profileDir: customProfile,
        allowedDomains: ["GitHub.com", "*.docs.dev."],
        blockedDomains: ["bad.github.com"],
        timeoutMs: 999999,
        viewportWidth: 100
      }
    },
    settingsFile
  );
  assert.equal(updated.browser.mode, "cdp");
  assert.equal(updated.browser.cdpEndpoint, "http://localhost:9229");
  assert.deepEqual(updated.browser.allowedDomains, ["github.com", "*.docs.dev"]);
  assert.equal(updated.browser.timeoutMs, 120000);
  assert.equal(updated.browser.viewportWidth, 320);
});

test("DesktopRuntime routes browser RPCs over real CDP/WebSocket and AgentBridge restarts on browser config change", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-p4-rt-"));
  const settingsFile = path.join(tempDir, "settings.json");
  const policiesFile = path.join(tempDir, "policies.json");
  const schedulesFile = path.join(tempDir, "schedules.json");
  const uiStateFile = path.join(tempDir, "ui-state.json");
  const projectsFile = path.join(tempDir, "projects.json");
  const profileDir = path.join(tempDir, "browser-prof");
  const mockCliPath = path.join(tempDir, "mock-cli.mjs");
  const envLogPath = path.join(tempDir, "rpc-browser-env.jsonl");

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import readline from "node:readline";
const logPath = ${JSON.stringify(envLogPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    fs.appendFileSync(logPath, JSON.stringify({
      pid: process.pid,
      browserConfig: process.env.EQUAXIS_DESKTOP_BROWSER_CONFIG ?? null
    }) + "\\n", "utf8");
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const mockCdp = await startMockCdpServer();
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: tempDir,
    settingsFile,
    connectorPoliciesFile: policiesFile,
    schedulesFile,
    uiStateFile,
    projectsFile,
    agentCliPath: mockCliPath,
    autoStartScheduleRunner: false,
    browserControllerOptions: {
      detectImpl: () => [
        { id: "chrome", name: "Mock Chrome", channel: "stable", executablePath: "C:\\Mock\\chrome.exe" }
      ]
    }
  });

  t.after(async () => {
    await runtime.dispose();
    await mockCdp.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const detected = await runtime.invokeRpc("browserDetect", {});
  assert.equal(detected.length, 1);
  assert.equal(detected[0].name, "Mock Chrome");

  await runtime.invokeRpc("settingsUpdate", {
    patch: {
      browser: {
        mode: "cdp",
        cdpEndpoint: `http://127.0.0.1:${mockCdp.port}`,
        profileDir,
        allowedDomains: ["127.0.0.1", "example.com"]
      }
    }
  });

  const badOverrideTest = await runtime.invokeRpc("browserTestConnection", {
    override: { mode: "cdp", cdpEndpoint: "http://evil.remote:9222" }
  });
  assert.equal(badOverrideTest.ok, false);
  assert.match(badOverrideTest.error ?? "", /loopback/i);

  const okTest = await runtime.invokeRpc("browserTestConnection", {});
  assert.equal(okTest.ok, true);
  assert.equal(okTest.browserVersion, "Chromium/135.0-Mock");

  const launched = await runtime.invokeRpc("browserLaunch", {});
  assert.equal(launched.running, true);
  assert.equal(launched.ownedProcess, false);

  const nav = await runtime.invokeRpc("browserNavigate", { url: "https://example.com/p4" });
  assert.equal(nav.url, "https://example.com/p4");

  const shot = await runtime.invokeRpc("browserScreenshot", { fullPage: false });
  assert.equal(shot.mimeType, "image/png");
  assert.match(shot.dataUrl, /^data:image\/png;base64,/);

  const stopped = await runtime.invokeRpc("browserStop", {});
  assert.equal(stopped.running, false);

  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, "State"), "data", "utf8");
  const cleared = await runtime.invokeRpc("browserClearProfile", {});
  assert.equal(cleared.cleared, true);
  assert.equal(fs.existsSync(path.join(profileDir, "State")), false);

  // 非受管子目录（即使通过 settingsUpdate 配置且在同隔离目录内）也拒绝清理
  const sensitiveDocsDir = path.join(tempDir, "sensitive-docs");
  fs.mkdirSync(sensitiveDocsDir, { recursive: true });
  fs.writeFileSync(path.join(sensitiveDocsDir, "notes.txt"), "keep", "utf8");
  await runtime.invokeRpc("settingsUpdate", {
    patch: { browser: { profileDir: sensitiveDocsDir } }
  });
  await assert.rejects(
    () => runtime.invokeRpc("browserClearProfile", {}),
    /must be inside|outside managed/i
  );
  assert.equal(fs.readFileSync(path.join(sensitiveDocsDir, "notes.txt"), "utf8"), "keep");
  await runtime.invokeRpc("settingsUpdate", {
    patch: { browser: { profileDir } }
  });

  // AgentBridge injects EQUAXIS_DESKTOP_BROWSER_CONFIG and restarts process when browser config changes
  const sess = await runtime.sessionsCreate({ cwd: tempDir, permissionMode: "default" });
  await runtime.agentSend({
    sessionId: sess.session.id,
    cwd: tempDir,
    sessionFile: sess.session.path,
    message: "turn 1",
    permissionMode: "default"
  });

  await runtime.invokeRpc("settingsUpdate", {
    patch: { browser: { allowedDomains: ["127.0.0.1", "docs.equaxis.dev"] } }
  });

  await runtime.agentSend({
    sessionId: sess.session.id,
    cwd: tempDir,
    sessionFile: sess.session.path,
    message: "turn 2",
    permissionMode: "default"
  });

  await new Promise((r) => setTimeout(r, 80));

  const records = fs
    .readFileSync(envLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(records.length, 2);
  assert.notEqual(records[1].pid, records[0].pid);
  assert.deepEqual(JSON.parse(records[0].browserConfig).browser.allowedDomains, ["127.0.0.1", "example.com"]);
  assert.deepEqual(JSON.parse(records[1].browserConfig).browser.allowedDomains, ["127.0.0.1", "docs.equaxis.dev"]);
});
