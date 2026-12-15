import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-bridge-server-suite-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const {
  isLoopbackHostHeader,
  isLoopbackOriginAllowed,
  shouldDisableBridgePaAutoStart,
  startDesktopBridgeServer,
  validateLoopbackRequestHeaders
} = await loadMainModule("bridge-server");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");

function rawHttpRequest({ port, method = "GET", path = "/api/health", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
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
    if (body) req.write(body);
    req.end();
  });
}

test("loopback Host and Origin header validators block DNS rebinding & cross-site requests", () => {
  assert.equal(isLoopbackHostHeader("127.0.0.1:30142"), true);
  assert.equal(isLoopbackHostHeader("localhost:5173"), true);
  assert.equal(isLoopbackHostHeader("[::1]:30142"), true);
  assert.equal(isLoopbackHostHeader(undefined), false);
  assert.equal(isLoopbackHostHeader("evil.com:30142"), false);
  assert.equal(isLoopbackHostHeader("127.0.0.1.evil.com"), false);
  assert.equal(isLoopbackHostHeader("192.168.1.50:30142"), false);
  assert.equal(isLoopbackHostHeader("user@127.0.0.1:30142"), false);

  assert.equal(isLoopbackOriginAllowed(undefined), true);
  assert.equal(isLoopbackOriginAllowed("http://127.0.0.1:5173"), false);
  assert.equal(isLoopbackOriginAllowed("http://127.0.0.1:5173", undefined, { allowDevOrigin: true }), true);
  assert.equal(isLoopbackOriginAllowed("http://localhost:30142"), true);
  assert.equal(isLoopbackOriginAllowed("http://[::1]:30142"), true);
  assert.equal(isLoopbackOriginAllowed("equaxis://app"), true);
  assert.equal(isLoopbackOriginAllowed("", "same-site"), false);
  assert.equal(isLoopbackOriginAllowed(undefined, "same-origin", { refererHeader: "http://127.0.0.1:9999/evil" }), false);
  assert.equal(isLoopbackOriginAllowed(undefined, "same-origin", { refererHeader: "equaxis://app/index.html" }), true);
  assert.equal(isLoopbackOriginAllowed("http://127.0.0.1:9999"), false);
  assert.equal(isLoopbackOriginAllowed("null"), false);
  assert.equal(isLoopbackOriginAllowed("https://attacker.example"), false);
  assert.equal(isLoopbackOriginAllowed("http://127.0.0.1:30142", "cross-site"), false);

  assert.equal(
    validateLoopbackRequestHeaders({ host: "127.0.0.1:30142", origin: "http://localhost:5173" }).ok,
    false
  );
  assert.equal(
    validateLoopbackRequestHeaders(
      { host: "127.0.0.1:30142", origin: "http://localhost:5173" },
      { allowDevOrigin: true }
    ).ok,
    true
  );
  assert.equal(
    validateLoopbackRequestHeaders({ host: "attacker.local", origin: "http://127.0.0.1:5173" }).ok,
    false
  );
});

