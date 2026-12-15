import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { WebSocket } from "ws";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { createHubDaemonManager, isPidAlive } from "../../src/hub-daemon.mjs";
import { readApprovalDecision, writeApprovalRequest } from "../../src/approval-queue.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-tray-bg-home-");
});
after(async () => {
  await suiteHome?.restore();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * 带重试的临时目录清理函数，兼容 Windows 文件句柄释放延迟。
 */
async function removeDirWithRetry(dirPath, options = {}) {
  if (!dirPath) return;
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 14;
  const baseDelayMs =
    Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0 ? options.baseDelayMs : 25;
  const maxDelayMs =
    Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0 ? options.maxDelayMs : 250;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        return;
      }
      const delayMs = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(1.6, attempt)));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// 严禁修改 desktop/tests/load-main.mjs：测试文件内独立使用 esbuild 编译至进程隔离缓存目录
// 编译输出位于 desktop/node_modules/.cache 下，确保 Node ESM 能向上解析外部依赖 ws（兼容 Linux/Windows CI）
const tmpBuildDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-tray-test-${process.pid}`
);
fs.mkdirSync(tmpBuildDir, { recursive: true });

process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译目录失败时忽略
  }
});

after(async () => {
  await removeDirWithRetry(tmpBuildDir);
});

await Promise.all([
  build({
    entryPoints: [
      "tray-controller.ts",
      "desktop-settings.ts",
      "desktop-runtime.ts",
      "bridge-server.ts",
      "hub-daemon-client.ts"
    ].map((file) => path.join(desktopRoot, "src", "main", file)),
    outdir: tmpBuildDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  }),
  build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "client.ts")],
    outfile: path.join(tmpBuildDir, "renderer-client.mjs"),
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    logLevel: "silent"
  })
]);

const loadBuilt = (name) =>
  import(pathToFileURL(path.join(tmpBuildDir, `${name}.mjs`)).href);

const [
  trayControllerMod,
  settingsMod,
  runtimeMod,
  bridgeServerMod,
  hubClientMod,
  rendererClientMod
] = await Promise.all([
  loadBuilt("tray-controller"),
  loadBuilt("desktop-settings"),
  loadBuilt("desktop-runtime"),
  loadBuilt("bridge-server"),
  loadBuilt("hub-daemon-client"),
  loadBuilt("renderer-client")
]);

const {
  buildTrayMenuTemplate,
  buildTrayTooltip,
  createDesktopTrayMenuHandlers,
  createTrayRefreshController,
  formatBackgroundElapsed,
  getTrayMessages,
  refreshTrayPresentation
} = trayControllerMod;
const { readDesktopSettings, updateDesktopSettings } = settingsMod;
const { DesktopRuntime } = runtimeMod;
const { startDesktopBridgeServer } = bridgeServerMod;
const { HubDaemonClient } = hubClientMod;
const { disposeDesktopClient, getDesktopClient } = rendererClientMod;

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

async function waitForCondition(predicate, timeoutMs = 6000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

function writeMockApprovalCli(scriptPath) {
  fs.writeFileSync(
    scriptPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const outFile = path.join(process.cwd(), "tray-ui-responses.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({
      id: cmd.id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_start",
      message: { role: "assistant", provider: "deepseek", model: "deepseek-chat" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Chunk-A " }
    }) + "\\n");

    if (String(cmd.message).includes("[pause-for-approval]")) {
      process.stdout.write(JSON.stringify({
        type: "extension_ui_request",
        id: "ui-req-tray-1",
        method: "confirm",
        title: "[approval:appr-tray-1] Run production migration",
        message: "Execute background migration?"
      }) + "\\n");
      return;
    }

    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Chunk-B" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }

  if (cmd.type === "extension_ui_response") {
    fs.appendFileSync(outFile, JSON.stringify(cmd) + "\\n", "utf8");
    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: cmd.confirmed ? "Approved-done" : "Denied-done" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }

  if (cmd.type === "abort") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "abort", success: true }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }

  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
});
    `.trim(),
    "utf8"
  );
}

test("desktop-settings 默认与校验 hubDaemonManaged / detachOnQuit 且支持随时回退", (t) => {
  const tempDir = createTempDir(t, "equaxis-tray-settings-");
  const settingsFile = path.join(tempDir, "desktop-settings.json");

  const defaults = readDesktopSettings(settingsFile);
  assert.equal(defaults.system.hubDaemonManaged, false);
  assert.equal(defaults.system.detachOnQuit, true);

  const enabled = updateDesktopSettings(
    { system: { hubDaemonManaged: true, detachOnQuit: false } },
    settingsFile
  );
  assert.equal(enabled.system.hubDaemonManaged, true);
  assert.equal(enabled.system.detachOnQuit, false);

  const reloaded = readDesktopSettings(settingsFile);
  assert.equal(reloaded.system.hubDaemonManaged, true);
  assert.equal(reloaded.system.detachOnQuit, false);

  assert.throws(
    () => updateDesktopSettings({ system: { hubDaemonManaged: "yes" } }, settingsFile),
    /hubDaemonManaged must be a boolean/i
  );
  assert.throws(
    () => updateDesktopSettings({ system: { detachOnQuit: 123 } }, settingsFile),
    /detachOnQuit must be a boolean/i
  );

  // 可随时切回旧直管行为与默认 detach
  const reverted = updateDesktopSettings(
    { system: { hubDaemonManaged: false, detachOnQuit: true } },
    settingsFile
  );
  assert.equal(reverted.system.hubDaemonManaged, false);
  assert.equal(reverted.system.detachOnQuit, true);
});

