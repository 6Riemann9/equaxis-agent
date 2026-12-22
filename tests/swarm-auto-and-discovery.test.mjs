import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-swarm-auto-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { decodeWorkspaceEvent } from "#protocol/workspace-events";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { listPendingApprovals, writeApprovalDecision } from "../src/approval-queue.mjs";
import { requestToolApproval } from "../src/harness/approval-flow.mjs";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { createBoardStore } from "../src/swarm/board-store.mjs";
import { createRosterStore } from "../src/swarm/roster-store.mjs";
import { createSwarmClient } from "../src/swarm/swarm-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(t, prefix = "equaxis-swarm-auto-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    for (let i = 0; i < 8; i += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        // catch-ok: Windows 文件句柄异步释放时短暂重试
        await new Promise((r) => setTimeout(r, 40 * (i + 1)));
      }
    }
  });
  return dir;
}

function createFakeHubBackendFactory() {
  const records = [];
  const factory = async (context) => {
    const eventListeners = new Set();
    const exitListeners = new Set();
    let alive = false;
    const rec = {
      context,
      startOptions: null,
      prompts: [],
      emitEvent: (ev) => {
        for (const cb of [...eventListeners]) cb({ sessionId: context.sessionId, ...ev });
      },
      emitExit: (info) => {
        alive = false;
        for (const cb of [...exitListeners]) cb(info);
      }
    };
    const backend = {
      async start(opts) {
        alive = true;
        rec.startOptions = opts ?? null;
      },
      async stop() {
        alive = false;
      },
      isAlive() {
        return alive;
      },
      onEvent(cb) {
        eventListeners.add(cb);
        return () => eventListeners.delete(cb);
      },
      onExit(cb) {
        exitListeners.add(cb);
        return () => exitListeners.delete(cb);
      },
      async prompt(message) {
        rec.prompts.push(message);
        rec.emitEvent({ type: "status", isRunning: true });
        return { disposition: "started" };
      },
      async abort() {
        rec.emitEvent({ type: "status", isRunning: false });
      },
      async setModel(provider, modelId) {
        return { provider, id: modelId };
      },
      getPendingApprovals() {
        return [];
      },
      getState() {
        return { sessionId: context.sessionId, isRunning: false };
      }
    };
    rec.backend = backend;
    records.push(rec);
    return backend;
  };
  return { records, factory };
}

