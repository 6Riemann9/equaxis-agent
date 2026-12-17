import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-swarm-rpc-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { createDaemonLifecycleOps } from "../src/hub-daemon/daemon-lifecycle.mjs";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";
import { createHubStorage } from "../src/hub-daemon/state-storage.mjs";
import { createSwarmClient } from "../src/swarm/swarm-client.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";

function makeTempDir(t, prefix = "equaxis-swarm-fix-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  return dir;
}

function createFakeChild(onCmd) {
  const child = new EventEmitter();
  child.pid = 40000 + Math.floor(Math.random() * 10000);
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = {
    writable: true,
    destroyed: false,
    on() {},
    once() {},
    write(chunk) {
      for (const raw of String(chunk).split(/\r?\n/)) {
        if (!raw.trim()) continue;
        const cmd = JSON.parse(raw);
        queueMicrotask(() => onCmd(cmd, child));
      }
    },
    end() {},
    destroy() {}
  };
  return child;
}

test("BUG-023: spawnOneWorker 在 ensure/prompt 失败时原子回滚 roster/board/fork/worktree 并允许同名重试", async (t) => {
  const dir = makeTempDir(t);
  let failEnsure = true;
  let failPrompt = false;
  const stoppedSessions = [];
  const emittedUpdates = [];
  const forkedFiles = [];

  const sessions = {
    ensureCalls: [],
    async ensureManagedSession(opts) {
      this.ensureCalls.push(opts);
      if (failEnsure) {
        const err = new Error("Pi RPC process exited (code=0, signal=null)");
        throw err;
      }
      return { sessionId: opts.sessionId, status: "running", isRunning: false };
    },
    async promptManagedSession() {
      if (failPrompt) throw new Error("prompt delivery timed out");
      return { ok: true, disposition: "started" };
    },
    async stopManagedSession({ sessionId }) {
      stoppedSessions.push(sessionId);
    },
    listManagedSessions() {
      return [];
    }
  };

  const srcSession = path.join(dir, "coord.jsonl");
  fs.writeFileSync(srcSession, "{}\n", "utf8");

  const mgr = createSwarmManager({
    projectRoot: dir,
    sessions,
    forkSessionImpl: async (_src, _cwd, sessionDir, sessionId) => {
      fs.mkdirSync(sessionDir, { recursive: true });
      const file = path.join(sessionDir, `${sessionId}.jsonl`);
      fs.writeFileSync(file, "{}\n", "utf8");
      forkedFiles.push(file);
      return { sessionFile: file, sessionId };
    },
    onEvent(ev) {
      if (ev.kind === "swarm.update") emittedUpdates.push(ev.overview);
    }
  });

  // 1) ensureManagedSession 失败（code=0）：无幽灵 stopped 成员、无孤立 fork 文件、trace 透传
  await assert.rejects(
    () =>
      mgr.add({
        name: "math-worker",
        brief: "solve math",
        fork: "coordinator",
        callerSessionFile: srcSession,
        traceContext: { traceId: "tr-coord-1", spanId: "sp-coord-1" }
      }),
    /code=0/
  );
  assert.equal(mgr.getOverview("default").workers.length, 0);
  assert.equal(mgr.readBoard({ swarmId: "default" }).messages.length, 0);
  assert.equal(fs.existsSync(forkedFiles[0]), false, "回滚必须清理孤立 fork 会话文件");
  assert.equal(sessions.ensureCalls[0].env.EQUAXIS_TRACE_ID, "tr-coord-1");
  assert.equal(sessions.ensureCalls[0].env.EQUAXIS_PARENT_SPAN_ID, "sp-coord-1");
  assert.equal(sessions.ensureCalls[0].env.EQUAXIS_SWARM_AGENT, "math-worker");

  // 2) 同名立即重试且在 brief append 之后、prompt 失败时，需同时回滚 board.jsonl 与 roster.json
  failEnsure = false;
  failPrompt = true;
  await assert.rejects(
    () => mgr.add({ name: "math-worker", brief: "retry brief rollback" }),
    /prompt delivery timed out/
  );
  assert.equal(mgr.getOverview("default").workers.length, 0);
  assert.equal(mgr.readBoard({ swarmId: "default" }).messages.length, 0, "回滚必须移除未成功投递的孤立 brief");
  assert.equal(stoppedSessions.includes("swarm-default-math-worker"), true);

  // 3) 批量 n=2 时第 2 个失败，应回滚第 1 个成员
  let count = 0;
  failPrompt = false;
  sessions.ensureManagedSession = async (opts) => {
    count += 1;
    if (count === 2) throw new Error("worker-2 failed");
    return { sessionId: opts.sessionId, status: "running", isRunning: false };
  };
  await assert.rejects(
    () => mgr.add({ name: "bee", n: 2, brief: "parallel slice" }),
    /worker-2 failed/
  );
  assert.equal(mgr.getOverview("default").workers.length, 0, "批量失败应原子回滚已孵化成员");

  // 4) 同名恢复：之前为 killed 的成员重试失败时必须保留 killed 快照而非直接抹除
  count = -10;
  const okRes = await mgr.add({ name: "math-worker", brief: "succeeds now" });
  assert.equal(okRes.added.length, 1);
  await mgr.killWorker({ name: "math-worker" });
  assert.equal(mgr.getOverview("default").workers[0].state, "killed");

  failEnsure = true;
  sessions.ensureManagedSession = async () => {
    throw new Error("boom on recreate");
  };
  await assert.rejects(() => mgr.add({ name: "math-worker", brief: "recreate fail" }), /boom/);
  assert.equal(mgr.getOverview("default").workers[0].state, "killed", "重建失败必须恢复既有 killed 快照");
});

