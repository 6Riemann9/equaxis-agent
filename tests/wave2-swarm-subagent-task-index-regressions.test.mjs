import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-w2-regressions-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { buildCodeIndex, deadCodeReport, loadCodeIndex, queryCallees, saveCodeIndex, updateFilesInIndex } from "../src/code-index.mjs";
import { buildDocIndex, docGraphSearch, loadDocIndex, saveDocIndex, splitDocPages } from "../src/doc-index.mjs";
import { createGoalStore } from "../src/goal-state.mjs";
import { classifyRetryFailure, POST_DISPATCH_CODES, SubagentRuntime } from "../src/subagent-runtime.mjs";
import { SubagentStateStore } from "../src/subagent-state-store.mjs";
import { resetSessionCostCache } from "../src/swarm/board-store.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";
import { resolveWindowsVerifyShell, runVerifyCommand } from "../src/swarm/worktree-ops.mjs";
import { beginTaskTest, finishTaskTest, readAcceptanceItems } from "../src/task-acceptance.mjs";
import { createTaskStore, reconcileAndValidateTaskGraph, saveTaskGraph } from "../src/task-store.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }));
  return dir;
}

function createFakeSwarmSessions({ ensureDelayMs = 0 } = {}) {
  const map = new Map();
  const promptCalls = [];
  const ensureCalls = [];
  let mgrRef = null;
  return {
    bindManager(mgr) {
      mgrRef = mgr;
    },
    promptCalls,
    ensureCalls,
    setRunning(sessionId, isRunning) {
      const s = map.get(sessionId);
      if (s) s.isRunning = isRunning;
      mgrRef?.handleSessionEvent({ sessionId, type: "status", isRunning });
    },
    exitSession(sessionId, info = {}) {
      map.delete(sessionId);
      mgrRef?.handleSessionExit(sessionId, info);
    },
    async ensureManagedSession(params) {
      ensureCalls.push(params);
      if (ensureDelayMs > 0) await new Promise((r) => setTimeout(r, ensureDelayMs));
      const entry = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        sessionFile: params.sessionFile ?? path.join(params.cwd, `${params.sessionId}.jsonl`),
        model: params.model ?? null,
        status: "idle",
        isRunning: false,
        env: params.env
      };
      map.set(params.sessionId, entry);
      return { ok: true, session: entry };
    },
    listManagedSessions({ sessionId } = {}) {
      if (sessionId) return map.has(sessionId) ? [map.get(sessionId)] : [];
      return [...map.values()];
    },
    async promptManagedSession(params) {
      promptCalls.push(params);
      const entry = map.get(params.sessionId);
      if (!entry) throw new Error(`Missing session ${params.sessionId}`);
      entry.isRunning = true;
      entry.status = "running";
      return { ok: true, disposition: "started" };
    },
    async abortManagedSession({ sessionId }) {
      const entry = map.get(sessionId);
      if (entry) {
        entry.isRunning = false;
        entry.status = "idle";
      }
      return { ok: true, aborted: true };
    },
    async setManagedSessionModel() {
      return { ok: true };
    },
    async stopManagedSession({ sessionId }) {
      map.delete(sessionId);
      return { ok: true, stopped: true };
    }
  };
}

// ---------------------------------------------------------------------------
// 1. P0-14 + P1-28: Swarm 预算刹车防绕过、Fork 基线计费、权限边界、同步占槽与 DAG 依赖
// ---------------------------------------------------------------------------