test("tray-controller 纯逻辑菜单支持免开窗批准/拒绝、耗时格式化与无任务零定时器空转", async (t) => {
  assert.equal(formatBackgroundElapsed(-100), "0s");
  assert.equal(formatBackgroundElapsed(999), "0s");
  assert.equal(formatBackgroundElapsed(12_400), "12s");
  assert.equal(formatBackgroundElapsed(185_000), "3m 05s");
  assert.equal(formatBackgroundElapsed(3_720_000), "1h 02m");

  assert.equal(buildTrayTooltip(null), "Equaxis Desktop");
  assert.equal(
    buildTrayTooltip({
      managedByHub: true,
      sessions: [],
      pendingApprovals: [],
      pendingApprovalCount: 0,
      totalRunning: 0,
      totalPendingApprovals: 0,
      latestCursor: 0,
      updatedAt: new Date().toISOString()
    }),
    "Equaxis Desktop · Hub 常驻就绪"
  );

  const activeSnap = {
    managedByHub: true,
    sessions: [
      {
        sessionId: "sess-12345678",
        cwd: repoRoot,
        name: "Nightly Migration",
        status: "running",
        isRunning: true,
        startedAt: new Date().toISOString(),
        elapsedMs: 65_000,
        lastCursor: 12,
        managedByHub: true,
        detached: true,
        pendingApprovals: [
          {
            id: "appr-tray-menu-1",
            toolName: "bash",
            summary: "npm run db:migrate",
            risk: "high",
            createdAt: new Date().toISOString(),
            status: "pending",
            sessionId: "sess-12345678",
            cwd: repoRoot
          }
        ],
        pendingApprovalCount: 1
      }
    ],
    pendingApprovals: [
      {
        id: "appr-tray-menu-1",
        toolName: "bash",
        summary: "npm run db:migrate",
        risk: "high",
        createdAt: new Date().toISOString(),
        status: "pending",
        sessionId: "sess-12345678",
        cwd: repoRoot
      }
    ],
    pendingApprovalCount: 1,
    totalRunning: 1,
    totalPendingApprovals: 1,
    latestCursor: 12,
    updatedAt: new Date().toISOString()
  };

  assert.equal(
    buildTrayTooltip(activeSnap),
    "Equaxis Desktop · 运行中 1 · 待审批 1 · Hub 托管"
  );

  let showCalls = 0;
  let hideCalls = 0;
  let quitCalls = 0;
  const approved = [];
  const denied = [];

  const template = buildTrayMenuTemplate(activeSnap, {
    onShowWindow: () => {
      showCalls += 1;
    },
    onHideWindow: () => {
      hideCalls += 1;
    },
    onQuit: () => {
      quitCalls += 1;
    },
    onApprove: (item) => approved.push(item),
    onDeny: (item) => denied.push(item)
  });

  const labels = template.map((item) => item.label).filter(Boolean);
  assert.ok(labels.some((l) => l.includes("Nightly Migration") && l.includes("1m 05s")));
  assert.ok(labels.some((l) => l.includes("待审批 1")));
  assert.ok(labels.includes("显示窗口"));
  assert.ok(labels.includes("隐藏窗口"));
  assert.ok(labels.includes("退出"));

  const approveItem = template.find((item) => item.label?.startsWith("✓ 批准"));
  const denyItem = template.find((item) => item.label?.startsWith("✕ 拒绝"));
  assert.ok(approveItem?.click);
  assert.ok(denyItem?.click);

  // 点击托盘批准/拒绝绝不可触发展示窗口
  approveItem.click();
  denyItem.click();
  assert.equal(approved.length, 1);
  assert.equal(approved[0].id, "appr-tray-menu-1");
  assert.equal(denied.length, 1);
  assert.equal(denied[0].id, "appr-tray-menu-1");
  assert.equal(showCalls, 0);
  assert.equal(hideCalls, 0);
  assert.equal(quitCalls, 0);

  // 验证无后台任务时零定时器空转，有任务时启停精确
  let currentSnap = {
    managedByHub: false,
    sessions: [],
    pendingApprovals: [],
    pendingApprovalCount: 0,
    totalRunning: 0,
    totalPendingApprovals: 0,
    latestCursor: 0,
    updatedAt: new Date().toISOString()
  };
  let fetchCount = 0;
  const applied = [];
  const ctrl = createTrayRefreshController({
    fetchSnapshot: async () => {
      fetchCount += 1;
      return currentSnap;
    },
    onSnapshot: (snap) => applied.push(snap),
    intervalMs: 200
  });
  t.after(() => ctrl.dispose());

  assert.equal(ctrl.isTimerActive(), false);
  await ctrl.refreshNow();
  assert.equal(fetchCount, 1);
  assert.equal(ctrl.isTimerActive(), false, "无后台任务时绝不可开启定时器空转");

  currentSnap = activeSnap;
  await ctrl.refreshNow();
  assert.equal(ctrl.isTimerActive(), true, "存在运行中后台任务或待审批时应启动刷新定时器");

  await waitForCondition(() => fetchCount >= 3, 2000, 30);
  assert.ok(fetchCount >= 3);

  currentSnap = {
    ...currentSnap,
    sessions: [],
    pendingApprovals: [],
    pendingApprovalCount: 0,
    totalRunning: 0,
    totalPendingApprovals: 0
  };
  await ctrl.refreshNow();
  assert.equal(ctrl.isTimerActive(), false, "后台任务全部结束后应立即停止定时器");
});

