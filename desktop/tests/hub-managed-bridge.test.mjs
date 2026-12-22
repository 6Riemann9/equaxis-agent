import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import {
  DEFAULT_HUB_PORT as DAEMON_DEFAULT_HUB_PORT,
  createHubDaemonManager,
  isPidAlive
} from "../../src/hub-daemon.mjs";
import { encodeWorkspaceEvent } from "../../packages/protocol/workspace-events.mjs";
import { parseEquaxisStatusPayload } from "../../src/hub-daemon/rpc-helpers.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-hub-bridge-suite-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const hubModuleUrl = pathToFileURL(path.join(repoRoot, "src", "hub-daemon.mjs")).href;

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * 带指数退避重试的跨平台临时目录清理助手，规避 Windows 句柄瞬态占用。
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

// 严禁修改 desktop/tests/load-main.mjs：测试内自用 esbuild 编译目标 TS 模块至 os.tmpdir()
const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-hub-managed-bridge-${process.pid}-`)
);

after(async () => {
  await removeDirWithRetry(tmpBuildDir);
});

await build({
  entryPoints: [
    "hub-daemon-client.ts",
    "agent-backend.ts",
    "agent-bridge.ts",
    "equaxis-services.ts",
    "native-client.ts"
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
});

const loadBuilt = (name) =>
  import(pathToFileURL(path.join(tmpBuildDir, `${name}.mjs`)).href);

const [hubClientMod, agentBridgeMod, servicesMod, nativeMod] = await Promise.all([
  loadBuilt("hub-daemon-client"),
  loadBuilt("agent-bridge"),
  loadBuilt("equaxis-services"),
  loadBuilt("native-client")
]);

const {
  DEFAULT_HUB_PORT,
  EventCursorRingBuffer,
  HubDaemonBackend,
  HubDaemonClient
} = hubClientMod;
const { AgentBridge } = agentBridgeMod;
const { EquaxisServices } = servicesMod;
const { NativeClient } = nativeMod;

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

/**
 * 占用指定回环端口以复现端口冲突；若宿主机已占用（如真实桌面端占用 30142）则直接跳过强占。
 */
async function occupyLoopbackPortIfFree(t, port) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.destroy();
  });
  return await new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (err?.code === "EADDRINUSE") {
        resolve({ port, occupiedByHost: true, server: null });
        return;
      }
      reject(err);
    });
    server.listen(port, "127.0.0.1", () => {
      t.after(
        () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close(() => done());
          })
      );
      resolve({ port, occupiedByHost: false, server });
    });
  });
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

function writeMockHubRpcCli(scriptPath) {
  fs.writeFileSync(
    scriptPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const outFile = path.join(process.cwd(), "hub-bridge-ui-responses.jsonl");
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
      assistantMessageEvent: { type: "text_delta", delta: "Hub stream chunk 1. " }
    }) + "\\n");

    if (String(cmd.message).includes("[pause-for-approval]")) {
      process.stdout.write(JSON.stringify({
        type: "extension_ui_request",
        id: "ui-req-hub-1",
        method: "confirm",
        title: "[approval:appr-hub-1] High-risk bash action",
        message: "Run background migration script?"
      }) + "\\n");
      return;
    }

    process.stdout.write(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Done." }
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
      assistantMessageEvent: { type: "text_delta", delta: cmd.confirmed ? "Approved and resumed." : "Denied." }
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

test("EventCursorRingBuffer assigns 1-based monotonic cursors, isolates per-session partitions, and flags cursor gaps", () => {
  const smallRing = new EventCursorRingBuffer(4);
  assert.equal(smallRing.getLatestCursor(), 0);
  assert.deepEqual(smallRing.getSince(0), {
    events: [],
    latestCursor: 0,
    oldestCursor: 0,
    gap: false,
    hasMore: false
  });

  // 交替压入 s-odd (1,3,5,7) 与 s-even (2,4,6)，两分区均未超过单分区上限 4
  for (let i = 1; i <= 7; i += 1) {
    const rec = smallRing.push({
      sessionId: i % 2 === 0 ? "s-even" : "s-odd",
      type: "text_delta",
      messageId: "m1",
      delta: `chunk-${i}`
    });
    assert.equal(rec.cursor, i);
  }

  assert.equal(smallRing.size, 7);
  assert.equal(smallRing.getLatestCursor(), 7);
  assert.equal(smallRing.getOldestCursor(), 1);
  assert.equal(smallRing.getSince(0, "s-odd").gap, false);
  assert.equal(smallRing.getSince(0, "s-even").gap, false);

  // 继续向 s-odd 压入 2 条 (8, 9)，触发 s-odd 单分区淘汰 1, 3 -> 仅留 [5, 7, 8, 9]
  for (const delta of ["chunk-8", "chunk-9"]) {
    smallRing.push({ sessionId: "s-odd", type: "text_delta", messageId: "m1", delta });
  }

  // s-odd 分区精确边界（已淘汰 1,3）：since=3 无 gap，since=2 触发 gap
  const oddExact = smallRing.getSince(3, "s-odd");
  assert.equal(oddExact.gap, false);
  assert.equal(oddExact.oldestCursor, 5);
  assert.equal(oddExact.latestCursor, 9);
  assert.deepEqual(
    oddExact.events.map((e) => e.cursor),
    [5, 7, 8, 9]
  );

  const oddGapped = smallRing.getSince(2, "s-odd");
  assert.equal(oddGapped.gap, true);
  assert.equal(oddGapped.oldestCursor, 5);

  // 与此同时 s-even 未被 s-odd 溢出挤占，完整保留 [2, 4, 6]
  const evenExact = smallRing.getSince(1, "s-even");
  assert.equal(evenExact.gap, false);
  assert.deepEqual(
    evenExact.events.map((e) => e.cursor),
    [2, 4, 6]
  );

  // 默认容量 2000 条
  const defaultRing = new EventCursorRingBuffer();
  for (let i = 1; i <= 2050; i += 1) {
    defaultRing.push({ sessionId: "s-cap", type: "status", isRunning: true });
  }
  assert.equal(defaultRing.size, 2000);
  assert.equal(defaultRing.getOldestCursor(), 51);
  assert.equal(defaultRing.getLatestCursor(), 2050);
  assert.equal(defaultRing.getSince(49).gap, true);
  assert.equal(defaultRing.getSince(50).gap, false);
});

test("HubDaemonClient enforces zero importRepoModule, loopback host, state.json+token fallback, and autoStart", async (t) => {
  const isolated = withIsolatedHome(t, "equaxis-hub-client-home-");

  // 1. 静态检查零 importRepoModule 导入与调用依赖
  const clientSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "main", "hub-daemon-client.ts"),
    "utf8"
  );
  assert.equal(
    /\bimportRepoModule\s*[<(]|\bimport\s*\{[^}]*\bimportRepoModule\b/.test(clientSrc),
    false
  );

  // 2. 拒绝非回环 Host（已隔离 HOME/EQUAXIS_HUB_STATE_DIR，绝不碰撞宿主机 30142）
  assert.throws(
    () => new HubDaemonClient({ stateDir: isolated.hubStateDir, host: "192.168.1.99" }),
    /Refusing non-loopback Hub daemon host/i
  );

  // 3. 兼容 ~/.equaxis/hub/state.json + token 命名格式与 autoStart spawn 参数
  const tempDir = createTempDir(t, "equaxis-hub-client-autostart-");
  const manager = createHubDaemonManager({ stateDir: tempDir, port: 0 });
  const started = await manager.startDetached({ inProcess: true });
  t.after(async () => {
    await manager.stop().catch(() => {});
  });

  // 在另一状态目录写入 state.json + token 别名文件验证兼容读取
  const aliasDir = createTempDir(t, "equaxis-hub-alias-state-");
  fs.writeFileSync(
    path.join(aliasDir, "state.json"),
    JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port: started.port,
      status: "running"
    }),
    "utf8"
  );
  fs.writeFileSync(path.join(aliasDir, "token"), manager.readToken(), "utf8");

  const aliasClient = new HubDaemonClient({ stateDir: aliasDir });
  assert.equal(await aliasClient.isRunning(), true);
  const aliasStatus = await aliasClient.status();
  assert.equal(aliasStatus.port, started.port);

  // 4. 验证 autoStart 开启时通过 spawn(process.execPath, [hubCliPath, "start", "--json", ...]) 拉起守护进程
  const spawnCalls = [];
  const autoDir = createTempDir(t, "equaxis-hub-spawn-probe-");
  const mockSpawnClient = new HubDaemonClient({
    repoRoot,
    stateDir: autoDir,
    autoStart: true,
    spawnImpl(cmd, args) {
      spawnCalls.push({ cmd, args });
      const fake = new EventEmitter();
      fake.stdout = new EventEmitter();
      fake.stderr = new EventEmitter();
      queueMicrotask(() => {
        fs.writeFileSync(
          path.join(autoDir, "hub.state.json"),
          JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: started.port, status: "running" }),
          "utf8"
        );
        fs.writeFileSync(path.join(autoDir, "hub.token"), manager.readToken(), "utf8");
        fake.stdout.emit("data", JSON.stringify({ running: true, port: started.port }));
        fake.emit("exit", 0);
      });
      return fake;
    }
  });
  const mockSt = await mockSpawnClient.status();
  assert.equal(mockSt.port, started.port);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, process.execPath);
  assert.equal(spawnCalls[0].args[0], path.join(repoRoot, "scripts", "hub-daemon.mjs"));
  assert.equal(spawnCalls[0].args[1], "start");
  assert.equal(spawnCalls[0].args[2], "--json");

  // 5. 验证真实 detached autoStart 与 HubDaemonBackend.stop() 默认走 detach
  const realAutoDir = createTempDir(t, "equaxis-hub-real-autostart-");
  const realAutoClient = new HubDaemonClient({
    repoRoot,
    stateDir: realAutoDir,
    port: 0,
    autoStart: true
  });
  t.after(async () => {
    await realAutoClient.stopDaemon().catch(() => {});
  });
  const liveStatus = await realAutoClient.status();
  assert.equal(liveStatus.running, true);
  assert.ok(liveStatus.port > 0);
  await realAutoClient.stopDaemon();
});

test("AgentBridge managed Hub mode: cursor streaming, snapshot, dispose default detach, reopen reattach & approval resolve", async (t) => {
  withIsolatedHome(t, "equaxis-hub-bridge-home-");
  const tempDir = createTempDir(t, "equaxis-hub-bridge-e2e-");
  const stateDir = path.join(tempDir, "hub-state");
  const workDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const mockCliPath = path.join(tempDir, "mock-hub-rpc.mjs");
  writeMockHubRpcCli(mockCliPath);

  const hubManager = createHubDaemonManager({
    stateDir,
    port: 0,
    cliPath: mockCliPath,
    maxEventBufferSize: 6
  });
  const startedHub = await hubManager.startDetached({ inProcess: true });
  assert.equal(startedHub.running, true);

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });

  let dynamicHubConfig = { enabled: true, detachOnQuit: true };
  const clientA = new HubDaemonClient({
    stateDir,
    repoRoot,
    clientId: "desktop-win-a"
  });
  const bridgeA = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: path.join(tempDir, "policies.json"),
    settingsFile: path.join(tempDir, "settings.json"),
    managedHubMode: true,
    hubClient: clientA,
    resolveManagedHubOptions: () => dynamicHubConfig
  });

  const eventsA = [];
  const unsubA = bridgeA.onAgentEvent((ev) => eventsA.push(ev));

  let bridgeB = null;
  t.after(async () => {
    unsubA();
    await bridgeA.dispose({ detachOnly: false }).catch(() => {});
    await bridgeB?.dispose({ detachOnly: false }).catch(() => {});
    await hubManager.stop().catch(() => {});
    await nativeClient.dispose().catch(() => {});
  });

  // 1. 创建会话并经 Hub 托管后端发送需要审批的提示词
  const created = await bridgeA.sessionsCreate({
    cwd: workDir,
    permissionMode: "default"
  });
  assert.equal(bridgeA.getSessionBackendKind(created.session.id), "hub");

  await bridgeA.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "Deploy release [pause-for-approval]",
    permissionMode: "default"
  });

  // 2. 等待 bridgeA 收到审批请求事件并验证统一事件游标缓冲
  const approvalEventA = await waitForCondition(() =>
    eventsA.find((ev) => ev.type === "approval_requested" && ev.sessionId === created.session.id)
  );
  assert.ok(approvalEventA, "bridgeA should receive approval_requested from Hub cursor poll");
  assert.equal(approvalEventA.approval.id, "appr-hub-1");
  assert.ok(bridgeA.getLatestEventCursor() >= 1);

  const cursorPageA = bridgeA.getEventsSince(0, created.session.id);
  assert.equal(cursorPageA.gap, false);
  assert.ok(cursorPageA.events.some((e) => e.type === "text_delta"));

  // 3. 验证 getBackgroundTasksSnapshot() 聚合运行中会话与待审批计数
  const snapA = await bridgeA.getBackgroundTasksSnapshot();
  assert.equal(snapA.managedByHub, true);
  assert.equal(snapA.totalRunning, 1);
  assert.equal(snapA.totalPendingApprovals, 1);
  assert.equal(snapA.pendingApprovalCount, 1);
  assert.equal(snapA.sessions.length, 1);
  assert.equal(snapA.sessions[0].sessionId, created.session.id);
  assert.equal(snapA.sessions[0].managedByHub, true);
  assert.ok(snapA.sessions[0].elapsedMs >= 0);

  const hubSessBeforeDispose = (await hubManager.listSessions()).sessions[0];
  const childRpcPid = hubSessBeforeDispose.pid;
  assert.ok(Number.isInteger(childRpcPid) && isPidAlive(childRpcPid));

  // 4. 桌面窗口关闭/退出：bridgeA.dispose() 默认仅 detach，绝不杀远端托管会话进程
  await bridgeA.dispose();
  assert.equal(isPidAlive(childRpcPid), true, "dispose 默认 detach 绝不可杀死 Hub 托管子进程");

  const hubAfterDetach = await hubManager.listSessions({ sessionId: created.session.id });
  assert.equal(hubAfterDetach.sessions.length, 1);
  assert.equal(hubAfterDetach.sessions[0].detached, true);
  assert.equal(hubAfterDetach.sessions[0].isRunning, true);

  // 5. 模拟桌面重新打开（新 bridgeB + 新 HubDaemonClient）
  const clientB = new HubDaemonClient({
    stateDir,
    repoRoot,
    clientId: "desktop-win-b"
  });
  bridgeB = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: path.join(tempDir, "policies.json"),
    settingsFile: path.join(tempDir, "settings.json"),
    managedHubMode: true,
    hubClient: clientB,
    resolveManagedHubOptions: () => dynamicHubConfig
  });

  const eventsB = [];
  const unsubB = bridgeB.onAgentEvent((ev) => eventsB.push(ev));
  t.after(() => unsubB());

  // 甚至在重新附加之前，getBackgroundTasksSnapshot() 就能看到远端托管会话与待审批
  const snapB = await bridgeB.getBackgroundTasksSnapshot();
  assert.equal(snapB.managedByHub, true);
  assert.equal(snapB.totalRunning, 1);
  assert.equal(snapB.totalPendingApprovals, 1);
  assert.equal(snapB.sessions[0].detached, true);

  // 先重新挂载会话开始消费增量流，再解决后台审批
  await bridgeB.reattachManagedSession({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    permissionMode: "default"
  });

  const resolved = await bridgeB.resolveBackgroundApproval(
    "appr-hub-1",
    "approve",
    created.session.id
  );
  assert.equal(resolved.ok, true);
  assert.equal(resolved.decision, "approve");

  const resumedDone = await waitForCondition(() =>
    eventsB.find((ev) => ev.type === "status" && ev.isRunning === false)
  );
  assert.ok(resumedDone, "bridgeB should observe resumed turn completion after approval");
  assert.equal(
    eventsB.some((ev) => ev.type === "text_delta" && ev.delta.includes("Approved and resumed.")),
    true
  );

  // 6. 验证 HubDaemonBackend 游标断层检测与快照兜底
  const gapAlerts = [];
  const gapBackend = new HubDaemonBackend({
    client: clientB,
    initialCursor: 1,
    pollIntervalMs: 500,
    onGapDetected: (info) => gapAlerts.push(info)
  });
  // 向 Hub 推送多条事件将环形缓冲（上限 6）挤出 cursor 1..2
  for (let i = 0; i < 4; i += 1) {
    await hubManager.promptSession({
      sessionId: created.session.id,
      message: `overflow-${i}`
    });
  }
  await gapBackend.start({ sessionId: created.session.id, cwd: workDir });
  assert.equal(gapAlerts.length >= 1, true, "HubDaemonBackend 检测到游标断层应触发快照兜底回调");
  // 默认 stop() 走 detach，不会杀死远端 Hub 会话
  await gapBackend.stop();
  assert.equal((await hubManager.listSessions({ sessionId: created.session.id })).sessions.length, 1);
  assert.equal(isPidAlive(childRpcPid), true);

  // 7. 显式 detachOnly: false（或配置 detachOnQuit: false）时终止远端托管进程
  dynamicHubConfig = { enabled: true, detachOnQuit: false };
  await bridgeB.dispose();
  const hubAfterTerminate = await hubManager.listSessions({ sessionId: created.session.id });
  assert.equal(hubAfterTerminate.sessions.length, 0);
  const childDead = await waitForCondition(() => !isPidAlive(childRpcPid), 3000);
  assert.equal(childDead, true);
});

test("HubDaemonClient aligns DEFAULT_HUB_PORT=30143, respects env isolation, falls back past 30142/30143 on autoStart, and reports hub.log tail", async (t) => {
  assert.equal(DEFAULT_HUB_PORT, 30143);
  assert.equal(DEFAULT_HUB_PORT, DAEMON_DEFAULT_HUB_PORT);

  // 1. 验证未显式传 stateDir/port 时自动尊重 EQUAXIS_HUB_STATE_DIR 与 EQUAXIS_HUB_PORT="0"，并从 hub.state.json 读取实际动态端口
  const isolated = withIsolatedHome(t, "equaxis-hub-client-env-");
  const envClient = new HubDaemonClient({
    repoRoot,
    autoStart: true
  });
  assert.equal(envClient.stateDir, path.resolve(isolated.hubStateDir));
  t.after(async () => {
    await envClient.stopDaemon().catch(() => {});
  });

  const envStatus = await envClient.status();
  assert.equal(envStatus.running, true);
  assert.ok(Number.isInteger(envStatus.port) && envStatus.port > 0);
  assert.notEqual(envStatus.port, 30142);
  await envClient.stopDaemon();

  // 2. 预先占用 30142（桌面 Bridge）与 30143（默认 Hub 端口），验证无显式 port 的 autoStart 仍能自动回退空闲端口成功拉起
  delete process.env.EQUAXIS_HUB_PORT;
  await occupyLoopbackPortIfFree(t, 30142);
  await occupyLoopbackPortIfFree(t, DEFAULT_HUB_PORT);

  const fallbackStateDir = createTempDir(t, "equaxis-hub-client-fallback-");
  const fallbackClient = new HubDaemonClient({
    repoRoot,
    stateDir: fallbackStateDir,
    autoStart: true
  });
  t.after(async () => {
    await fallbackClient.stopDaemon().catch(() => {});
  });

  const fallbackStatus = await fallbackClient.status();
  assert.equal(fallbackStatus.running, true);
  assert.ok(Number.isInteger(fallbackStatus.port) && fallbackStatus.port > 0);
  assert.notEqual(fallbackStatus.port, 30142);
  assert.notEqual(fallbackStatus.port, DEFAULT_HUB_PORT);
  await fallbackClient.stopDaemon();

  // 3. 验证 startDaemon 子进程非 0 退出时，错误消息附带 hub.log 尾部上下文
  const failDir = createTempDir(t, "equaxis-hub-client-fail-log-");
  const logLines = Array.from({ length: 24 }, (_, idx) => `[stderr] hub-boot-line-${idx + 1}`);
  fs.writeFileSync(path.join(failDir, "hub.log"), `${logLines.join("\n")}\n`, "utf8");

  const failClient = new HubDaemonClient({
    repoRoot,
    stateDir: failDir,
    autoStart: true,
    spawnImpl() {
      const fake = new EventEmitter();
      fake.stdout = new EventEmitter();
      fake.stderr = new EventEmitter();
      queueMicrotask(() => {
        fake.stderr.emit("data", "spawned hub CLI failed");
        fake.emit("exit", 1);
      });
      return fake;
    }
  });

  await assert.rejects(
    () => failClient.status(),
    (err) => {
      assert.equal(err?.code, "ESTARTFAILED");
      assert.match(err.message, /hub\.log \(tail\)/);
      assert.ok(err.message.includes("hub-boot-line-24"));
      assert.ok(err.message.includes("hub-boot-line-5"));
      assert.equal(err.message.includes("hub-boot-line-4\n"), false);
      return true;
    }
  );
});

test("HubDaemonClient /sessions/ensure 保持 60s+ 超时预算且不被短 requestTimeoutMs 提前掐断", async (t) => {
  assert.ok(hubClientMod.DEFAULT_ENSURE_SESSION_TIMEOUT_MS >= 60_000);
  assert.ok(
    hubClientMod.resolveEnsureSessionTimeoutMs(5000, {
      EQUAXIS_PI_RPC_READY_TIMEOUT_MS: "50000"
    }) >= 65_000
  );

  const dir = createTempDir(t, "equaxis-hub-ensure-budget-");
  const stateDir = path.join(dir, "hub-state");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: () => ({
      async start() {
        await new Promise((resolve) => setTimeout(resolve, 650));
      },
      async stop() {},
      isAlive: () => true,
      onEvent: () => () => {},
      onExit: () => () => {}
    })
  });
  const started = await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const client = new HubDaemonClient({
    repoRoot,
    stateDir,
    port: started.port,
    token: daemon.readToken(),
    requestTimeoutMs: 400
  });
  const ensured = await client.ensureSession({
    sessionId: "sess-slow-cold-boot",
    cwd: workDir,
    permissionMode: "default"
  });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.created, true);
  assert.equal(ensured.session?.sessionId, "sess-slow-cold-boot");
});

test("HubDaemonClient 自动识别陈旧不兼容 Hub（空闲热重启升级，忙碌时不强杀）", async (t) => {
  const stateDir = createTempDir(t, "equaxis-hub-stale-compat-");
  const token = "stale-hub-token-0123456789";
  let runningSessionCount = 1;
  let stopCalls = 0;

  const staleServer = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          status: "running",
          runningSessionCount,
          supportedPermissionModes: ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass"]
        })
      );
      return;
    }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          running: true,
          pid: process.pid,
          host: "127.0.0.1",
          port: stalePort,
          supportedPermissionModes: ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass"]
        })
      );
      return;
    }
    if (req.method === "POST" && req.url === "/stop") {
      if (req.headers["x-equaxis-token"] !== token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
        return;
      }
      stopCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      staleServer.close();
      staleServer.closeAllConnections?.();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => staleServer.listen(0, "127.0.0.1", resolve));
  const staleAddr = staleServer.address();
  const stalePort = typeof staleAddr === "object" && staleAddr ? staleAddr.port : 0;
  t.after(() => {
    try {
      staleServer.close();
      staleServer.closeAllConnections?.();
    } catch {
      // ignore cleanup error
    }
  });

  fs.writeFileSync(
    path.join(stateDir, "hub.state.json"),
    JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: stalePort, status: "running" }),
    "utf8"
  );
  fs.writeFileSync(path.join(stateDir, "hub.token"), token, "utf8");

  const client = new HubDaemonClient({
    repoRoot,
    stateDir,
    port: 0,
    autoStart: true
  });
  t.after(async () => {
    await client.stopDaemon().catch(() => {});
  });

  // 1) 有运行中会话时不得强停陈旧 Hub
  const busyStatus = await client.status();
  assert.equal(busyStatus.port, stalePort);
  assert.equal(stopCalls, 0);

  // 2) 运行中会话清零后自动停掉陈旧 Hub 并拉起新版（包含 zen 模式能力）
  runningSessionCount = 0;
  const upgradedStatus = await client.status();
  assert.equal(stopCalls, 1);
  assert.equal(upgradedStatus.running, true);
  assert.notEqual(upgradedStatus.port, stalePort);
  assert.equal(upgradedStatus.supportedPermissionModes?.includes("zen"), true);
});

test("HubDaemonBackend does not resurrect stopped ask_user across restart and clears stale 404 / vanished snapshot approvals", async (t) => {
  const dir = createTempDir(t, "equaxis-hub-ask-zombie-");
  const stateDir = path.join(dir, "hub-state");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const backends = new Map();
  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: (ctx) => {
      const listeners = new Set();
      const pendingApprovals = new Map();
      let alive = false;
      const emit = (ev) => {
        for (const cb of [...listeners]) cb({ sessionId: ctx.sessionId, ...ev });
      };
      const api = {
        async start() { alive = true; },
        async stop() { alive = false; },
        isAlive: () => alive,
        onEvent: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
        onExit: () => () => {},
        async prompt() {
          const aid = `ask-${ctx.sessionId}-1`;
          const approval = {
            id: aid,
            toolName: "ask_user",
            summary: "Pick an option?",
            risk: "low",
            createdAt: new Date().toISOString(),
            status: "pending",
            interactionKind: "ask_user",
            dialogMethod: "select",
            options: ["Option A", "Option B"]
          };
          pendingApprovals.set(aid, approval);
          emit({ type: "status", isRunning: true });
          emit({ type: "approval_requested", approval });
          return { disposition: "started" };
        },
        getPendingApprovals: () => [...pendingApprovals.values()],
        resolveApprovalDialog: (approvalId, decision) => {
          if (!pendingApprovals.has(approvalId)) return false;
          pendingApprovals.delete(approvalId);
          emit({ type: "approval_resolved", id: approvalId, decision });
          return true;
        },
        emitAskUser(id) {
          const approval = {
            id,
            toolName: "ask_user",
            summary: "Question?",
            risk: "low",
            createdAt: new Date().toISOString(),
            status: "pending",
            interactionKind: "ask_user",
            dialogMethod: "select",
            options: ["Yes", "No"]
          };
          pendingApprovals.set(id, approval);
          emit({ type: "approval_requested", approval });
        }
      };
      backends.set(`${ctx.sessionId}:${ctx.permissionMode}`, api);
      return api;
    }
  });
  const started = await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const client = new HubDaemonClient({
    repoRoot,
    stateDir,
    port: started.port,
    token: daemon.readToken()
  });

  // (a) 停掉带挂起 ask_user 的旧会话后重启同 sessionId：新 backend 不得复活僵尸 ask_user
  const backend1 = new HubDaemonBackend({ client, pollIntervalMs: 60_000 });
  t.after(async () => { await backend1.stop({ terminateRemote: false }).catch(() => {}); });
  await backend1.start({ sessionId: "sess-ask-restart", cwd: workDir, permissionMode: "default" });
  await backend1.prompt({ message: "ask something" });
  await backend1.pollOnce();
  assert.equal(backend1.getPendingApprovals().length, 1);

  await daemon.stopSession("sess-ask-restart");
  await backend1.stop({ terminateRemote: false }).catch(() => {});

  const backend2 = new HubDaemonBackend({ client, pollIntervalMs: 60_000 });
  const events2 = [];
  backend2.onEvent((ev) => events2.push(ev));
  t.after(async () => { await backend2.stop({ terminateRemote: false }).catch(() => {}); });
  await backend2.start({ sessionId: "sess-ask-restart", cwd: workDir, permissionMode: "zen" });
  await backend2.pollOnce();
  assert.equal(backend2.getPendingApprovals().length, 0);
  assert.equal(events2.some((e) => e.type === "approval_requested"), false);

  // (b) Hub 返回 404 时，resolveApprovalRemote 必须同步清理本地僵尸并广播 approval_resolved
  const backend3 = new HubDaemonBackend({ client, pollIntervalMs: 60_000 });
  const events3 = [];
  backend3.onEvent((ev) => events3.push(ev));
  t.after(async () => { await backend3.stop({ terminateRemote: false }).catch(() => {}); });
  await backend3.start({ sessionId: "sess-stale-404", cwd: workDir, permissionMode: "default" });
  backends.get("sess-stale-404:default").emitAskUser("ask-stale-404");
  await backend3.pollOnce();
  assert.equal(backend3.getPendingApprovals().length, 1);

  await daemon.stopSession("sess-stale-404");
  const resolved404 = await backend3.resolveApprovalRemote("ask-stale-404", "deny");
  assert.equal(resolved404, false);
  assert.equal(backend3.getPendingApprovals().length, 0);
  assert.ok(
    events3.some((e) => e.type === "approval_resolved" && e.id === "ask-stale-404" && e.outcome === "cancelled"),
    "404 on resolveApprovalRemote must clear stale pending approval and emit approval_resolved"
  );

  // (c) applySessionSnapshot（经 getState）发现 Hub 侧待审批已消失时，应同步触发 approval_resolved
  const workDir2 = path.join(dir, "work2");
  fs.mkdirSync(workDir2, { recursive: true });
  const backend4 = new HubDaemonBackend({ client, pollIntervalMs: 60_000 });
  const events4 = [];
  backend4.onEvent((ev) => events4.push(ev));
  t.after(async () => { await backend4.stop({ terminateRemote: false }).catch(() => {}); });
  await backend4.start({ sessionId: "sess-snap-404", cwd: workDir, permissionMode: "default" });
  backends.get("sess-snap-404:default").emitAskUser("ask-snap-404");
  await backend4.pollOnce();
  assert.equal(backend4.getPendingApprovals().length, 1);

  await daemon.ensureSession({ sessionId: "sess-snap-404", cwd: workDir2, permissionMode: "zen" });
  await backend4.getState();
  assert.equal(backend4.getPendingApprovals().length, 0);
  assert.ok(
    events4.some((e) => e.type === "approval_resolved" && e.id === "ask-snap-404" && e.outcome === "cancelled"),
    "applySessionSnapshot must emit approval_resolved when stale pending approval disappears on Hub"
  );
});

test("HubDaemonBackend forwards todo_updated, swarm_updated, and swarm_board_message while filtering unknown events", async (t) => {
  const dir = createTempDir(t, "equaxis-hub-workspace-events-");
  const stateDir = path.join(dir, "hub-state");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const sessionId = "sess-workspace-stream";
  const nowIso = "2026-12-11T01:45:00.000Z";
  const graph = {
    schemaVersion: 1,
    sessionId,
    objective: "验证任务与 Swarm 实时流转发",
    focus: "补齐 STREAM_EVENT_TYPES 白名单",
    items: [
      { id: "t1", title: "修复 Hub 事件白名单", status: "in_progress", blockedBy: [], updatedAt: nowIso },
      { id: "t2", title: "补充回归测试", status: "pending", blockedBy: ["t1"], updatedAt: nowIso }
    ],
    revision: 2,
    updatedAt: nowIso
  };
  const encodedTodo = encodeWorkspaceEvent({ kind: "todo.snapshot", graph });
  const parsedStatus = parseEquaxisStatusPayload("equaxis.event", encodedTodo);
  assert.deepEqual(parsedStatus, { kind: "todo_updated", graph });

  const overview = {
    swarmId: "swarm-1",
    title: "回归验证",
    status: "running",
    workers: [{ name: "worker-1", state: "working", taskSummary: "检查事件流" }],
    headSeq: 1,
    updatedAt: nowIso
  };
  const boardMessage = {
    seq: 1,
    swarmId: "swarm-1",
    agent: "worker-1",
    text: "事件已就绪",
    createdAt: nowIso
  };

  let emitEvent = null;
  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: (ctx) => {
      const listeners = new Set();
      let alive = false;
      emitEvent = (ev) => {
        for (const cb of [...listeners]) cb({ sessionId: ctx.sessionId, ...ev });
      };
      return {
        async start() { alive = true; },
        async stop() { alive = false; },
        isAlive: () => alive,
        onEvent: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
        onExit: () => () => {},
        async prompt() { return { disposition: "started" }; },
        getPendingApprovals: () => [],
        resolveApprovalDialog: () => false
      };
    }
  });
  const started = await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const client = new HubDaemonClient({
    repoRoot,
    stateDir,
    port: started.port,
    token: daemon.readToken()
  });
  const backend = new HubDaemonBackend({ client, pollIntervalMs: 60_000 });
  const received = [];
  backend.onEvent((ev) => received.push(ev));
  t.after(async () => {
    await backend.stop({ terminateRemote: false }).catch(() => {});
  });

  await backend.start({ sessionId, cwd: workDir, permissionMode: "default" });
  emitEvent({ type: "todo_updated", graph: parsedStatus.graph });
  emitEvent({ type: "swarm_updated", overview });
  emitEvent({ type: "swarm_board_message", swarmId: "swarm-1", message: boardMessage });
  emitEvent({ type: "unknown_internal_event", payload: 1 });

  await backend.pollOnce();

  const todoEv = received.find((e) => e.type === "todo_updated");
  assert.ok(todoEv, "todo_updated must be forwarded by HubDaemonBackend");
  assert.equal(todoEv.graph.revision, 2);
  assert.equal(todoEv.graph.items.length, 2);

  const swarmEv = received.find((e) => e.type === "swarm_updated");
  assert.ok(swarmEv, "swarm_updated must be forwarded by HubDaemonBackend");
  assert.equal(swarmEv.overview.swarmId, "swarm-1");
  assert.deepEqual(swarmEv.overview.workers, overview.workers);

  const boardEv = received.find((e) => e.type === "swarm_board_message");
  assert.ok(boardEv, "swarm_board_message must be forwarded by HubDaemonBackend");
  assert.equal(boardEv.swarmId, "swarm-1");
  assert.equal(boardEv.message.text, "事件已就绪");

  assert.equal(
    received.some((e) => e.type === "unknown_internal_event"),
    false,
    "unknown events outside STREAM_EVENT_TYPES must still be filtered out"
  );
});

test("HubDaemonClient timeouts exceed server budgets and HubDaemonBackend.pollOnce stops on detach/stop", async (t) => {
  const client = new HubDaemonClient({
    repoRoot,
    stateDir: os.tmpdir(),
    host: "127.0.0.1",
    port: 1,
    token: "tok"
  });
  const recorded = [];
  client.requestAuthenticated = async (method, urlPath, _body, timeoutMs) => {
    recorded.push({ method, urlPath, timeoutMs });
    return { ok: true, removed: 0, rules: [], thinkingLevel: "low", data: { provider: "openai", id: "gpt-4o" } };
  };
  await client.setSessionMode("s1", "default");
  await client.setSessionModel("s1", "openai", "gpt-4o");
  await client.setSessionThinkingLevel("s1", "low");
  await client.promptSession({ sessionId: "s1", message: "hi" });
  await client.revokeApprovalRule({ sessionId: "s1", id: "r1" });

  const byPath = new Map(recorded.map((r) => [r.urlPath, r.timeoutMs]));
  assert.ok((byPath.get("/sessions/mode") ?? 0) >= 15_000);
  assert.ok((byPath.get("/sessions/model") ?? 0) >= 40_000);
  assert.ok((byPath.get("/sessions/thinking") ?? 0) >= 40_000);
  assert.ok((byPath.get("/sessions/prompt") ?? 0) >= 70_000);
  assert.ok((byPath.get("/approvals/rules/revoke") ?? 0) >= 20_000);

  // pollOnce must drop events if detached/stopped while awaiting getEvents or mid-loop
  let resolveEvents;
  let backend;
  const mockClient = {
    getEvents: () => new Promise((resolve) => { resolveEvents = resolve; }),
    detachClient: async () => {},
    stopSession: async () => {},
    listSessions: async () => []
  };
  backend = new HubDaemonBackend({ client: mockClient, pollIntervalMs: 60_000 });
  backend.sessionId = "s-detach";
  backend.alive = true;
  backend.detached = false;
  const emitted = [];
  backend.onEvent((ev) => {
    emitted.push(ev);
    // Detach mid-loop on first event to verify loop breaks before second event
    if (ev.type === "text_delta" && ev.delta === "first") {
      backend.detached = true;
    }
  });

  // Case A: detached before getEvents resolves
  const p1 = backend.pollOnce();
  backend.detached = true;
  resolveEvents({
    events: [{ cursor: 1, sessionId: "s-detach", type: "text_delta", messageId: "m1", delta: "stale" }],
    latestCursor: 1,
    oldestCursor: 1,
    hasMore: false,
    gap: false
  });
  await p1;
  assert.equal(emitted.length, 0);

  // Case B: detached during event delivery loop
  backend.detached = false;
  const p2 = backend.pollOnce();
  resolveEvents({
    events: [
      { cursor: 1, sessionId: "s-detach", type: "text_delta", messageId: "m1", delta: "first" },
      { cursor: 2, sessionId: "s-detach", type: "text_delta", messageId: "m1", delta: "second" }
    ],
    latestCursor: 2,
    oldestCursor: 1,
    hasMore: false,
    gap: false
  });
  await p2;
  assert.deepEqual(emitted.map((e) => e.delta), ["first"]);
});