test("P0-14: deliverWakeupToWorker 拦截 workerCostBrakeTriggered，@mention 与 @all 无法绕过单人预算刹车", async (t) => {
  const root = makeTempDir(t, "equaxis-w2-swarm-brake-");
  const sessions = createFakeSwarmSessions();
  const mgr = createSwarmManager({ projectRoot: root, sessions, maxWorkers: 4, maxCostUsd: 20 });
  sessions.bindManager(mgr);
  t.after(() => mgr.dispose());

  await mgr.add({ swarmId: "b1", name: "w1", brief: "do work", workerMaxCostUsd: 0.5 });
  await mgr.add({ swarmId: "b1", name: "w2", brief: "other work", workerMaxCostUsd: 5.0 });
  sessions.setRunning("swarm-b1-w1", false);
  sessions.setRunning("swarm-b1-w2", false);

  const usage = mgr.recordUsage({ swarmId: "b1", agent: "w1", costUsd: 0.6 });
  assert.equal(usage.workerTriggered, true);
  assert.equal(usage.triggered, false);
  await new Promise((r) => setTimeout(r, 30));

  const promptsBefore = sessions.promptCalls.length;
  const directMention = await mgr.postMessage({ swarmId: "b1", agent: "coordinator", text: "@w1 wake up and continue" });
  assert.deepEqual(directMention.wokeAgents, []);
  assert.deepEqual(directMention.queuedAgents, []);
  assert.equal(sessions.promptCalls.length, promptsBefore, "@w1 熔断后不得再次触发 prompt");
  assert.equal(mgr.getOverview("b1").workers.find((w) => w.name === "w1").state, "stopped");

  const broadcast = await mgr.postMessage({ swarmId: "b1", agent: "coordinator", text: "@all status check" });
  assert.deepEqual(broadcast.wokeAgents, ["w2"], "@all 仅唤醒未熔断成员，不得绕过 w1 单人预算刹车");
  assert.equal(mgr.getOverview("b1").workers.find((w) => w.name === "w1").state, "stopped");
});

test("P0-14: Fork Worker 建档记录 baselineCostUsd，N 个 fork worker 不放大父历史费用", async (t) => {
  resetSessionCostCache();
  const root = makeTempDir(t, "equaxis-w2-swarm-fork-cost-");
  const parentSessionFile = path.join(root, "parent.jsonl");
  fs.writeFileSync(
    parentSessionFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 1.5 } } } })}\n`,
    "utf8"
  );

  const sessions = createFakeSwarmSessions();
  const mgr = createSwarmManager({
    projectRoot: root,
    sessions,
    maxWorkers: 6,
    maxCostUsd: 3.0,
    forkSessionImpl: async (sourcePath, _cwd, sessionDir, targetSessionId) => {
      fs.mkdirSync(sessionDir, { recursive: true });
      const target = path.join(sessionDir, `${targetSessionId}.jsonl`);
      fs.copyFileSync(sourcePath, target);
      return { sessionFile: target, sessionId: targetSessionId };
    }
  });
  sessions.bindManager(mgr);
  t.after(() => mgr.dispose());

  // 连续 Fork 3 个 worker：若无 baselineCostUsd，3 * 1.5 = 4.5 会瞬间击穿 maxCostUsd=3.0
  const added = await mgr.add({
    swarmId: "fc",
    name: "forker",
    brief: "audit slice",
    n: 3,
    fork: "coordinator",
    callerSessionFile: parentSessionFile,
    workerMaxCostUsd: 0.5
  });
  assert.equal(added.added.length, 3);
  let overview = mgr.getOverview("fc");
  assert.equal(overview.costBrakeTriggered, false, "父会话历史费用不得触发全局预算刹车");
  assert.equal(overview.totalCostUsd, 0);
  for (const w of overview.workers) {
    assert.equal(w.baselineCostUsd, 1.5);
    assert.equal(w.costUsd, 0);
    assert.equal(w.workerCostBrakeTriggered, undefined);
  }

  // 仅当 fork 后的会话产生增量费用 0.08 时，才记入 0.08
  const w1Session = sessions.listManagedSessions({ sessionId: "swarm-fc-forker-1" })[0];
  fs.appendFileSync(
    w1Session.sessionFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.08 } } } })}\n`,
    "utf8"
  );
  sessions.setRunning("swarm-fc-forker-1", false);
  overview = mgr.getOverview("fc");
  assert.equal(overview.totalCostUsd, 0.08);
  assert.equal(overview.workers.find((w) => w.name === "forker-1").costUsd, 0.08);
  assert.equal(overview.costBrakeTriggered, false);
});