test("DesktopRuntime 动态读取 hubDaemonManaged/detachOnQuit、聚合队列/Hub 快照并支持免开窗审批", async (t) => {
  const tempDir = createTempDir(t, "equaxis-rt-hub-tray-");
  const stateDir = path.join(tempDir, "hub-state");
  const workDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  const uiStateFile = path.join(tempDir, "ui-state.json");
  const schedulesFile = path.join(tempDir, "schedules.json");
  const policiesFile = path.join(tempDir, "policies.json");
  const mockCliPath = path.join(tempDir, "mock-tray-cli.mjs");
  writeMockApprovalCli(mockCliPath);

  const hubManager = createHubDaemonManager({
    stateDir,
    port: 0,
    cliPath: mockCliPath,
    maxEventBufferSize: 32
  });
  await hubManager.startDetached({ inProcess: true });

  const clientA = new HubDaemonClient({
    stateDir,
    repoRoot,
    clientId: "desktop-rt-a"
  });
  const runtimeA = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workDir,
    uiStateFile,
    schedulesFile,
    connectorPoliciesFile: policiesFile,
    settingsFile,
    agentCliPath: mockCliPath,
    hubClient: clientA,
    autoStartScheduleRunner: false
  });

  let runtimeB = null;
  t.after(async () => {
    await runtimeA.dispose().catch(() => {});
    await runtimeB?.dispose().catch(() => {});
    await hubManager.stop().catch(() => {});
  });

  // 开启 Hub Daemon 托管与退出保留（detachOnQuit: true）
  await runtimeA.invokeRpc("settingsUpdate", {
    patch: { system: { hubDaemonManaged: true, detachOnQuit: true } }
  });

  const created = await runtimeA.sessionsCreate({
    cwd: workDir,
    permissionMode: "default"
  });
  assert.equal(runtimeA.agentBridge.getSessionBackendKind(created.session.id), "hub");

  // 写入一条 Companion/文件队列审批，验证快照聚合与免开窗联动
  fs.mkdirSync(path.join(workDir, ".pi", "companion"), { recursive: true });
  writeApprovalRequest(workDir, ".pi/runtime", {
    requestId: "queue-appr-1",
    toolName: "write_file",
    summary: "Write config.prod.json",
    reason: "Companion background write"
  });

  const eventsA = [];
  const unsubA = runtimeA.onAgentEvent((ev) => eventsA.push(ev));
  t.after(() => unsubA());

  await runtimeA.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "Start migration [pause-for-approval]",
    permissionMode: "default"
  });

  const gotReq = await waitForCondition(() =>
    eventsA.find((ev) => ev.type === "approval_requested" && ev.sessionId === created.session.id)
  );
  assert.ok(gotReq, "runtimeA 应收到 Hub 托管会话的 approval_requested 事件");

  const snapA = await runtimeA.invokeRpc("backgroundTasksSnapshot", {});
  assert.equal(snapA.managedByHub, true);
  assert.equal(snapA.totalRunning, 1);
  assert.equal(snapA.totalPendingApprovals, 2);
  assert.ok(snapA.pendingApprovals.some((a) => a.id === "appr-tray-1"));
  assert.ok(snapA.pendingApprovals.some((a) => a.id === "queue-appr-1"));

  const hubSessionsBeforeDispose = (await hubManager.listSessions()).sessions;
  const childPid = hubSessionsBeforeDispose[0]?.pid;
  assert.ok(Number.isInteger(childPid) && isPidAlive(childPid));

  // detachOnQuit: true 时，runtimeA.dispose() 仅 detach 不终止子进程
  await runtimeA.dispose();
  assert.equal(isPidAlive(childPid), true, "detachOnQuit=true 时 dispose 不得终止 Hub 托管进程");

  // 新建 runtimeB（无需打开窗口/重新发送提示），直接拉取后台任务并免开窗处理全部两类审批
  const clientB = new HubDaemonClient({
    stateDir,
    repoRoot,
    clientId: "desktop-rt-b"
  });
  runtimeB = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workDir,
    uiStateFile,
    schedulesFile,
    connectorPoliciesFile: policiesFile,
    settingsFile,
    agentCliPath: mockCliPath,
    hubClient: clientB,
    autoStartScheduleRunner: false
  });

  const snapB = await runtimeB.invokeRpc("backgroundTasksSnapshot", {});
  assert.equal(snapB.managedByHub, true);
  assert.equal(snapB.totalRunning, 1);
  assert.equal(snapB.sessions[0].detached, true);
  assert.equal(snapB.totalPendingApprovals, 2);

  // 免开窗批准 Hub 会话审批
  const resHub = await runtimeB.invokeRpc("backgroundApprovalResolve", {
    approvalId: "appr-tray-1",
    decision: "approve",
    sessionId: created.session.id,
    cwd: workDir
  });
  assert.equal(resHub.ok, true);
  assert.equal(resHub.decision, "approve");

  // 免开窗拒绝 Companion/文件队列审批
  const resQueue = await runtimeB.invokeRpc("backgroundApprovalResolve", {
    approvalId: "queue-appr-1",
    decision: "deny",
    cwd: workDir
  });
  assert.equal(resQueue.ok, true);
  assert.equal(resQueue.decision, "deny");
  assert.equal(readApprovalDecision(workDir, ".pi/runtime", "queue-appr-1")?.decision, "deny");

  // 等待 Hub 托管子进程在批准后完成当前轮次
  const uiResponsesFile = path.join(workDir, "tray-ui-responses.jsonl");
  const respDone = await waitForCondition(() => fs.existsSync(uiResponsesFile), 4000, 30);
  assert.ok(respDone, "免开窗批准后 Hub 子进程应收到 extension_ui_response");

  // 重新附加到托管会话后，切回 detachOnQuit: false（旧退出终止行为），dispose 应彻底终止远端托管进程
  await runtimeB.agentBridge.reattachManagedSession({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    permissionMode: "default"
  });
  await runtimeB.invokeRpc("settingsUpdate", {
    patch: { system: { detachOnQuit: false } }
  });
  await runtimeB.dispose();
  const dead = await waitForCondition(() => !isPidAlive(childPid), 4000, 30);
  assert.equal(dead, true, "detachOnQuit=false 时 dispose 应彻底终止托管进程");
});