test("bridge-server serves loopback HTTP/RPC/WS and enforces token, Host/Origin, Content-Type, and workspace ACL", async (t) => {
  withIsolatedHome(t, "equaxis-bs-home-");
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bs-state-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const rendererDistDir = path.join(stateDir, "renderer-dist");
  fs.mkdirSync(rendererDistDir, { recursive: true });
  fs.writeFileSync(
    path.join(rendererDistDir, "index.html"),
    '<!doctype html><html><head><title>Equaxis</title></head><body><div id="root"></div></body></html>',
    "utf8"
  );
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(stateDir, "ui-state.json"),
    // 隔离 settingsFile 与 projectsFile，避免测试读取宿主机 ~/.equaxis 配置
    settingsFile: path.join(stateDir, "desktop-settings.json"),
    projectsFile: path.join(stateDir, "projects.json"),
    scratchSessionsDir: path.join(stateDir, "scratch-sessions"),
    autoStartScheduleRunner: false
  });
  const handle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: true,
    rendererDistDir
  });
  t.after(async () => {
    await handle.close();
  });
  const authHeaders = { "X-Equaxis-Token": handle.authToken };

  // 1. GET /api/health 无需 Token；/api/bootstrap 未携带 Token 返回 401，携带 Token 返回 200
  const healthRes = await fetch(`${handle.url}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.port, handle.port);
  assert.ok(["rust", "unavailable"].includes(healthJson.engineHealth.engine));

  const homeRes = await fetch(`${handle.url}/`);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, new RegExp(`name="equaxis-bridge-token" content="${handle.authToken}"`));
  const homeCsp = homeRes.headers.get("content-security-policy") ?? "";
  assert.match(homeCsp, /script-src 'self'/);
  assert.match(homeCsp, /frame-ancestors 'none'/);
  assert.match(homeCsp, /form-action 'none'/);
  assert.ok(
    homeCsp.includes(`ws://127.0.0.1:${handle.port}`),
    "已构建前端的 Bridge 首页响应必须附带严格 CSP"
  );

  // 未构建前端产物时的静态降级提示页严禁注入 bridge authToken，并附带严格隔离响应头
  const unbuiltHandle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: false,
    rendererDistDir: path.join(stateDir, "missing-renderer-dist")
  });
  try {
    const unbuiltRes = await fetch(`${unbuiltHandle.url}/`);
    assert.equal(unbuiltRes.status, 200);
    const unbuiltHtml = await unbuiltRes.text();
    assert.match(unbuiltHtml, /Renderer bundle not built yet/);
    assert.equal(unbuiltHtml.includes("equaxis-bridge-token"), false);
    assert.equal(unbuiltHtml.includes(unbuiltHandle.authToken), false);
    assert.equal(
      unbuiltRes.headers.get("content-security-policy"),
      "default-src 'none'; style-src 'unsafe-inline'"
    );
    assert.equal(unbuiltRes.headers.get("x-frame-options"), "DENY");
  } finally {
    await unbuiltHandle.close();
  }

  const unauthBootRes = await fetch(`${handle.url}/api/bootstrap`);
  assert.equal(unauthBootRes.status, 401);

  const bootRes = await fetch(`${handle.url}/api/bootstrap`, { headers: authHeaders });
  assert.equal(bootRes.status, 200);
  const bootJson = await bootRes.json();
  assert.equal(bootJson.defaultCwd, repoRoot);
  assert.equal(bootJson.sandboxed, false);

  // 2. Host, Origin 与 Content-Type 安全拦截
  const badHost = await rawHttpRequest({
    port: handle.port,
    path: "/api/health",
    headers: { Host: "evil.example:30142" }
  });
  assert.equal(badHost.status, 403);

  const badOrigin = await rawHttpRequest({
    port: handle.port,
    path: "/api/rpc",
    method: "POST",
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      ...authHeaders
    },
    body: JSON.stringify({ method: "getBootstrap" })
  });
  assert.equal(badOrigin.status, 403);

  const wrongCt = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", ...authHeaders },
    body: JSON.stringify({ method: "getBootstrap" })
  });
  assert.equal(wrongCt.status, 415);

  // 3. POST /api/rpc 路由测试（包含 bypass 宿主机拒绝与未授权工作区拒绝）
  const rpcBypass = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "setPermissionMode",
      params: { sessionId: "test-sess", cwd: repoRoot, mode: "bypass" }
    })
  });
  assert.equal(rpcBypass.status, 200);
  const rpcBypassJson = await rpcBypass.json();
  assert.equal(rpcBypassJson.ok, true);
  assert.equal(rpcBypassJson.result.ok, false);
  assert.equal(rpcBypassJson.result.sandboxed, false);

  const rpcPlan = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "setPermissionMode",
      params: { sessionId: "test-sess", cwd: repoRoot, mode: "plan" }
    })
  });
  const rpcPlanJson = await rpcPlan.json();
  assert.equal(rpcPlanJson.ok, true);
  assert.equal(rpcPlanJson.result.ok, true);
  assert.equal(rpcPlanJson.result.mode, "plan");

  const tempOtherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acl-ws-"));
  t.after(() => fs.rmSync(tempOtherWorkspace, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tempOtherWorkspace, "secret.txt"), "top-secret", "utf8");

  const unauthWsRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "fsRead",
      params: { root: tempOtherWorkspace, relPath: "secret.txt" }
    })
  });
  assert.equal(unauthWsRes.status, 500);
  const unauthWsJson = await unauthWsRes.json();
  assert.equal(unauthWsJson.ok, false);
  assert.match(unauthWsJson.error, /Unauthorized workspace/i);

  const switchRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "switchWorkspace",
      params: { cwd: tempOtherWorkspace }
    })
  });
  assert.equal(switchRes.status, 200);
  const switchJson = await switchRes.json();
  assert.equal(switchJson.ok, true);
  assert.equal(switchJson.result.ok, true);

  // 4. GET 治理端点
  const harnessRes = await fetch(`${handle.url}/api/harness?cwd=${encodeURIComponent(repoRoot)}`, {
    headers: authHeaders
  });
  assert.equal(harnessRes.status, 200);
  const harnessJson = await harnessRes.json();
  assert.equal(typeof harnessJson.policyRuleVersion, "string");
  assert.ok(Array.isArray(harnessJson.doctor.checks));

  // 5. WebSocket /ws 拒绝恶意 Origin、无 Token 与默认禁用的 ?token=，接受子协议认证并仅回显 equaxis.v1
  await new Promise((resolve) => {
    const evilWs = new WebSocket(
      `ws://127.0.0.1:${handle.port}/ws`,
      {
        origin: "https://evil.example",
        headers: { "X-Equaxis-Token": handle.authToken }
      }
    );
    evilWs.on("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 403);
      evilWs.close();
      resolve();
    });
    evilWs.on("error", () => resolve());
  });

  await new Promise((resolve) => {
    const queryTokenWs = new WebSocket(
      `ws://127.0.0.1:${handle.port}/ws?token=${encodeURIComponent(handle.authToken)}`,
      { origin: `http://127.0.0.1:${handle.port}` }
    );
    queryTokenWs.on("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 401);
      queryTokenWs.close();
      resolve();
    });
    queryTokenWs.on("error", () => resolve());
  });

  await new Promise((resolve) => {
    const unauthWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`, {
      origin: `http://127.0.0.1:${handle.port}`
    });
    unauthWs.on("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 401);
      unauthWs.close();
      resolve();
    });
    unauthWs.on("error", () => resolve());
  });

  const authSubprotocol = `equaxis.auth.${Buffer.from(handle.authToken, "utf8").toString("base64url")}`;
  const wsReceived = await new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${handle.port}/ws`,
      ["equaxis.v1", authSubprotocol],
      {
        origin: `http://127.0.0.1:${handle.port}`
      }
    );
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out waiting for WS preview.event"));
    }, 5000);
    ws.on("open", async () => {
      assert.equal(ws.protocol, "equaxis.v1", "服务端绝不能在 Sec-WebSocket-Protocol 回显 auth token");
      // 触发 preview.event 广播
      await fetch(`${handle.url}/api/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          method: "previewStart",
          params: { cwd: repoRoot, scriptName: "__nonexistent_test_script__" }
        })
      });
    });
    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString());
      if (parsed.event === "preview.event") {
        clearTimeout(timer);
        ws.close();
        resolve(parsed);
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  assert.equal(wsReceived.event, "preview.event");
  assert.equal(wsReceived.payload.status, "error");
});

test("Real E2E approval flow, ConnectorPolicy, Companion & ScheduleRunner RPC roundtrips work end-to-end", async (t) => {
  withIsolatedHome(t, "equaxis-e2e-bridge-home-");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-e2e-bridge-"));
  const workspaceDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const uiStateFile = path.join(tempDir, "ui-state.json");
  const schedulesFile = path.join(tempDir, "schedules.json");
  const policiesFile = path.join(tempDir, "connector-policies.json");
  const mockCliPath = path.join(tempDir, "mock-e2e-cli.mjs");
  const uiResponsesPath = path.join(workspaceDir, "ui-responses.jsonl");

  // 模拟真实 Pi RPC 子进程：发出普通 [approval:<id>] 与 [sandbox-escalation] 两类请求并校验 stdin 精准回传原 reqId
  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const outFile = path.join(process.cwd(), "ui-responses.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    // 1. 中风险普通请求（在 auto 模式下自动放行）
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-normal-1",
      method: "confirm",
      title: "[approval:tc-norm-1] Medium-risk bash action: Run npm test",
      message: "Allow running safe unit test?"
    }) + "\\n");
    // 2. 沙箱提权请求（即使在 auto 模式下也必须阻塞等待人工审批）
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-esc-1",
      method: "confirm",
      title: "[sandbox-escalation] [approval:tc-esc-1] Outbound network access",
      message: "Escalate sandbox network access?"
    }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    fs.appendFileSync(outFile, JSON.stringify(msg) + "\\n", "utf8");
    if (msg.id === "req-esc-1") {
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  // 初始化 Companion Store 以便测试真实 Companion RPC
  const { CompanionStore } = await import(
    pathToFileURL(path.join(repoRoot, "src", "companion-store.mjs")).href
  );
  const compStore = CompanionStore.open(path.join(workspaceDir, ".pi", "companion"));
  compStore.createTeammate({ name: "architect", persona: "Reviewer" });

  let scheduleRunCount = 0;
  // S0-4 根因记录：若未显式隔离 settingsFile 与 projectsFile，DesktopRuntime 会回退读取宿主机
  // ~/.equaxis/desktop-settings.json 中的 `hubDaemonManaged: true` 并连向宿主机 Hub Daemon，导致 E2E 的 agentSend 失败。
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    uiStateFile,
    schedulesFile,
    connectorPoliciesFile: policiesFile,
    settingsFile: path.join(tempDir, "desktop-settings.json"),
    projectsFile: path.join(tempDir, "projects.json"),
    scratchSessionsDir: path.join(tempDir, "scratch-sessions"),
    agentCliPath: mockCliPath,
    autoStartScheduleRunner: false,
    scheduleRunnerExecutor: async () => {
      scheduleRunCount += 1;
    }
  });

  const handle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: true
  });
  t.after(async () => {
    await handle.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const authHeaders = {
    "Content-Type": "application/json",
    "X-Equaxis-Token": handle.authToken
  };

  // 1. ConnectorPolicies RPC 持久化与 GET 校验
  const setPolicyRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "connectorPoliciesSet",
      params: { policies: { "web-crawler": "block", "mcp-bridge": "ask" } }
    })
  });
  assert.equal(setPolicyRes.status, 200);
  const getPolicyHttp = await fetch(`${handle.url}/api/connectors/policies`, {
    headers: { "X-Equaxis-Token": handle.authToken }
  });
  assert.equal(getPolicyHttp.status, 200);
  assert.deepEqual(await getPolicyHttp.json(), {
    "web-crawler": "block",
    "mcp-bridge": "ask"
  });

  // 2. Companion RPC 提交任务与概览
  const submitCompRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "companionSubmitTask",
      params: { cwd: workspaceDir, teammate: "architect", instruction: "Inspect protocol" }
    })
  });
  assert.equal(submitCompRes.status, 200);
  const submitCompJson = await submitCompRes.json();
  assert.equal(submitCompJson.result.ok, true);

  const compHttp = await fetch(
    `${handle.url}/api/companion?cwd=${encodeURIComponent(workspaceDir)}`,
    { headers: { "X-Equaxis-Token": handle.authToken } }
  );
  assert.equal(compHttp.status, 200);
  const compOverview = await compHttp.json();
  assert.equal(compOverview.available, true);
  assert.equal(compOverview.tasks.length, 1);

  // 3. ScheduleRunner RPC 立即执行与状态持久化
  await runtime.scheduledUpsert({
    cwd: workspaceDir,
    task: {
      id: "e2e-sched-1",
      name: "Manual Trigger",
      schedule: "every 30m",
      prompt: "Check workspace",
      cwd: workspaceDir,
      isolatedWorktree: false,
      enabled: true
    }
  });
  const runNowRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "schedulesRunNow",
      params: { cwd: workspaceDir, id: "e2e-sched-1" }
    })
  });
  assert.equal(runNowRes.status, 200);
  const runNowJson = await runNowRes.json();
  assert.equal(runNowJson.result.ok, true);
  assert.equal(runNowJson.result.task.lastStatus, "ok");
  assert.equal(scheduleRunCount, 1);

  // 4. 真实审批 E2E：auto 模式下普通请求自动确认，[sandbox-escalation] 必须挂起并经 /api/rpc approvalsResolve 回传原 reqId
  const sessRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "sessionsCreate",
      params: { cwd: workspaceDir, permissionMode: "auto" }
    })
  });
  const sessJson = await sessRes.json();
  assert.equal(sessJson.ok, true);

  const sendRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "agentSend",
      params: {
        sessionId: sessJson.result.session.id,
        cwd: workspaceDir,
        sessionFile: sessJson.result.session.path,
        message: "trigger approvals",
        permissionMode: "auto"
      }
    })
  });
  assert.equal((await sendRes.json()).ok, true);

  // 轮询 GET /api/approvals 直到看到 tc-esc-1 挂起（且 tc-norm-1 已被 auto 放行）
  let pendingApprovals = [];
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const appRes = await fetch(
      `${handle.url}/api/approvals?cwd=${encodeURIComponent(workspaceDir)}`,
      { headers: { "X-Equaxis-Token": handle.authToken } }
    );
    pendingApprovals = await appRes.json();
    if (pendingApprovals.some((item) => item.id === "tc-esc-1")) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(pendingApprovals.some((item) => item.id === "tc-esc-1"), true);
  assert.equal(pendingApprovals.some((item) => item.id === "tc-norm-1"), false);

  // 调用 approvalsResolve 批准 tc-esc-1
  const resolveRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "approvalsResolve",
      params: { cwd: workspaceDir, id: "tc-esc-1", decision: "approve" }
    })
  });
  assert.equal((await resolveRes.json()).ok, true);

  // 等待子进程收到 extension_ui_response
  let recorded = [];
  const respDeadline = Date.now() + 4000;
  while (Date.now() < respDeadline) {
    if (fs.existsSync(uiResponsesPath)) {
      recorded = fs
        .readFileSync(uiResponsesPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (recorded.some((entry) => entry.id === "req-esc-1")) break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.deepEqual(
    recorded.find((r) => r.id === "req-normal-1"),
    { type: "extension_ui_response", id: "req-normal-1", confirmed: true }
  );
  assert.deepEqual(
    recorded.find((r) => r.id === "req-esc-1"),
    { type: "extension_ui_response", id: "req-esc-1", confirmed: true }
  );

  // 5. previewOpenTarget RPC：托管工作区内静态 HTML 并拒绝工作区外文件
  const demoHtmlPath = path.join(workspaceDir, "demo.html");
  fs.writeFileSync(demoHtmlPath, "<!doctype html><html><body>Demo Preview</body></html>", "utf8");
  const outsideTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-outside-"));
  t.after(() => fs.rmSync(outsideTempDir, { recursive: true, force: true }));
  const outsideHtmlPath = path.join(outsideTempDir, "outside.html");
  fs.writeFileSync(outsideHtmlPath, "<h1>No Access</h1>", "utf8");

  const previewOkRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "previewOpenTarget",
      params: { cwd: workspaceDir, target: "demo.html" }
    })
  });
  assert.equal(previewOkRes.status, 200);
  const previewOkJson = await previewOkRes.json();
  assert.equal(previewOkJson.ok, true);
  assert.equal(previewOkJson.result.mode, "static");
  assert.equal(previewOkJson.result.targetPath, "demo.html");
  assert.match(previewOkJson.result.url, /^http:\/\/127\.0\.0\.1:\d+\/demo\.html$/);

  const previewHtmlFetch = await fetch(previewOkJson.result.url);
  assert.equal(previewHtmlFetch.status, 200);
  assert.match(await previewHtmlFetch.text(), /Demo Preview/);

  const previewOutsideRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      method: "previewOpenTarget",
      params: { cwd: workspaceDir, target: outsideHtmlPath }
    })
  });
  assert.equal(previewOutsideRes.status, 500);
  const previewOutsideJson = await previewOutsideRes.json();
  assert.equal(previewOutsideJson.ok, false);
  assert.match(previewOutsideJson.error, /outside authorized/i);

  // 6. 畸形百分比编码路径在静态服务层返回 HTTP 400 而非抛出未捕获 URIError 500
  const rendererDir = path.join(tempDir, "renderer-dist");
  fs.mkdirSync(rendererDir, { recursive: true });
  fs.writeFileSync(path.join(rendererDir, "index.html"), "<html>ok</html>", "utf8");
  const badHandle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: false,
    rendererDistDir: rendererDir
  });
  t.after(() => badHandle.close());
  const badUrlRes = await fetch(`${badHandle.url}/%E0%A4%A`);
  assert.equal(badUrlRes.status, 400);

  // 7. Stage 1 回归: bridgeCsp 放行本地 loopback TTS / HTTPS connect-src，且 Web Bridge 提供独立 MCP App 沙箱文档路由
  const htmlPageRes = await fetch(`${badHandle.url}/`);
  assert.equal(htmlPageRes.status, 200);
  const bridgeCspHeader = String(htmlPageRes.headers.get("content-security-policy") ?? "");
  assert.match(bridgeCspHeader, /connect-src[^;]*http:\/\/127\.0\.0\.1:\*/);
  assert.match(bridgeCspHeader, /connect-src[^;]*https:/);

  const unauthDocPost = await fetch(`${badHandle.url}/api/mcp-sandbox-doc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ html: "<!doctype html><html><body>hi</body></html>" })
  });
  assert.equal(unauthDocPost.status, 401);

  const docPostRes = await fetch(`${badHandle.url}/api/mcp-sandbox-doc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Equaxis-Token": badHandle.authToken
    },
    body: JSON.stringify({ html: "<!doctype html><html><body><script>window.__ok=1</script></body></html>" })
  });
  assert.equal(docPostRes.status, 200);
  const docPostJson = await docPostRes.json();
  assert.equal(docPostJson.ok, true);
  assert.match(docPostJson.url, /^\/api\/mcp-sandbox-doc\/[0-9a-f-]{36}\.html$/i);

  const docGetRes = await fetch(`${badHandle.url}${docPostJson.url}`);
  assert.equal(docGetRes.status, 200);
  const docCsp = String(docGetRes.headers.get("content-security-policy") ?? "");
  assert.match(docCsp, /sandbox allow-scripts/);
  assert.match(docCsp, /script-src 'unsafe-inline'/);
  assert.equal(docGetRes.headers.get("x-frame-options"), null);
  assert.match(await docGetRes.text(), /window\.__ok=1/);

  const missingDocRes = await fetch(`${badHandle.url}/api/mcp-sandbox-doc/00000000-0000-0000-0000-000000000000.html`);
  assert.equal(missingDocRes.status, 404);
});

test("shouldDisableBridgePaAutoStart supports CLI/env guard and dev supervisor isolates Electron PA node", () => {
  assert.equal(shouldDisableBridgePaAutoStart([], {}), false);
  assert.equal(shouldDisableBridgePaAutoStart(["--no-pa-autostart"], {}), true);
  assert.equal(shouldDisableBridgePaAutoStart([], { EQUAXIS_DISABLE_PA_AUTOSTART: "1" }), true);
  assert.equal(shouldDisableBridgePaAutoStart([], { EQUAXIS_DISABLE_PA_AUTOSTART: " true " }), true);
  assert.equal(shouldDisableBridgePaAutoStart([], { EQUAXIS_DISABLE_PA_AUTOSTART: "0" }), false);

  const devScript = fs.readFileSync(path.join(desktopRoot, "scripts", "dev.mjs"), "utf8");
  assert.match(devScript, /webOnly\s*\?\s*\{\}\s*:\s*\{\s*EQUAXIS_DISABLE_PA_AUTOSTART:\s*"1"\s*\}/);
});