test("P0-14: 权限边界（非 coordinator 禁止改 coordinatorContext/maxCostUsd）与并发 add 同步预占槽位", async (t) => {
  const root = makeTempDir(t, "equaxis-w2-swarm-auth-slot-");
  const sessions = createFakeSwarmSessions({ ensureDelayMs: 40 });
  const mgr = createSwarmManager({ projectRoot: root, sessions, maxWorkers: 2, maxDepth: 2, maxCostUsd: 2.0 });
  sessions.bindManager(mgr);
  t.after(() => mgr.dispose());

  await mgr.add({
    swarmId: "auth",
    callerAgent: "coordinator",
    callerSessionId: "coord-sess-1",
    callerSessionFile: path.join(root, "coord.jsonl"),
    name: "w1",
    brief: "lead worker"
  });

  // worker 试图借 add 篡改全局 maxCostUsd -> 必须拒绝
  await assert.rejects(
    () =>
      mgr.add({
        swarmId: "auth",
        callerAgent: "w1",
        callerSessionId: "evil-worker-sess",
        name: "h1",
        brief: "helper",
        maxCostUsd: 999
      }),
    /only coordinator may modify swarm maxCostUsd/i
  );

  // worker 试图切换 coordinator 模型 -> 必须拒绝
  await assert.rejects(
    () => mgr.switchModel({ swarmId: "auth", callerAgent: "w1", name: "coordinator", model: "openai/gpt-5" }),
    /only coordinator may switch coordinator model/i
  );

  // worker 合法派生 helper 时，绝对不能覆写 coordinator 的 sessionId
  await mgr.add({
    swarmId: "auth",
    callerAgent: "w1",
    callerSessionId: "worker-sess-should-not-overwrite",
    name: "h1",
    brief: "legit helper"
  });
  const overview = mgr.getOverview("auth");
  assert.equal(overview.sessionId, "coord-sess-1", "worker 调用 add 不得污染 coordinatorSessionId");
  assert.equal(overview.maxCostUsd, 2.0);

  // 并发 swarm add 同步占槽：maxWorkers=2 的新 swarm 同时发起 3 个单人 add，仅允许成功 2 个
  const raceSettled = await Promise.allSettled([
    mgr.add({ swarmId: "race", name: "r1", brief: "task 1" }),
    mgr.add({ swarmId: "race", name: "r2", brief: "task 2" }),
    mgr.add({ swarmId: "race", name: "r3", brief: "task 3" })
  ]);
  const fulfilled = raceSettled.filter((r) => r.status === "fulfilled");
  const rejected = raceSettled.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 2, "并发 add 必须受 maxWorkers=2 严格约束");
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /worker limit exceeded/i);
  assert.equal(mgr.getOverview("race").workers.length, 2);
});