test("bridge-server /api/events/delta、/api/background-tasks、WS resume 补发与 cursor_gap 回退", async (t) => {
  const tempDir = createTempDir(t, "equaxis-bs-cursor-");
  const workDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const mockCliPath = path.join(tempDir, "mock-cursor-cli.mjs");
  writeMockApprovalCli(mockCliPath);

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workDir,
    uiStateFile: path.join(tempDir, "ui-state.json"),
    schedulesFile: path.join(tempDir, "schedules.json"),
    connectorPoliciesFile: path.join(tempDir, "policies.json"),
    settingsFile: path.join(tempDir, "settings.json"),
    agentCliPath: mockCliPath,
    eventBufferSize: 5,
    autoStartScheduleRunner: false
  });
  const handle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: true
  });
  t.after(async () => {
    await handle.close();
  });

  const authHeaders = { "X-Equaxis-Token": handle.authToken };

  // 1. 鉴权与参数校验
  assert.equal((await fetch(`${handle.url}/api/events/delta?since=0`)).status, 401);
  assert.equal((await fetch(`${handle.url}/api/background-tasks`)).status, 401);
  assert.equal(
    (await fetch(`${handle.url}/api/events/delta?since=-1`, { headers: authHeaders })).status,
    400
  );

  const bgRes = await fetch(`${handle.url}/api/background-tasks`, { headers: authHeaders });
  assert.equal(bgRes.status, 200);
  const bgJson = await bgRes.json();
  assert.equal(typeof bgJson.totalRunning, "number");
  assert.ok(Array.isArray(bgJson.pendingApprovals));

  // 2. 连接 WS1 并触发一轮真实 Agent 对话，验证广播帧附带单调递增 cursor
  const ws1Frames = [];
  const ws1 = new WebSocket(
    `ws://127.0.0.1:${handle.port}/ws`,
    {
      origin: `http://127.0.0.1:${handle.port}`,
      headers: { "X-Equaxis-Token": handle.authToken }
    }
  );
  await new Promise((resolve, reject) => {
    ws1.once("open", resolve);
    ws1.once("error", reject);
  });
  ws1.on("message", (raw) => {
    ws1Frames.push(JSON.parse(raw.toString()));
  });

  const created = await runtime.sessionsCreate({ cwd: workDir, permissionMode: "default" });
  await runtime.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "First turn",
    permissionMode: "default"
  });

  const turn1Done = await waitForCondition(() =>
    ws1Frames.some(
      (f) => f.event === "agent.event" && f.payload.type === "status" && f.payload.isRunning === false
    )
  );
  assert.ok(turn1Done);

  const agentFrames1 = ws1Frames.filter((f) => f.event === "agent.event");
  assert.ok(agentFrames1.length >= 4);
  for (let i = 0; i < agentFrames1.length; i += 1) {
    assert.equal(typeof agentFrames1[i].payload.cursor, "number");
    if (i > 0) {
      assert.ok(agentFrames1[i].payload.cursor > agentFrames1[i - 1].payload.cursor);
    }
  }
  const resumeCursor = agentFrames1[agentFrames1.length - 3].payload.cursor;
  ws1.close();

  // 3. 验证 HTTP /api/events/delta?since=... 返回精确增量
  const deltaRes = await fetch(
    `${handle.url}/api/events/delta?since=${resumeCursor}&sessionId=${encodeURIComponent(created.session.id)}`,
    { headers: authHeaders }
  );
  assert.equal(deltaRes.status, 200);
  const deltaJson = await deltaRes.json();
  assert.equal(deltaJson.gap, false);
  assert.deepEqual(
    deltaJson.events.map((e) => e.cursor),
    [resumeCursor + 1, resumeCursor + 2]
  );

  // 4. 新建 WS2 发送 { type: "resume", since: resumeCursor }，应立即增量补发漏收事件且无 cursor_gap
  const ws2Frames = [];
  const ws2 = new WebSocket(
    `ws://127.0.0.1:${handle.port}/ws`,
    {
      origin: `http://127.0.0.1:${handle.port}`,
      headers: { "X-Equaxis-Token": handle.authToken }
    }
  );
  await new Promise((resolve, reject) => {
    ws2.once("open", resolve);
    ws2.once("error", reject);
  });
  ws2.on("message", (raw) => {
    ws2Frames.push(JSON.parse(raw.toString()));
  });
  ws2.send(
    JSON.stringify({
      type: "resume",
      since: resumeCursor,
      sessionId: created.session.id
    })
  );

  const ws2Replayed = await waitForCondition(
    () => ws2Frames.filter((f) => f.event === "agent.event").length >= 2
  );
  assert.ok(ws2Replayed);
  assert.equal(ws2Frames.some((f) => f.event === "agent.cursor_gap"), false);
  assert.deepEqual(
    ws2Frames.filter((f) => f.event === "agent.event").map((f) => f.payload.cursor),
    [resumeCursor + 1, resumeCursor + 2]
  );
  ws2.close();

  // 5. 再发一轮对话冲出 5 条环形缓冲上限，然后 WS3 发送 { type: "resume", since: 1 } 应收到 agent.cursor_gap
  const prevLatest = runtime.agentBridge.getLatestEventCursor();
  await runtime.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "Second turn overflow buffer",
    permissionMode: "default"
  });
  await waitForCondition(
    () => runtime.agentBridge.getLatestEventCursor() >= prevLatest + 4
  );

  const ws3Frames = [];
  const ws3 = new WebSocket(
    `ws://127.0.0.1:${handle.port}/ws`,
    {
      origin: `http://127.0.0.1:${handle.port}`,
      headers: { "X-Equaxis-Token": handle.authToken }
    }
  );
  await new Promise((resolve, reject) => {
    ws3.once("open", resolve);
    ws3.once("error", reject);
  });
  ws3.on("message", (raw) => {
    ws3Frames.push(JSON.parse(raw.toString()));
  });
  ws3.send(JSON.stringify({ type: "resume", since: 1 }));

  const gapFrame = await waitForCondition(() =>
    ws3Frames.find((f) => f.event === "agent.cursor_gap")
  );
  assert.ok(gapFrame, "游标断层时应下发 agent.cursor_gap 通知");
  assert.ok(gapFrame.payload.latestCursor > gapFrame.payload.oldestCursor);
  ws3.close();
});