test("BUG-023: pi-rpc-backend 与 daemon-lifecycle 注入 ELECTRON_RUN_AS_NODE=1 并执行 get_state 就绪握手", async (t) => {
  const seenSpawns = [];
  const sentCommands = [];

  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "mock-worker-cli.mjs",
    spawnImpl: (_cmd, _args, opts) => {
      seenSpawns.push(opts);
      const child = createFakeChild((cmd, ch) => {
        sentCommands.push(cmd.type);
        if (cmd.type === "get_state") {
          // 模拟 Windows 冷启动耗时 160ms（大于旧固定 100ms），且返回匹配模型以跳过多余 set_model
          setTimeout(() => {
            ch.stdout.write(
              `${JSON.stringify({
                type: "response",
                id: cmd.id,
                command: "get_state",
                success: true,
                data: {
                  sessionId: "worker-sess",
                  model: { provider: "openai", id: "gpt-5" },
                  thinkingLevel: "medium"
                }
              })}\n`
            );
          }, 160);
          return;
        }
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      });
      return child;
    }
  });
  t.after(() => backend.stop().catch(() => null));

  await backend.start({
    sessionId: "swarm-default-math",
    cwd: process.cwd(),
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: "medium",
    env: { ELECTRON_RUN_AS_NODE: "0", EQUAXIS_SWARM_AGENT: "math" }
  });

  assert.equal(seenSpawns.length, 1);
  assert.equal(seenSpawns[0].env.ELECTRON_RUN_AS_NODE, "1", "必须强制注入 ELECTRON_RUN_AS_NODE=1");
  assert.equal(seenSpawns[0].env.EQUAXIS_SWARM_AGENT, "math");
  assert.deepEqual(sentCommands, ["get_state"], "get_state 已匹配模型与思考等级时应跳过冗余 set_model/set_thinking_level");

  // 验证 daemon-lifecycle 启动参数同样包含 ELECTRON_RUN_AS_NODE=1
  const stateDir = makeTempDir(t, "equaxis-daemon-env-");
  const baseMgr = createHubDaemonManager({ stateDir, port: 0 });
  const files = baseMgr.files;
  const storage = createHubStorage({
    stateDir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    maxLogBytes: 8192,
    maxLogFiles: 2
  });
  const daemonSpawns = [];
  const ops = createDaemonLifecycleOps({
    stateDir,
    files,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    version: "1.5.0-test",
    maxLogBytes: 8192,
    maxLogFiles: 2,
    allowNonLoopback: false,
    containerBridge: false,
    allowPortFallback: false,
    daemonEntry: "scripts/hub-daemon.mjs",
    spawnImpl: (_cmd, _args, opts) => {
      daemonSpawns.push(opts);
      const ch = new EventEmitter();
      ch.pid = 999_888;
      ch.exitCode = null;
      ch.signalCode = null;
      ch.unref = () => {};
      queueMicrotask(() => ch.emit("exit", 0, null));
      return ch;
    },
    storage,
    getOwnedServer: () => null,
    startControlPlane: async () => {
      throw new Error("unused");
    }
  });
  await assert.rejects(() => ops.startDetached({ startTimeoutMs: 500 }), /exited before becoming ready/i);
  assert.equal(daemonSpawns[0].env.ELECTRON_RUN_AS_NODE, "1");
});