test("P1-28: isDependencySatisfied 不把 waiting/崩溃/被杀误判为完成，仅在明确完成态放行下游 dependsOn", async (t) => {
  const root = makeTempDir(t, "equaxis-w2-swarm-dag-");
  const sessions = createFakeSwarmSessions();
  const mgr = createSwarmManager({ projectRoot: root, sessions, maxWorkers: 8 });
  sessions.bindManager(mgr);
  t.after(() => mgr.dispose());

  // 1) waiting（等待消息，未发 [done]）不得触发下游
  await mgr.add({ swarmId: "dag1", name: "up-wait", brief: "ask question first" });
  await mgr.add({ swarmId: "dag1", name: "down-wait", brief: "consume up-wait", dependsOn: ["up-wait"] });
  await mgr.postMessage({ swarmId: "dag1", agent: "up-wait", text: "@coordinator need clarification" });
  await mgr.swarmWait({ swarmId: "dag1", agent: "up-wait", since: 2, block: false });
  sessions.setRunning("swarm-dag1-up-wait", false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr.getOverview("dag1").workers.find((w) => w.name === "down-wait").pendingStart, true);

  // 2) 进程崩溃退出（exit code 1 -> stopped）不得触发下游
  await mgr.add({ swarmId: "dag2", name: "up-crash", brief: "might crash" });
  await mgr.add({ swarmId: "dag2", name: "down-crash", brief: "after crash", dependsOn: ["up-crash"] });
  sessions.exitSession("swarm-dag2-up-crash", { code: 1 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr.getOverview("dag2").workers.find((w) => w.name === "up-crash").state, "stopped");
  assert.equal(mgr.getOverview("dag2").workers.find((w) => w.name === "down-crash").pendingStart, true);

  // 3) 被杀（killed）不得触发下游
  await mgr.add({ swarmId: "dag3", name: "up-kill", brief: "aborted worker" });
  await mgr.add({ swarmId: "dag3", name: "down-kill", brief: "after kill", dependsOn: ["up-kill"] });
  await mgr.killWorker({ swarmId: "dag3", name: "up-kill", force: true });
  await new Promise((r) => setTimeout(r, 40));
  const downKill = mgr.getOverview("dag3").workers.find((w) => w.name === "down-kill");
  assert.equal(downKill.pendingStart, undefined);
  assert.equal(downKill.state, "stopped");
  assert.equal(downKill.stoppedReason, "dependency_killed");

  // 4) 仅当上游明确发 [done] 并完成回合才放行下游
  await mgr.postMessage({ swarmId: "dag1", agent: "up-wait", text: "@coordinator [done] finalized spec" });
  await new Promise((r) => setTimeout(r, 40));
  const activated = mgr.getOverview("dag1").workers.find((w) => w.name === "down-wait");
  assert.equal(activated.pendingStart, undefined);
  assert.equal(activated.state, "working");
});

test("P1-28: worktree-ops Windows PowerShell 自动回退与超时进程树强杀", async (t) => {
  const dir = makeTempDir(t, "equaxis-w2-verify-");

  // 1) PATH 无 pwsh.exe 时回退到 powershell.exe
  const fallbackShell = resolveWindowsVerifyShell({
    env: { PATH: "C:\\Tools", SystemRoot: "C:\\Windows" },
    existsSyncImpl: (p) => p.toLowerCase().endsWith("powershell.exe")
  });
  assert.equal(fallbackShell.isPwsh, false);
  assert.match(fallbackShell.file, /powershell\.exe$/i);

  // 2) pwsh 触发 ENOENT 时自动回退 powershell.exe
  const invokedFiles = [];
  const resFallback = await runVerifyCommand("Write-Output 'ok'", dir, 5000, {
    platform: "win32",
    env: { PATH: "C:\\PwshBin" },
    existsSyncImpl: (p) => p.toLowerCase().endsWith("pwsh.exe"),
    spawnImpl: (file) => {
      invokedFiles.push(file);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 424242;
      setImmediate(() => {
        if (invokedFiles.length === 1) {
          const err = new Error("spawn pwsh ENOENT");
          err.code = "ENOENT";
          child.emit("error", err);
        } else {
          child.stdout.emit("data", Buffer.from("ok\n"));
          child.emit("close", 0, null);
        }
      });
      return child;
    }
  });
  assert.equal(resFallback.ok, true);
  assert.equal(invokedFiles.length, 2);
  assert.match(invokedFiles[0], /pwsh\.exe$/i);
  assert.equal(invokedFiles[1], "powershell.exe");

  // 3) 超时调用 killProcessTree 强杀整棵进程树
  const killedPids = [];
  const resTimeout = await runVerifyCommand("Start-Sleep 30", dir, 40, {
    platform: "win32",
    env: { PATH: "" },
    existsSyncImpl: () => false,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 515151;
      child.kill = () => {};
      return child;
    },
    killProcessTreeImpl: async (pid) => {
      killedPids.push(pid);
      return { pid, killed: true };
    }
  });
  assert.equal(resTimeout.ok, false);
  assert.equal(resTimeout.timedOut, true);
  assert.deepEqual(killedPids, [515151]);

  // 4) 真实 Windows 环境执行字符串命令不再报 pwsh ENOENT
  if (process.platform === "win32") {
    const realWin = await runVerifyCommand("Write-Output 'win-ps-ok'", dir, 15_000);
    assert.equal(realWin.ok, true, realWin.output);
    assert.match(realWin.output, /win-ps-ok/);
  }
});

// ---------------------------------------------------------------------------
// 2. P1-26 + P1-27: Subagent 会话隔离、无损 flush、切区恢复、防重放、通知与评审防未捕获拒绝
// ---------------------------------------------------------------------------