test("renderer WebSocketEventBus 游标追踪、重连 resume 去重、仅 cursor_gap 回退及 HTTP GET fallback", async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevWebSocket = globalThis.WebSocket;

  const sockets = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = MockWebSocket.CONNECTING;
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(String(data)));
    }
    close() {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.();
    }
    emitOpen() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }
    emitMessage(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
    emitClose() {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.();
    }
  }

  const dispatchedEvents = [];
  globalThis.WebSocket = MockWebSocket;
  globalThis.document = { querySelector: () => null };
  globalThis.window = {
    __EQUAXIS_BRIDGE_TOKEN__: "tok-ws-test",
    location: { protocol: "http:", host: "127.0.0.1:30142" },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    dispatchEvent: (ev) => {
      dispatchedEvents.push(ev.type);
      return true;
    }
  };

  const getRequests = [];
  globalThis.fetch = async (url, init) => {
    if (url === "/api/rpc") {
      return {
        ok: false,
        status: 404,
        async json() {
          return { ok: false, error: "Unknown RPC method" };
        }
      };
    }
    getRequests.push({ url, method: init?.method, token: init?.headers?.["X-Equaxis-Token"] });
    if (String(url).startsWith("/api/background-tasks")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            managedByHub: false,
            sessions: [],
            pendingApprovals: [],
            pendingApprovalCount: 0,
            totalRunning: 0,
            totalPendingApprovals: 0,
            latestCursor: 3,
            updatedAt: new Date().toISOString()
          };
        }
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          events: [{ sessionId: "s1", type: "text_delta", messageId: "m1", delta: "hi", cursor: 3 }],
          latestCursor: 3,
          oldestCursor: 1,
          gap: false,
          hasMore: false
        };
      }
    };
  };

  t.after(() => {
    disposeDesktopClient();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    if (prevWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = prevWebSocket;
  });

  disposeDesktopClient();
  const client = getDesktopClient();
  const received = [];
  const unsub = client.onAgentEvent((ev) => received.push(ev));
  t.after(() => unsub());

  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url.includes("?token="), false, "WebSocket URL 不得再拼接明文 token");
  assert.ok(
    Array.isArray(sockets[0].protocols) &&
      sockets[0].protocols.includes("equaxis.v1") &&
      sockets[0].protocols.some((p) => p.startsWith("equaxis.auth.")),
    "WebSocket 必须经 Sec-WebSocket-Protocol 子协议传递令牌"
  );
  sockets[0].emitOpen();
  assert.equal(sockets[0].sent.length, 0, "首次连接不应发送 resume");
  assert.equal(dispatchedEvents.length, 0);

  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "a", cursor: 1 }
  });
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "b", cursor: 2 }
  });
  // 重复游标帧必须去重
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "b-dup", cursor: 2 }
  });
  assert.deepEqual(
    received.map((e) => e.delta),
    ["a", "b"]
  );

  // 断线重连后立即发 resume，且不得提前触发 equaxis:ws-reconnected
  sockets[0].emitClose();
  await waitForCondition(() => sockets.length >= 2, 2000, 20);
  sockets[1].emitOpen();
  assert.deepEqual(sockets[1].sent, [{ type: "resume", since: 2 }]);
  assert.equal(dispatchedEvents.length, 0);

  // 补发包含重复 cursor=2 与新事件 cursor=3
  sockets[1].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "b-dup", cursor: 2 }
  });
  sockets[1].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c", cursor: 3 }
  });
  assert.deepEqual(
    received.map((e) => e.delta),
    ["a", "b", "c"]
  );
  assert.equal(dispatchedEvents.length, 0, "增量续传成功时不应触发整窗回退刷新");

  // 再次重连若收到 agent.cursor_gap，则派发 equaxis:ws-reconnected 并刷新最新游标
  sockets[1].emitClose();
  await waitForCondition(() => sockets.length >= 3, 2500, 20);
  sockets[2].emitOpen();
  assert.deepEqual(sockets[2].sent, [{ type: "resume", since: 3 }]);
  sockets[2].emitMessage({
    event: "agent.cursor_gap",
    payload: { latestCursor: 10, oldestCursor: 7 }
  });
  assert.deepEqual(dispatchedEvents, ["equaxis:ws-reconnected"]);

  // 验证 404 时 HTTP GET fallback
  const snap = await client.backgroundTasksSnapshot();
  assert.equal(snap.latestCursor, 3);
  const delta = await client.agentEventsDelta({ since: 2, sessionId: "s1" });
  assert.equal(delta.events.length, 1);
  assert.equal(getRequests[0].url, "/api/background-tasks");
  assert.equal(getRequests[1].url, "/api/events/delta?since=2&sessionId=s1");
  assert.equal(getRequests[0].token, "tok-ws-test");
});