test("BUG-023: /swarms/* HTTP 控制面与 SwarmClient 透传脱敏后的结构化诊断摘要（非黑盒 Internal server error）", async (t) => {
  const dir = makeTempDir(t, "equaxis-swarm-diag-");
  const stateDir = path.join(dir, "hub-state");
  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: () => ({
      async start() {
        throw new Error("Pi RPC process exited (code=0, signal=null): Authorization: Bearer sk-secret-1234567890123456");
      },
      async stop() {},
      isAlive: () => false,
      onEvent: () => () => {},
      onExit: () => () => {}
    })
  });
  await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const token = daemon.readToken();
  const client = createSwarmClient({
    projectRoot: dir,
    stateDir,
    preferExternal: true,
    autoStartInProcess: false
  });
  t.after(() => client.dispose());

  await assert.rejects(
    () => client.add({ name: "crash-bee", brief: "diagnose me" }),
    (err) => {
      assert.notEqual(err.message, "Internal server error");
      assert.equal(err.code, "ERPCEXIT");
      assert.match(err.message, /code=0/);
      assert.equal(err.message.includes("sk-secret-1234567890123456"), false, "诊断摘要必须脱敏凭据");
      assert.equal(err.message.includes(token), false, "诊断摘要不得泄露 Hub token");
      assert.equal(err.diagnostic?.workerName, "crash-bee");
      assert.equal(err.diagnostic?.phase, "ensure_session");
      assert.equal(err.diagnostic?.exitCode, 0);
      return true;
    }
  );
});