test("P1-26: subagent-engine 跨会话结果投递严格按会话隔离且 pi.sendMessage 失败保留未投递项", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-w2-sub-engine-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  const { trustWorkspace } = await import("../src/workspace-trust.mjs");
  trustWorkspace(ws, { homeDir: process.env.EQUAXIS_HOME, source: "test" });

  t.after(async () => {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
  });

  const delayedScript = path.join(ws, "delayed-echo.mjs");
  fs.writeFileSync(
    delayedScript,
    "setTimeout(() => console.log(JSON.stringify({ done: process.argv.at(-1) })), 180);\n",
    "utf8"
  );
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      subagents: {
        piEntry: delayedScript,
        isolation: { enabled: false },
        budgets: { maxRetries: 0 }
      }
    }),
    "utf8"
  );

  const { default: subagentEngine } = await import("../.pi/extensions/subagent-engine.ts");
  const tools = new Map();
  const handlers = new Map();
  const sentMessages = [];
  let failNextSend = false;

  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    events: { emit() {} },
    sendMessage(msg, opts) {
      if (failNextSend) {
        failNextSend = false;
        throw new Error("transient send failure");
      }
      sentMessages.push({ msg, opts });
    }
  };

  process.chdir(ws);
  subagentEngine(mockPi);

  const ctxA = { cwd: ws, isIdle: () => true, sessionManager: { getSessionId: () => "session-A" } };
  const ctxB = { cwd: ws, isIdle: () => true, sessionManager: { getSessionId: () => "session-B" } };

  for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctxA);
  const spawnedA = await tools.get("subagent_spawn").execute("tc-a", { label: "task-A", prompt: "from-A" }, undefined, undefined, ctxA);

  // 在 task-A 尚未完成前切换到 session-B
  for (const h of handlers.get("session_start") ?? []) await h({ reason: "new" }, ctxB);
  // 等待 task-A 实际完成
  const waitedA = await tools.get("subagent_check").execute("tc-chk-init", { id: spawnedA.details.id });
  assert.ok(waitedA.details.found);
  for (let i = 0; i < 40; i += 1) {
    const chk = await tools.get("subagent_check").execute("tc-poll", { id: spawnedA.details.id });
    if (chk.details.status?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  for (const h of handlers.get("agent_settled") ?? []) await h({}, ctxB);
  assert.equal(sentMessages.length, 0, "session-A 的子代理结果绝不能注入并触发 session-B");

  // 切回 session-A，首次 sendMessage 抛错后结果必须保留，二次 agent_settled 成功投递
  for (const h of handlers.get("session_start") ?? []) await h({ reason: "resume" }, ctxA);
  failNextSend = true;
  for (const h of handlers.get("agent_settled") ?? []) await h({}, ctxA);
  assert.equal(sentMessages.length, 0, "首次投递失败不应产生已投递记录");

  for (const h of handlers.get("agent_settled") ?? []) await h({}, ctxA);
  assert.equal(sentMessages.length, 1, "失败的缓冲结果必须在下次 flush 时无损投递");
  assert.equal(sentMessages[0].msg.details.id, spawnedA.details.id);

  for (const h of handlers.get("session_shutdown") ?? []) await h({});
});