test("buildTrayMenuTemplate 与 createDesktopTrayMenuHandlers 支持版本头、快捷指令、视图子菜单、偏好开关与任务直达", () => {
  const dispatched = [];
  const patches = [];
  let refreshCount = 0;
  let currentSettings = {
    system: {
      keepComputerAwake: false,
      runOnStartup: true,
      closeBehavior: "tray"
    }
  };

  const handlers = createDesktopTrayMenuHandlers({
    showWindow: () => {},
    hideWindow: () => {},
    quit: () => {},
    dispatchAppAction: (action) => {
      dispatched.push(action);
    },
    approve: () => {},
    deny: () => {},
    refreshTasks: () => {
      refreshCount += 1;
    },
    getSettings: () => currentSettings,
    updateSettings: async (patch) => {
      patches.push(patch);
    }
  });

  const snap = {
    managedByHub: true,
    sessions: [
      {
        sessionId: "sess-tray-ext-1",
        cwd: "d:/repo",
        name: "Refactor API",
        isRunning: true,
        pendingApprovalCount: 0,
        elapsedMs: 12000,
        detached: false
      }
    ],
    pendingApprovals: [],
    pendingApprovalCount: 0,
    totalRunning: 1,
    totalPendingApprovals: 0,
    latestCursor: 1,
    updatedAt: new Date().toISOString()
  };

  const template = buildTrayMenuTemplate(snap, handlers, {
    appVersion: "1.5.0",
    keepComputerAwake: false,
    runOnStartup: true,
    closeToTray: true
  });

  const labels = template.map((item) => item.label).filter(Boolean);
  assert.ok(labels.includes("Equaxis Desktop v1.5.0 · Hub 常驻"));
  assert.ok(labels.includes("新建会话"));
  assert.ok(labels.includes("切换工作视图"));
  assert.ok(labels.includes("打开命令面板"));
  assert.ok(labels.includes("偏好设置…"));
  assert.ok(labels.includes("模型与服务商…"));
  assert.ok(labels.includes("偏好与系统"));
  assert.ok(labels.includes("显示窗口"));
  assert.ok(labels.includes("隐藏窗口"));
  assert.ok(labels.includes("退出"));

  // 验证工作视图子菜单与偏好 checkbox 开关
  const routeMenu = template.find((item) => item.label === "切换工作视图");
  assert.equal(routeMenu?.type, "submenu");
  assert.equal(routeMenu?.submenu?.length, 4);
  assert.equal(routeMenu?.submenu?.some((item) => item.label?.includes("Cowork")), false);
  routeMenu.submenu.find((item) => item.label.includes("Code"))?.click?.();

  const prefMenu = template.find((item) => item.label === "偏好与系统");
  assert.equal(prefMenu?.type, "submenu");
  const awakeItem = prefMenu?.submenu?.find((item) => item.label === "保持电脑唤醒");
  const startupItem = prefMenu?.submenu?.find((item) => item.label === "开机自动启动");
  const closeTrayItem = prefMenu?.submenu?.find((item) => item.label === "关闭窗口最小化到托盘");
  assert.equal(awakeItem?.type, "checkbox");
  assert.equal(awakeItem?.checked, false);
  assert.equal(startupItem?.checked, true);
  assert.equal(closeTrayItem?.checked, true);

  // 点击各类菜单项验证动作派发与设置更新
  template.find((item) => item.label?.includes("Refactor API"))?.click?.();
  template.find((item) => item.label === "新建会话")?.click?.();
  template.find((item) => item.label === "打开命令面板")?.click?.();
  template.find((item) => item.label === "模型与服务商…")?.click?.();
  prefMenu?.submenu?.find((item) => item.label === "刷新后台状态")?.click?.();
  prefMenu?.submenu?.find((item) => item.label === "检查更新…")?.click?.();
  awakeItem?.click?.();
  closeTrayItem?.click?.();

  assert.equal(refreshCount, 1);
  assert.deepEqual(dispatched, [
    { type: "switch_route", route: "code" },
    { type: "select_session", sessionId: "sess-tray-ext-1", cwd: "d:/repo" },
    { type: "new_session" },
    { type: "open_command_palette" },
    { type: "open_settings", tab: "models" },
    { type: "check_updates" }
  ]);
  assert.deepEqual(patches, [
    { system: { keepComputerAwake: true } },
    { system: { closeBehavior: "quit" } }
  ]);
});