test("A1: /mode auto 同步环境变量并让 swarm add Worker 继承 auto 权限模式，同时事件携带 cwd 与 sessionId", async (t) => {
  const workspace = makeTempDir(t, "equaxis-swarm-a1-ws-");
  const stateDir = makeTempDir(t, "equaxis-swarm-a1-hub-");
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevHubDir = process.env.EQUAXIS_HUB_STATE_DIR;
  const prevSwarmId = process.env.EQUAXIS_SWARM_ID;

  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({ reliability: { mode: "enforce", approval: { highRiskBash: true } } }),
    "utf8"
  );

  const { records, factory } = createFakeHubBackendFactory();
  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: factory
  });
  await daemon.startDetached({ inProcess: true });

  process.env.EQUAXIS_HOME = path.join(workspace, ".equaxis-home");
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "default";
  process.env.EQUAXIS_HUB_STATE_DIR = stateDir;
  delete process.env.EQUAXIS_SWARM_ID;
  process.chdir(workspace);

  let loadedRuntime = null;
  let activeCtx = null;

  t.after(async () => {
    try {
      for (const ext of loadedRuntime?.extensions ?? []) {
        for (const h of ext.handlers.get("session_shutdown") ?? []) {
          await h({}, activeCtx);
        }
      }
    } catch {
      // catch-ok: 测试清理阶段尽力回收扩展生命周期
    }
    await resetTelemetryHubs();
    await daemon.stop().catch(() => null);
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
    if (prevHubDir === undefined) delete process.env.EQUAXIS_HUB_STATE_DIR;
    else process.env.EQUAXIS_HUB_STATE_DIR = prevHubDir;
    if (prevSwarmId === undefined) delete process.env.EQUAXIS_SWARM_ID;
    else process.env.EQUAXIS_SWARM_ID = prevSwarmId;
  });

  const loaded = await discoverAndLoadExtensions(
    [
      path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts"),
      path.join(repoRoot, ".pi", "extensions", "swarm.ts")
    ],
    workspace,
    path.join(workspace, ".pi", "agent")
  );
  loadedRuntime = loaded;
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  const swarmExt = loaded.extensions.find((ext) => path.basename(ext.path) === "swarm.ts");
  assert.ok(harness && swarmExt, "both extensions must load");

  const modeCmd = harness.commands.get("mode");
  const swarmTool = swarmExt.tools.get("swarm")?.definition ?? swarmExt.tools.get("swarm");
  assert.ok(modeCmd && swarmTool, "/mode command and swarm tool must exist");

  const statusUpdates = [];
  const fakeCtx = {
    cwd: workspace,
    hasUI: true,
    mode: "rpc",
    model: { provider: "openai", id: "gpt-5" },
    sessionManager: {
      getSessionId: () => "coord-auto-sess-1",
      getSessionFile: () => undefined,
      getBranch: () => [],
      getEntries: () => []
    },
    ui: {
      notify: () => {},
      setStatus: (key, val) => statusUpdates.push({ key, val }),
      select: async () => undefined
    }
  };
  activeCtx = fakeCtx;

  for (const h of harness.handlers.get("session_start") ?? []) {
    await h({ type: "session_start", reason: "startup" }, fakeCtx);
  }

  // 1) 通过 /mode auto 热切换，检查环境变量同步生效
  await modeCmd.handler("auto", fakeCtx);
  assert.equal(
    process.env.EQUAXIS_DESKTOP_PERMISSION_MODE,
    "auto",
    "/mode auto 必须同步更新 process.env.EQUAXIS_DESKTOP_PERMISSION_MODE"
  );

  // 2) 调用 swarm add，验证 coordinator 和派生 worker 均继承 auto 模式
  await swarmTool.execute(
    "tc-add-auto",
    { action: "add", name: "worker", n: 2, brief: "run low-friction research", workspace: "inherit" },
    undefined,
    undefined,
    fakeCtx
  );

  assert.equal(records.length, 2);
  for (const rec of records) {
    assert.equal(
      rec.context.permissionMode,
      "auto",
      `Worker ${rec.context.sessionId} 必须继承 auto 权限模式，实际为 ${rec.context.permissionMode}`
    );
  }

  // 3) 检查广播的 swarm.update 事件包含 cwd、隔离 swarmId 和 worker.sessionId
  const swarmEvents = statusUpdates
    .map((item) => decodeWorkspaceEvent(item.key, item.val))
    .filter((ev) => ev?.kind === "swarm.update");
  assert.ok(swarmEvents.length >= 1, "应广播 swarm.update 事件");
  const latestUpdate = swarmEvents[swarmEvents.length - 1];
  assert.match(latestUpdate.swarmId ?? "", /^s-/, "默认协调方 swarmId 必须按会话隔离为 s-<id>");
  assert.equal(fs.realpathSync.native(latestUpdate.cwd ?? ""), fs.realpathSync.native(workspace), "swarm.update 必须携带 cwd");
  assert.equal(latestUpdate.workers.length, 2);
  assert.ok(latestUpdate.workers[0].sessionId, "swarm.update worker 必须携带 sessionId");

  const { resolveProjectRuntimeDir } = await import("#protocol/equaxis-paths");
  const rosterPath = path.join(resolveProjectRuntimeDir(workspace, { defaultSubdir: "swarms" }), latestUpdate.swarmId, "roster.json");
  const roster = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
  assert.equal(roster.members.coordinator.permissionMode, "auto");
  assert.equal(roster.members["worker-1"].permissionMode, "auto");
  assert.equal(roster.members["worker-2"].permissionMode, "auto");
});