test("BUG-011 & BUG-024: pi-rpc-backend 发出 aborted 独立中止态与 0-token TTFT 重试/idle stall 恢复", async (t) => {
  let promptAttempt = 0;
  let activeChild = null;

  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "mock-stall-cli.mjs",
    spawnImpl: () => {
      activeChild = createFakeChild((cmd, ch) => {
        if (cmd.type === "get_state") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "get_state", success: true, data: {} })}\n`);
          return;
        }
        if (cmd.type === "abort") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "abort", success: true })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          promptAttempt += 1;
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          if (promptAttempt === 1) {
            // 仅发空 message_start 后 0-token 假死，触发 TTFT stall 自动中止重试
            ch.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
          } else {
            // 第 2 次成功输出并演示工具中止独立状态
            ch.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
            ch.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } })}\n`);
            ch.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "t-abort", toolName: "bash", args: { command: "sleep 10" } })}\n`);
          }
          return;
        }
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      });
      return activeChild;
    }
  });
  t.after(() => backend.stop().catch(() => null));

  const events = [];
  backend.onEvent((ev) => events.push(ev));

  await backend.start({
    sessionId: "sess-stall-1",
    cwd: process.cwd(),
    permissionMode: "plan",
    ttftTimeoutMs: 60,
    streamIdleTimeoutMs: 180,
    autoRetryOnTtftStall: true
  });

  await backend.prompt({ message: "hi" });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !events.some((e) => e.type === "tool_start")) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.equal(promptAttempt, 2, "0-token TTFT 假死应触发中止并自动重试一次");
  assert.ok(events.some((e) => e.type === "system_notice" && e.level === "warn" && /stream_stalled/.test(e.message)));

  // 工具执行中应暂停 idle 看门狗超过 idleTimeoutMs (180ms) 而不会误杀
  await new Promise((r) => setTimeout(r, 230));
  assert.equal(events.some((e) => e.type === "error" && /stream_stalled/.test(e.message)), false);

  // 中止工具与助手消息应输出独立 aborted 标记，且 plan 模式下不误标 planPending
  await backend.abort();
  activeChild.stdout.write(
    `${JSON.stringify({ type: "tool_execution_end", toolCallId: "t-abort", isError: true, result: { content: [{ type: "text", text: "Operation aborted" }] } })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } })}\n`
  );
  await new Promise((r) => setTimeout(r, 30));

  const toolEnd = events.find((e) => e.type === "tool_end" && e.toolId === "t-abort");
  const msgEnd = events.find((e) => e.type === "message_end");
  assert.equal(toolEnd?.status, "aborted");
  assert.equal(toolEnd?.aborted, true);
  assert.equal(msgEnd?.aborted, true);
  assert.equal(msgEnd?.planPending, undefined);
});

test("BUG-024+: onIdleStall 先于 abort 发射 error(stream_stalled) 且不重复发射 status:isRunning=false", async (t) => {
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "mock-idle-order-cli.mjs",
    spawnImpl: () =>
      createFakeChild((cmd, ch) => {
        if (cmd.type === "get_state") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "get_state", success: true, data: {} })}\n`);
          return;
        }
        if (cmd.type === "abort") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "abort", success: true })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "halfway" } })}\n`);
          return;
        }
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      })
  });
  t.after(() => backend.stop().catch(() => null));

  const events = [];
  backend.onEvent((ev) => events.push(ev));

  await backend.start({
    sessionId: "sess-idle-order",
    cwd: process.cwd(),
    ttftTimeoutMs: 500,
    streamIdleTimeoutMs: 60
  });
  await backend.prompt({ message: "go" });

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !events.some((e) => e.type === "status" && e.isRunning === false)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await new Promise((r) => setTimeout(r, 30));

  const errIdx = events.findIndex((e) => e.type === "error" && /stream_stalled/.test(e.message));
  const stopIdx = events.findIndex((e) => e.type === "status" && e.isRunning === false);
  assert.ok(errIdx >= 0 && stopIdx > errIdx, "stream_stalled error 必须严格先于 status:isRunning=false 到达");
  assert.equal(
    events.filter((e) => e.type === "status" && e.isRunning === false).length,
    1,
    "onForceIdle 不得在 agent_settled 后重复发送 status:isRunning=false"
  );
});

test("工具完成后新子回合 (turn_start) 0-token 假死按 ttftTimeoutMs 快速触发中止且不注入伪造 Continue 用户消息", async (t) => {
  const promptMessages = [];
  let abortCount = 0;
  let activeChild = null;

  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "mock-subturn-ttft-cli.mjs",
    spawnImpl: () => {
      activeChild = createFakeChild((cmd, ch) => {
        if (cmd.type === "get_state") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "get_state", success: true, data: {} })}\n`);
          return;
        }
        if (cmd.type === "abort") {
          abortCount += 1;
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "abort", success: true })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          promptMessages.push(cmd.message);
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "turn_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "checking" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-sub-1", toolName: "bash", args: { command: "git diff --stat" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-sub-1", isError: false, result: { content: [{ type: "text", text: "1 file changed" }] } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "turn_end" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "turn_start" })}\n`);
          return;
        }
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      });
      return activeChild;
    }
  });
  t.after(() => backend.stop().catch(() => null));

  const events = [];
  backend.onEvent((ev) => events.push(ev));

  await backend.start({
    sessionId: "sess-subturn-ttft",
    cwd: process.cwd(),
    ttftTimeoutMs: 60,
    streamIdleTimeoutMs: 600
  });

  const startedAt = Date.now();
  await backend.prompt({ message: "run diff check" });

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && !events.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const elapsed = Date.now() - startedAt;

  assert.equal(abortCount, 1);
  assert.equal(promptMessages.length, 1, "工具后子回合假死绝不可发送伪造 Continue prompt 污染 JSONL");
  assert.equal(elapsed < 450, true, `应在 ttftTimeoutMs 内中止，而非干等 streamIdleTimeoutMs (elapsed=${elapsed}ms)`);
  const errIdx = events.findIndex((e) => e.type === "error" && /stream_stalled: 0-token TTFT timeout after tool calls/.test(e.message));
  const stopIdx = events.findIndex((e) => e.type === "status" && e.isRunning === false);
  assert.ok(errIdx >= 0 && stopIdx > errIdx, "子回合 TTFT 超时 error 必须严格先于 status:isRunning=false 到达");
  assert.equal(
    events.filter((e) => e.type === "status" && e.isRunning === false).length,
    1,
    "子回合 TTFT 超时后不得重复发射 status:isRunning=false"
  );
});