test("M15-8: tray-controller 完整支持 zh/en 双语 Tooltip、菜单、后台审批提示与语言切换即时刷新", async (t) => {
  const idleHubSnap = {
    managedByHub: true,
    sessions: [],
    pendingApprovals: [],
    pendingApprovalCount: 0,
    totalRunning: 0,
    totalPendingApprovals: 0,
    latestCursor: 0,
    updatedAt: new Date().toISOString()
  };

  assert.equal(buildTrayTooltip(null, "en"), "Equaxis Desktop");
  assert.equal(buildTrayTooltip(idleHubSnap, "zh"), "Equaxis Desktop · Hub 常驻就绪");
  assert.equal(buildTrayTooltip(idleHubSnap, "en"), "Equaxis Desktop · Hub Ready");

  const activeSnap = {
    managedByHub: true,
    sessions: [
      {
        sessionId: "sess-i18n-01",
        cwd: repoRoot,
        name: "Nightly Audit",
        isRunning: true,
        pendingApprovalCount: 1,
        elapsedMs: 75_000,
        detached: true
      },
      {
        sessionId: "sess-i18n-02",
        cwd: repoRoot,
        name: "Standby Worker",
        isRunning: false,
        pendingApprovalCount: 0,
        elapsedMs: 5_000,
        detached: true
      }
    ],
    pendingApprovals: [
      {
        id: "appr-i18n-1234",
        toolName: "bash",
        summary: "npm run db:migrate",
        risk: "high",
        createdAt: new Date().toISOString(),
        status: "pending",
        sessionId: "sess-i18n-01",
        cwd: repoRoot
      }
    ],
    pendingApprovalCount: 1,
    totalRunning: 1,
    totalPendingApprovals: 1,
    latestCursor: 9,
    updatedAt: new Date().toISOString()
  };

  assert.equal(
    buildTrayTooltip(activeSnap, "zh"),
    "Equaxis Desktop · 运行中 1 · 待审批 1 · Hub 托管"
  );
  assert.equal(
    buildTrayTooltip(activeSnap, "en"),
    "Equaxis Desktop · Running 1 · Pending 1 · Hub Managed"
  );

  let currentLocale = "en";
  const handlers = createDesktopTrayMenuHandlers({
    showWindow: () => {},
    hideWindow: () => {},
    quit: () => {},
    dispatchAppAction: () => {},
    approve: () => {},
    deny: () => {},
    refreshTasks: () => {},
    getSettings: () => ({
      appearance: { locale: currentLocale },
      system: { keepComputerAwake: false, runOnStartup: false, closeBehavior: "tray" }
    }),
    updateSettings: async () => {}
  });

  const enTpl = buildTrayMenuTemplate(activeSnap, handlers, {
    appVersion: "1.8.0",
    locale: "en",
    keepComputerAwake: false,
    runOnStartup: false,
    closeToTray: true
  });
  const enLabels = enTpl.map((item) => item.label).filter(Boolean);

  assert.ok(enLabels.includes("Equaxis Desktop v1.8.0 · Hub Managed"));
  assert.ok(enLabels.includes("Background Tasks (Running 1 · Pending 1 · Hub)"));
  assert.ok(enLabels.some((l) => l.includes("Nightly Audit") && l.includes("Pending 1") && l.includes("Detached")));
  assert.ok(enLabels.some((l) => l.includes("Standby Worker") && l.includes("Standby")));
  assert.ok(enLabels.includes("Pending Approvals (1)"));
  assert.ok(enLabels.some((l) => l.startsWith("✓ Approve · bash (appr-i18)")));
  assert.ok(enLabels.some((l) => l.startsWith("✕ Deny · bash (appr-i18)")));
  assert.ok(enLabels.includes("New Session"));
  assert.ok(enLabels.includes("Switch View"));
  assert.ok(enLabels.includes("Command Palette"));
  assert.ok(enLabels.includes("Preferences…"));
  assert.ok(enLabels.includes("Models & Providers…"));
  assert.ok(enLabels.includes("Preferences & System"));
  assert.ok(enLabels.includes("Show Window"));
  assert.ok(enLabels.includes("Hide Window"));
  assert.ok(enLabels.includes("Quit"));

  const enViewMenu = enTpl.find((item) => item.label === "Switch View");
  assert.deepEqual(
    enViewMenu?.submenu?.map((item) => item.label),
    ["Chat", "Code Workbench", "Scheduled Tasks", "Customize & Governance"]
  );
  const enPrefMenu = enTpl.find((item) => item.label === "Preferences & System");
  assert.deepEqual(
    enPrefMenu?.submenu?.map((item) => item.label).filter(Boolean),
    [
      "Keep Computer Awake",
      "Run on Startup",
      "Minimize to Tray on Close",
      "Refresh Background Status",
      "Check for Updates…"
    ]
  );

  // 确保英文模式下所有文案不含中文字符
  const allEnStrings = [
    ...enLabels,
    ...(enViewMenu?.submenu?.map((i) => i.label).filter(Boolean) ?? []),
    ...(enPrefMenu?.submenu?.map((i) => i.label).filter(Boolean) ?? [])
  ];
  for (const text of allEnStrings) {
    assert.equal(/[\u4e00-\u9fff]/.test(text), false, `英文托盘菜单项不应含中文: ${text}`);
  }

  // 验证 refreshTrayPresentation + createTrayRefreshController.rerender() 在语言切换时即时更新
  const renderedHistory = [];
  const fakeTray = {
    setToolTip: (tip) => renderedHistory.push({ kind: "tip", tip }),
    setContextMenu: (menu) => renderedHistory.push({ kind: "menu", labels: menu.map((m) => m.label).filter(Boolean) })
  };

  const ctrl = createTrayRefreshController({
    fetchSnapshot: async () => activeSnap,
    onSnapshot: (snap) => {
      refreshTrayPresentation({
        tray: fakeTray,
        buildMenu: (tpl) => tpl,
        snapshot: snap,
        handlers,
        options: { appVersion: "1.8.0", locale: currentLocale }
      });
    },
    intervalMs: 200
  });
  t.after(() => ctrl.dispose());

  await ctrl.refreshNow();
  assert.equal(renderedHistory[0].tip, "Equaxis Desktop · Running 1 · Pending 1 · Hub Managed");
  assert.ok(renderedHistory[1].labels.includes("Pending Approvals (1)"));

  // 切换至简体中文后调用 rerender()，无需再次 fetch 即可同步刷新托盘文案
  currentLocale = "zh";
  ctrl.rerender();
  assert.equal(renderedHistory[2].tip, "Equaxis Desktop · 运行中 1 · 待审批 1 · Hub 托管");
  assert.ok(renderedHistory[3].labels.includes("待审批请求（1）"));
  assert.equal(getTrayMessages("zh").quit, "退出");
  assert.equal(getTrayMessages("en").quit, "Quit");
});