test("P1-27: reconfigure 切工作区清理旧任务并恢复新快照、SUBAGENT_MODEL_ERROR 不重放、cancel/级联触发 onTaskComplete 与 #runReview 超时不产生未捕获拒绝", async (t) => {
  const ws1 = makeTempDir(t, "equaxis-w2-sub-rt1-");
  const ws2 = makeTempDir(t, "equaxis-w2-sub-rt2-");
  const store1 = new SubagentStateStore({ projectRoot: ws1, rootDir: ".equaxis/runtime/subagents" });
  const store2 = new SubagentStateStore({ projectRoot: ws2, rootDir: ".equaxis/runtime/subagents" });

  // 在 ws2 预置历史已完成快照
  const seedRt = new SubagentRuntime({ stateStore: store2, executor: async () => ({ ok: true, output: "from-ws2" }) });
  seedRt.spawn({ id: "ws2-saved", prompt: "seed" });
  await seedRt.wait("ws2-saved");

  // ws1 启动并运行一个任务，再 reconfigure 切换到 ws2
  const rt = new SubagentRuntime({ stateStore: store1, executor: async () => ({ ok: true, output: "from-ws1" }) });
  rt.spawn({ id: "ws1-task", prompt: "old" });
  await rt.wait("ws1-task");
  assert.ok(rt.status("ws1-task"));

  rt.reconfigure({ stateStore: store2 });
  assert.equal(rt.status("ws1-task"), null, "切换工作区后必须清理旧工作区的 this.tasks");
  assert.equal(rt.status("ws2-saved")?.status, "completed", "切换工作区后必须正常恢复新工作区快照");
  assert.equal(rt.status("ws2-saved")?.result, "from-ws2");

  // SUBAGENT_MODEL_ERROR 属于 POST_DISPATCH_CODES，不重放有副作用任务
  assert.equal(POST_DISPATCH_CODES.has("SUBAGENT_MODEL_ERROR"), true);
  assert.equal(classifyRetryFailure({ code: "SUBAGENT_MODEL_ERROR" }).retry, false);
  let modelErrAttempts = 0;
  const noReplayRt = new SubagentRuntime({
    defaultMaxRetries: 2,
    executor: async () => {
      modelErrAttempts += 1;
      const err = new Error("model 429 after side effects");
      err.code = "SUBAGENT_MODEL_ERROR";
      throw err;
    }
  });
  noReplayRt.spawn({ id: "no-replay", prompt: "mutate" });
  const noReplayRes = await noReplayRt.wait("no-replay");
  assert.equal(noReplayRes.status, "failed");
  assert.equal(modelErrAttempts, 1, "SUBAGENT_MODEL_ERROR 不得触发重试");

  // cancel(queued/blocked) 与 #releaseBlocked() 多跳级联失败均触发 onTaskComplete
  const completedIds = [];
  const cbRt = new SubagentRuntime({
    maxConcurrent: 1,
    onTaskComplete: (task) => completedIds.push(`${task.id}:${task.status}`),
    executor: async (task, { signal }) => {
      if (task.id === "root-fail") {
        await new Promise((r) => setTimeout(r, 25));
        throw Object.assign(new Error("boom"), { code: "SUBAGENT_EXIT" });
      }
      await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
  });
  cbRt.spawn({ id: "root-fail", prompt: "fail", maxRetries: 0 });
  cbRt.spawn({ id: "q-cancel", prompt: "queued" });
  cbRt.spawn({ id: "dep-1", prompt: "hop1", dependencies: ["root-fail"] });
  cbRt.spawn({ id: "dep-2", prompt: "hop2", dependencies: ["dep-1"] });
  cbRt.spawn({ id: "blk-cancel", prompt: "blocked", dependencies: ["root-fail"] });

  cbRt.cancel("q-cancel", "no longer needed");
  cbRt.cancel("blk-cancel", "drop blocked");
  await cbRt.waitAll(["root-fail", "q-cancel", "blk-cancel", "dep-1", "dep-2"]);
  assert.ok(completedIds.includes("q-cancel:cancelled"));
  assert.ok(completedIds.includes("blk-cancel:cancelled"));
  assert.ok(completedIds.includes("dep-1:failed"));
  assert.ok(completedIds.includes("dep-2:failed"));

  // #runReview 超时后评审子任务异步 reject 不得产生 UnhandledPromiseRejection 且必须收到 abort 信号
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let reviewAborted = false;
  const reviewRt = new SubagentRuntime({
    defaultReviewTimeoutMs: 50,
    executor: async (task, { signal }) => {
      if (!task.isReview) return { ok: true };
      await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reviewAborted = true;
          // 刻意延迟异步 reject，模拟 race 失利后子进程延迟报错
          setTimeout(() => reject(new Error("late reviewer rejection after timeout")), 20);
        }, { once: true });
      });
    }
  });
  reviewRt.spawn({ id: "rev-to", prompt: "work", reviewPrompt: "check" });
  const revDone = await reviewRt.wait("rev-to");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(revDone.status, "completed");
  assert.equal(revDone.review?.status, "error");
  assert.match(revDone.review?.issues?.[0] ?? "", /review timed out/i);
  assert.equal(reviewAborted, true);
  assert.equal(unhandled.length, 0, "review 超时不得产生任何 UnhandledPromiseRejection");
});

// ---------------------------------------------------------------------------
// 3. P1-24 + P1-25: task-store 锁合并与缓存刷新 & task-acceptance cd/反序列化保留门禁
// ---------------------------------------------------------------------------