test("长任务默认 TTFT/Idle 阈值覆盖高上下文深度思考，且 compaction/auto_retry 期间暂停看门狗", async (t) => {
  const { DEFAULT_TTFT_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS } = await import("../src/hub-daemon/rpc-helpers.mjs");
  assert.ok(DEFAULT_TTFT_TIMEOUT_MS >= 180_000, `expected DEFAULT_TTFT_TIMEOUT_MS >= 180s, got ${DEFAULT_TTFT_TIMEOUT_MS}`);
  assert.ok(DEFAULT_IDLE_TIMEOUT_MS >= 240_000, `expected DEFAULT_IDLE_TIMEOUT_MS >= 240s, got ${DEFAULT_IDLE_TIMEOUT_MS}`);

  let activeChild = null;
  let abortCount = 0;
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "mock-compaction-retry-hold-cli.mjs",
    spawnImpl: () => {
      activeChild = createFakeChild((cmd, ch) => {
        if (cmd.type === "get_state") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "get_state", success: true, data: {} })}\n`);
          return;
        }
        if (cmd.type === "abort") {
          abortCount += 1;
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "abort", success: true })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "turn_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "echo ok" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-1", isError: false, result: { content: [{ type: "text", text: "ok" }] } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "turn_end" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "turn_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "compaction_start", reason: "threshold" })}\n`);
          return;
        }
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      });
      return activeChild;
    }
  });
  t.after(() => backend.stop().catch(() => null));

  const events = [];
  backend.onEvent((ev) => events.push(ev));

  await backend.start({
    sessionId: "sess-hold-compaction-retry",
    cwd: process.cwd(),
    ttftTimeoutMs: 60,
    streamIdleTimeoutMs: 180
  });
  await backend.prompt({ message: "long task" });

  // 1) compaction 期间超过 2x ttftTimeoutMs 绝不可触发误杀
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(abortCount, 0, "compaction_start 期间看门狗必须挂起");

  // 2) compaction 结束进入 auto_retry 期间同样挂起
  activeChild.stdout.write(`${JSON.stringify({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false })}\n`);
  activeChild.stdout.write(`${JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 200 })}\n`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(abortCount, 0, "auto_retry_start 期间看门狗必须挂起");

  // 3) 负向对照：auto_retry 结束后若仍 0-token 静默超过 ttftTimeoutMs，看门狗必须恢复并精准中止
  activeChild.stdout.write(`${JSON.stringify({ type: "auto_retry_end", success: true, attempt: 1 })}\n`);
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && !events.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(abortCount, 1, "auto_retry_end 后静默超时必须恢复触发中止");
});