test("A2: ctx.hasUI 下 requestToolApproval 并发监听文件审批队列并在写入 decision 后立刻解除阻塞", async (t) => {
  const ws = makeTempDir(t, "equaxis-swarm-a2-ws-");
  let abortedByFlow = false;
  const statuses = [];

  const timer = setTimeout(() => {
    const pending = listPendingApprovals(ws, ".pi/runtime").find(item => item.toolCallId === "tc-web-wake-1");
    writeApprovalDecision(ws, ".pi/runtime", pending.requestId, "approve");
  }, 60);

  const startedAt = Date.now();
  try {
    const res = await requestToolApproval({
      event: { toolCallId: "tc-web-wake-1", toolName: "bash", input: { command: "curl https://example.com" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        mode: "rpc",
        ui: {
          notify: () => {},
          setStatus: (k, v) => statuses.push({ k, v }),
          select: (_title, _options, opts) =>
            new Promise((_resolve) => {
              opts?.signal?.addEventListener?.(
                "abort",
                () => {
                  abortedByFlow = true;
                },
                { once: true }
              );
            })
        }
      },
      state: {
        mode: "enforce",
        approvedCalls: 0,
        blockedCalls: 0,
        batchApprovedTurn: false,
        toolCallsThisTurn: 0,
        highRiskCallsThisTurn: 0,
        phase: "planning",
        sessionApprovalRules: []
      },
      config: {
        approval: { timeoutMs: 8000, webQueue: { enabled: true, timeoutMs: 8000 } },
        traceDir: ".pi/runtime"
      },
      projectRoot: ws,
      classification: { risk: "high", reason: "requires approval", approval: true },
      decision: { toolCallId: "tc-web-wake-1", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });

    const elapsed = Date.now() - startedAt;
    assert.equal(res.approved, true, "文件审批队列写入 approve 后必须放行工具调用");
    assert.equal(res.outcome, "approved");
    assert.equal(abortedByFlow, true, "文件审批队列先行返回后必须中止挂起的 select 对话框");
    assert.ok(elapsed < 2000, `文件队列审批必须在 <2s 内唤醒，实际耗时 ${elapsed}ms`);
  } finally {
    clearTimeout(timer);
  }
});

test("B1: createSwarmClient 自动发现同项目 .hub-cli-* Hub 且 roster/board 存储感知跨进程磁盘写入", async (t) => {
  const projectRoot = makeTempDir(t, "equaxis-swarm-b1-ws-");
  const prevHubDir = process.env.EQUAXIS_HUB_STATE_DIR;
  delete process.env.EQUAXIS_HUB_STATE_DIR;
  t.after(() => {
    if (prevHubDir === undefined) delete process.env.EQUAXIS_HUB_STATE_DIR;
    else process.env.EQUAXIS_HUB_STATE_DIR = prevHubDir;
  });

  const { factory } = createFakeHubBackendFactory();
  const clientA = createSwarmClient({
    projectRoot,
    preferExternal: false,
    autoStartInProcess: true,
    sessionBackendFactory: factory
  });
  const clientB = createSwarmClient({
    projectRoot,
    preferExternal: true,
    autoStartInProcess: false
  });
  t.after(async () => {
    await clientB.dispose().catch(() => null);
    await clientA.dispose().catch(() => null);
  });

  const connA = await clientA.ensure();
  await clientA.add({ name: "bee", n: 2, brief: "parallel tasks" });

  // clientB 未传 stateDir 也未开 autoStartInProcess，应自动发现并连接到 clientA 的 .hub-cli-* Hub
  const ovB = await clientB.overview("default");
  const connB = await clientB.ensure();
  assert.equal(ovB.overview.workers.length, 2, "clientB 必须能直接查到 clientA 拉起的 2 个 worker");
  assert.equal(connB.stateDir, connA.stateDir, "clientB 必须复用 clientA 的 stateDir");

  const { resolveProjectRuntimeDir } = await import("#protocol/equaxis-paths");
  const swarmsDir = resolveProjectRuntimeDir(projectRoot, { defaultSubdir: "swarms" });
  const hubDirs = fs.readdirSync(swarmsDir).filter((name) => name.startsWith(".hub-cli-"));
  assert.equal(hubDirs.length, 1, "同项目不应多起第二个 .hub-cli-* Hub 目录");

  // 独立验证 createRosterStore 与 createBoardStore 能感知跨实例写入并热重载
  const diskProject = makeTempDir(t, "equaxis-swarm-b1-disk-");
  const writerRoster = createRosterStore({ projectRoot: diskProject, swarmId: "default" });
  const readerRoster = createRosterStore({ projectRoot: diskProject, swarmId: "default" });
  const writerBoard = createBoardStore({ projectRoot: diskProject, swarmId: "default" });
  const readerBoard = createBoardStore({ projectRoot: diskProject, swarmId: "default" });

  // 初始为空
  assert.equal(readerRoster.listWorkers().length, 0);
  assert.equal(readerBoard.readBoard().messages.length, 0);

  // writer 写入磁盘后，reader 必须自动按文件变化重载最新状态
  await new Promise((r) => setTimeout(r, 25));
  writerRoster.upsertMember({
    name: "scout-1",
    role: "worker",
    parent: "coordinator",
    depth: 1,
    state: "working",
    sessionId: "swarm-default-scout-1",
    cwd: diskProject
  });
  writerBoard.appendMessage({ agent: "coordinator", kind: "brief", text: "@scout-1 check files" });

  assert.equal(readerRoster.listWorkers().length, 1, "readerRoster 必须热重载磁盘新增 worker");
  assert.equal(readerBoard.readBoard().messages.length, 1, "readerBoard 必须热重载磁盘新增消息");
});

test("B-P1-9: createBoardStore.collectUnread 跨越超限噪声消息仍能捕获新 @mention", (t) => {
  const project = makeTempDir(t, "equaxis-board-unread-starve-");
  const board = createBoardStore({ projectRoot: project, swarmId: "noise-test" });

  // 先发送 240 条（超过 MAX_BOARD_LIMIT = 200）仅面向其他成员的噪声消息
  for (let i = 0; i < 240; i += 1) {
    board.appendMessage({ agent: "coordinator", kind: "chat", text: `@other-worker noise #${i}` });
  }
  const targetMsg = board.appendMessage({
    agent: "coordinator",
    kind: "chat",
    text: "@scout-target wake up after 240 noise posts"
  });

  const unread = board.collectUnread({ agent: "scout-target", since: 0, mentionsOnly: true });
  assert.equal(unread.head, targetMsg.seq);
  assert.equal(unread.matched.length, 1);
  assert.equal(unread.matched[0].seq, targetMsg.seq);
  assert.match(unread.matched[0].text, /wake up after 240 noise posts/);
});