test("P1-24 & P1-25: task-store 共用 goal 锁、finishTest 锁内结算、getGraph 感知降版本；task-acceptance 解析 cd && 并保留门禁", (t) => {
  const root = makeTempDir(t, "equaxis-w2-task-");
  fs.mkdirSync(path.join(root, "packages", "api"), { recursive: true });
  fs.writeFileSync(path.join(root, "packages", "api", "index.mjs"), "export const v = 1;\n", "utf8");

  // 1) syncActiveGoalSummary 与 createGoalStore 共用 `${goalFile}.lock`
  const goalStore = createGoalStore({ projectRoot: root });
  goalStore.activateGoal({ objective: "Ship Wave 2", tokenBudget: 5000 });
  const goalLockPath = `${goalStore.file}.lock`;
  const storeA = createTaskStore({ projectRoot: root, sessionId: "s-lock" });
  const storeB = createTaskStore({ projectRoot: root, sessionId: "s-lock" });

  // 验证 task-store 写入会走同一把 goal 锁并成功同步摘要
  const writeRes = storeA.writeTodos({
    items: [
      {
        id: "t1",
        title: "Verify API",
        criteria: "API tests pass",
        cwd: "packages/api",
        verify: "node --test api.test.mjs",
        files: ["packages/api/index.mjs"]
      }
    ]
  });
  assert.equal(writeRes.goalSync.synced, true);
  assert.equal(goalStore.activeGoal()?.taskSummary?.sessionId, "s-lock");
  assert.equal(fs.existsSync(goalLockPath), false, "锁释放后不得残留 lock 文件");

  // 2) task-acceptance: beginTaskTest / finishTaskTest 支持 `cd packages/api && ...` 匹配 declaredCwd
  const badCd = beginTaskTest(storeA.getGraph(), root, {
    toolCallId: "tc-bad-cd",
    toolName: "bash",
    input: { command: "cd packages/other && node --test api.test.mjs" }
  });
  assert.equal(badCd, undefined, "不匹配的 cd 目录不得命中任务验收");

  const escapeCd = beginTaskTest(storeA.getGraph(), root, {
    toolCallId: "tc-esc-cd",
    toolName: "bash",
    input: { command: "cd ../outside && node --test api.test.mjs" }
  });
  assert.equal(escapeCd, undefined, "越界 cd 不得命中任务验收");

  const cdEvent = {
    toolCallId: "tc-good-cd",
    toolName: "bash",
    input: { command: "cd packages/api && node --test api.test.mjs" }
  };
  const ticket = storeA.beginTest(cdEvent);
  assert.ok(ticket, "cd <declaredCwd> && <verify> 必须正确命中 beginTaskTest");

  // 3) 模拟并发修改（storeB 在 ticket 创建后把 revision 推进 +1），storeA.finishTest 在锁内读盘结算不得因乐观锁冲突崩溃
  storeB.updateTask({ id: "t1", status: "in_progress" });
  const finishRes = storeA.finishTest(
    {
      ...cdEvent,
      isError: false,
      content: [{ type: "text", text: "ℹ tests 1\nℹ pass 1\nℹ fail 0\n" }],
      details: { equaxisExecution: { exitCode: 0 } }
    },
    ticket
  );
  assert.ok(finishRes, "并发推进 revision 后 finishTest 必须在锁内成功结算而非抛乐观锁冲突");
  assert.equal(finishRes.graph.items[0].acceptance.result.status, "passed");

  // 4) getGraph 在磁盘 revision 变小/重置时必须刷新缓存，不再粘滞旧高版本号
  const currentRev = storeA.getGraph().revision;
  assert.ok(currentRev >= 2);
  saveTaskGraph(storeA.file, {
    schemaVersion: 1,
    sessionId: "s-lock",
    items: [{ id: "reset-1", title: "Fresh after reset", status: "pending", blockedBy: [], updatedAt: new Date().toISOString() }],
    revision: 1,
    updatedAt: new Date().toISOString()
  });
  const afterReset = storeA.getGraph();
  assert.equal(afterReset.revision, 1);
  assert.deepEqual(afterReset.items.map((i) => i.id), ["reset-1"]);

  // 5) readAcceptanceItems 反序列化异常时保留 verify/files/criteria 门禁，不得清空门禁放行完成
  const restored = readAcceptanceItems([
    {
      id: "t-corrupt",
      title: "Protected gate",
      status: "in_progress",
      acceptance: {
        criteria: "must pass real tests",
        verify: "node --test api.test.mjs",
        cwd: "packages/api",
        files: ["packages/api/index.mjs"],
        blocker: "wait for schema",
        result: { status: "passed", toolCallId: "", stamps: ["not-a-sha256"] }
      }
    }
  ]);
  const acc = restored[0].acceptance;
  assert.equal(acc.result.status, "inconclusive");
  assert.equal(acc.verify, "node --test api.test.mjs");
  assert.deepEqual(acc.files, ["packages/api/index.mjs"]);
  assert.equal(acc.criteria, "must pass real tests");
  assert.equal(acc.cwd, "packages/api");
  assert.equal(acc.blocker, "wait for schema");
  assert.throws(
    () =>
      reconcileAndValidateTaskGraph({
        sessionId: "s-corrupt",
        items: [{ ...restored[0], status: "completed", blockedBy: [] }]
      }),
    /cannot be completed|needs a passing verification/i
  );
});