test("P0-3: Hub control-plane -> managed-sessions -> pi-rpc-backend propagates EQUAXIS_TRACE_ID/PARENT_SPAN_ID and swarm syncs coordinator cost", async (t) => {
  const dir = makeTempDir(t, "equaxis-trace-e2e-p03-");
  const capturedChildEnvs = [];
  const startedOpts = [];

  const mgr = createHubDaemonManager({
    stateDir: path.join(dir, "hub-state"),
    port: 0,
    sessionBackendFactory: (context) => ({
      start: async (opts) => {
        startedOpts.push({ context, opts });
      },
      prompt: async () => ({ disposition: "started" }),
      stop: async () => {},
      isAlive: () => true,
      onEvent: () => () => {},
      onExit: () => () => {}
    })
  });
  const info = await mgr.startDetached({ inProcess: true });
  const token = mgr.readToken();
  t.after(async () => {
    await mgr.stop().catch(() => {});
  });

  const traceId = "deadbeef01234567deadbeef01234567";
  const parentSpanId = "cafebabe00112233";
  const ensureRes = await fetch(`${info.url}/sessions/ensure`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Equaxis-Token": token,
      "x-equaxis-trace-id": traceId,
      "x-equaxis-parent-span-id": parentSpanId
    },
    body: JSON.stringify({ sessionId: "hub-trace-sess", cwd: dir })
  });
  assert.equal(ensureRes.status, 200);
  const ensureJson = await ensureRes.json();
  assert.equal(ensureJson.ok, true);
  assert.equal(startedOpts[0]?.opts?.env?.EQUAXIS_TRACE_ID, traceId);
  assert.equal(startedOpts[0]?.opts?.env?.EQUAXIS_PARENT_SPAN_ID, parentSpanId);

  // pi-rpc-backend 同步将 traceContext 写入子进程环境
  const rpcBackend = createDefaultPiRpcSessionBackend({
    cliPath: path.join(dir, "fake-cli.mjs"),
    spawnImpl: (_cmd, _args, spawnOpts) => {
      capturedChildEnvs.push(spawnOpts.env);
      return createFakeChild((cmd, ch) => {
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      });
    }
  });
  await rpcBackend.start({
    sessionId: "rpc-trace-1",
    cwd: dir,
    traceContext: { traceId, parentSpanId }
  });
  await rpcBackend.stop();
  assert.equal(capturedChildEnvs[0]?.EQUAXIS_TRACE_ID, traceId);
  assert.equal(capturedChildEnvs[0]?.EQUAXIS_PARENT_SPAN_ID, parentSpanId);

  // swarm-manager 读取 EQUAXIS_PARENT_SPAN_ID 并同步 coordinator 费用（含基线隔离与退出状态）
  const coordFile = path.join(dir, "coord-session.jsonl");
  fs.writeFileSync(
    coordFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.1 } } } })}\n`,
    "utf8"
  );
  const prevTrace = process.env.EQUAXIS_TRACE_ID;
  const prevParentSpan = process.env.EQUAXIS_PARENT_SPAN_ID;
  process.env.EQUAXIS_TRACE_ID = traceId;
  process.env.EQUAXIS_PARENT_SPAN_ID = parentSpanId;
  t.after(() => {
    if (prevTrace === undefined) delete process.env.EQUAXIS_TRACE_ID;
    else process.env.EQUAXIS_TRACE_ID = prevTrace;
    if (prevParentSpan === undefined) delete process.env.EQUAXIS_PARENT_SPAN_ID;
    else process.env.EQUAXIS_PARENT_SPAN_ID = prevParentSpan;
  });

  const workerEnvs = [];
  const swarmMgr = createSwarmManager({
    projectRoot: dir,
    maxCostUsd: 1.0,
    sessions: {
      ensureManagedSession: async (p) => {
        workerEnvs.push(p.env);
        return { session: { sessionId: p.sessionId } };
      },
      promptManagedSession: async () => ({ accepted: true }),
      stopManagedSession: async () => {},
      listManagedSessions: () => []
    }
  });

  await swarmMgr.add({
    name: "trace-worker",
    brief: "inspect",
    callerSessionId: "coord-sess-1",
    callerSessionFile: coordFile
  });
  assert.equal(workerEnvs[0]?.EQUAXIS_TRACE_ID, traceId);
  assert.equal(workerEnvs[0]?.EQUAXIS_PARENT_SPAN_ID, parentSpanId);

  // coordinator 启动前 0.1 不误计入，启动后新增 0.25 应同步至 coordinator.costUsd 与 roster.json
  const { resolveSwarmDir } = await import("../src/swarm/board-store.mjs");
  const rosterFile = path.join(resolveSwarmDir(dir, "default"), "roster.json");
  fs.appendFileSync(
    coordFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.25 } } } })}\n`,
    "utf8"
  );
  const overview = swarmMgr.getOverview("default");
  const rosterBeforeExit = JSON.parse(fs.readFileSync(rosterFile, "utf8"));
  assert.equal(rosterBeforeExit.members.coordinator.costUsd, 0.25);
  assert.equal(rosterBeforeExit.members.coordinator.costBaselineUsd, 0.1);
  assert.equal(overview.totalCostUsd, 0.25);

  swarmMgr.handleSessionExit("coord-sess-1", { reason: "stopped" });
  const rosterAfterExit = JSON.parse(fs.readFileSync(rosterFile, "utf8"));
  assert.equal(rosterAfterExit.members.coordinator.state, "stopped");
});

test("M20: Hub pi-rpc-backend 默认不自动重发 TTFT stall，且 message_end 携带 modelLabel", async (t) => {
  let promptAttempt = 0;
  let activeChild = null;
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "mock-hub-m20-cli.mjs",
    spawnImpl: () => {
      activeChild = createFakeChild((cmd, ch) => {
        if (cmd.type === "get_state" || cmd.type === "abort") {
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
          return;
        }
        if (cmd.type === "prompt") {
          promptAttempt += 1;
          ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          ch.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant", provider: "router", model: "auto" } })}\n`);
          if (cmd.message === "route-me") {
            ch.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "routed" } })}\n`);
            ch.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai", model: "gpt-5.4", stopReason: "stop" } })}\n`);
            ch.stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
            ch.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
          }
          return;
        }
        ch.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} })}\n`);
      });
      return activeChild;
    }
  });
  t.after(() => backend.stop().catch(() => null));

  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({
    sessionId: "sess-hub-m20",
    cwd: process.cwd(),
    permissionMode: "default",
    ttftTimeoutMs: 55,
    streamIdleTimeoutMs: 180
  });

  await backend.prompt({ message: "route-me" });
  const routedEnd = events.find((e) => e.type === "message_end");
  assert.equal(routedEnd?.modelLabel, "openai/gpt-5.4");

  await backend.prompt({ message: "stall-default" });
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && !events.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(promptAttempt, 2, "默认配置下 Hub 对 stall-default 绝不自动重发");
  assert.ok(events.some((e) => e.type === "error" && /stream_stalled: 0-token TTFT timeout/.test(e.message) && /重试|编辑后重发/.test(e.message)));
});