// ---------------------------------------------------------------------------
// 4. P2-8 + P2-9: doc-index & code-index 修复验证
// ---------------------------------------------------------------------------

test("P2-8: doc-index 连续标题不漏切、docGraphSearch 规范化 seed 且无幽灵节点、安全原子写盘", (t) => {
  const root = makeTempDir(t, "equaxis-w2-doc-idx-");

  // 连续标题（短标题紧跟长标题）此前因 HEADING_RE /g 残留 lastIndex 会漏切
  const pages = splitDocPages("# Long Heading Title\n## Short\n### Tiny\nBody text", "fallback");
  assert.deepEqual(pages.map((p) => p.title), ["Long Heading Title", "Short", "Tiny"]);
  assert.equal(pages[2].body, "Body text");

  const idx = buildDocIndex([
    { text: "# Getting Started\n\nRead [[Deep Dive]].", path: "docs/start.md" },
    { text: "# Deep Dive\n\nDetails here.", path: "docs/deep.md" }
  ]);

  // 人类可读标题作为 seed 经 slugify 命中，且不存在的 seed 绝不写入幽灵节点
  const hit = docGraphSearch(idx, ["Getting Started"], { maxHops: 1 });
  assert.deepEqual(hit.nodes.map((n) => n.name).sort(), ["deep-dive", "getting-started"]);

  const miss = docGraphSearch(idx, ["Non Existent Page", "   "], { maxHops: 2 });
  assert.equal(miss.visited, 0);
  assert.deepEqual(miss.nodes, []);
  assert.deepEqual(miss.edges, []);

  // 原子写盘 + 读回 + 无残留 .tmp
  const indexFile = path.join(root, "wiki", "index.json");
  saveDocIndex(idx, indexFile);
  assert.equal(loadDocIndex(indexFile)?.pages?.length, 2);
  const leftovers = fs.readdirSync(path.dirname(indexFile)).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("P2-9: code-index 增量更新保留未改动文件 importedBindings、deadCodeReport 规整 Windows 反斜杠且原子写盘无残渣", (t) => {
  const root = makeTempDir(t, "equaxis-w2-code-idx-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    "export function compute(x: number): number { return x + 1; }\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "src", "entry.ts"),
    'import { compute as runCalc } from "./math";\nexport function run(): number { return runCalc(41); }\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "src", "other.ts"),
    "export function helper(): number { return 7; }\n",
    "utf8"
  );

  const initial = buildCodeIndex({ cwd: root });
  assert.deepEqual(queryCallees(initial, "src/entry.ts::run")[0].resolved, ["src/math.ts::compute"]);

  // 经落盘再加载后做增量更新（仅改 other.ts，entry.ts 未改动）
  const indexFile = path.join(root, ".equaxis", "runtime", "code-graph", "index.json");
  saveCodeIndex(initial, indexFile);
  const reloaded = loadCodeIndex(indexFile);
  const leftovers = fs.readdirSync(path.dirname(indexFile)).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);

  fs.writeFileSync(path.join(root, "src", "other.ts"), "export function helper(): number { return 99; }\n", "utf8");
  const updated = updateFilesInIndex(reloaded, root, ["src/other.ts"]);
  const calleesAfterUpdate = queryCallees(updated, "src/entry.ts::run");
  assert.equal(calleesAfterUpdate.length, 1);
  assert.deepEqual(
    calleesAfterUpdate[0].resolved,
    ["src/math.ts::compute"],
    "未改动文件 entry.ts 的别名 importedBindings (compute as runCalc) 必须在增量更新后继续正确解析"
  );

  // deadCodeReport 传入 Windows 反斜杠 entryRoots 必须正确匹配
  const report = deadCodeReport(updated, { entryRoots: ["src\\entry.ts"] });
  assert.deepEqual(report.roots, ["src/entry.ts"]);
  assert.deepEqual(report.reachableFiles, ["src/entry.ts", "src/math.ts"]);
  assert.deepEqual(report.unreachableFiles.map((f) => f.path), ["src/other.ts"]);
});
