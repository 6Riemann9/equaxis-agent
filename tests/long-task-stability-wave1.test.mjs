import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { executeInSandbox } from "#sandbox/executor";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { getSharedStaleEditGuard, resetSharedStaleEditGuards } from "../src/extension-runtime-services.mjs";
import {
  annotateToolTiming,
  checkCostBrakeBeforeCall,
  effectiveCostLimit,
  effectiveSessionCost,
  handleBudgetCommand
} from "../src/harness/budget-guard.mjs";
import {
  checkRepeatedCallLimit,
  createLoopGuardState,
  extractMutationTargetPaths,
  observeToolResultForLoopGuard,
  resetLoopGuardRun,
  syncStaleEditAfterToolResult,
  updateTurnProgress,
  validateStaleEditAfterPolicy
} from "../src/harness/loop-guard.mjs";
import { initialHarnessState, persistedHarnessState, restoreHarnessState } from "../src/harness/session-state.mjs";
import { createManagedEventBuffer } from "../src/hub-daemon/event-buffer.mjs";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";
import { EQUAXIS_MODE_RESULT_STATUS_KEY, registerPermissionModeCommand } from "../src/harness/permission-cli.mjs";
import { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_TTFT_TIMEOUT_MS } from "../src/hub-daemon/rpc-helpers.mjs";
import { readConfigMaxCostUsd } from "../src/swarm/board-store.mjs";

test("Wave 1: Watchdog default TTFT & idle timeouts accommodate long reasoning and builds", () => {
  assert.ok(DEFAULT_TTFT_TIMEOUT_MS >= 90_000, `expected TTFT >= 90s, got ${DEFAULT_TTFT_TIMEOUT_MS}`);
  assert.ok(DEFAULT_IDLE_TIMEOUT_MS >= 180_000, `expected idle >= 180s, got ${DEFAULT_IDLE_TIMEOUT_MS}`);
});

test("Wave 1: EventBuffer criticalRing preserves control-plane events under delta flood and prefers evicting exited sessions", () => {
  const buf = createManagedEventBuffer(12, () => "", { maxTotalEntries: 24 });

  // 写入一个高价值控制面事件，然后用高频 delta 冲刷环形缓冲
  const startEv = buf.push({ sessionId: "s-active", type: "message_start", messageId: "m1" });
  const approvalEv = buf.push({ sessionId: "s-active", type: "approval_requested", approval: { id: "a1" } });
  for (let i = 0; i < 40; i += 1) {
    buf.push({ sessionId: "s-active", type: "message_update", delta: `chunk-${i}` });
  }
  const endEv = buf.push({ sessionId: "s-active", type: "message_end", messageId: "m1" });

  // 从游标 0 查询：即使 delta 已发生淘汰，关键控制面事件仍可从 criticalRing 中完整找回
  const page = buf.query({ sessionId: "s-active", since: 0, limit: 100 });
  const types = page.events.map((e) => e.type);
  assert.ok(page.events.some((e) => e.cursor === startEv.cursor && e.type === "message_start"));
  assert.ok(page.events.some((e) => e.cursor === approvalEv.cursor && e.type === "approval_requested"));
  assert.ok(page.events.some((e) => e.cursor === endEv.cursor && e.type === "message_end"));
  assert.ok(types.includes("message_update"));
  // 确保合并结果按 cursor 严格升序且无重复
  for (let i = 1; i < page.events.length; i += 1) {
    assert.ok(page.events[i].cursor > page.events[i - 1].cursor);
  }

  // 全局溢出优先裁剪已退出会话，不抢占活跃会话分区
  for (let i = 0; i < 10; i += 1) {
    buf.push({ sessionId: "s-dead", type: "message_update", delta: `dead-${i}` });
  }
  buf.push({ sessionId: "s-dead", type: "session_exit", code: 0 });
  const aliveBaseline = buf.query({ sessionId: "s-active", since: 0, limit: 100 }).events.length;
  for (let i = 0; i < 8; i += 1) {
    buf.push({ sessionId: "s-new", type: "message_update", delta: `new-${i}` });
  }
  const deadAfter = buf.query({ sessionId: "s-dead", since: 0, limit: 100 }).events.filter((e) => e.type === "message_update").length;
  const aliveAfter = buf.query({ sessionId: "s-active", since: 0, limit: 100 }).events.length;
  assert.ok(deadAfter < 10, "exited session delta ring should be evicted first on global overflow");
  assert.equal(aliveAfter, aliveBaseline, "active session events should remain untouched");
});

test("Wave 1: Sandbox outputIdleTimeoutMs renews on streaming output and aborts genuinely hung commands", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wave1-sbx-"));
  try {
    // 1) 持续有输出且总耗时 > outputIdleTimeoutMs 但 < timeoutMs，不应被静默超时误杀
    const activeSpec = createSandboxSpec({
      cwd: tmpDir,
      projectRoot: tmpDir,
      tier: "host",
      timeoutMs: 8_000,
      outputIdleTimeoutMs: 600
    });
    const activeRes = await executeInSandbox(activeSpec, {
      command: process.execPath,
      args: [
        "-e",
        "let n=0; const t=setInterval(()=>{ console.log('tick-'+(++n)); if(n>=4){ clearInterval(t); process.exit(0); } }, 250);"
      ],
      probe: { os: process.platform, nativeSandbox: null }
    });
    assert.equal(activeRes.ok, true);
    assert.equal(activeRes.timedOut, false);
    assert.equal(activeRes.idleTimedOut, false);
    assert.match(activeRes.stdout, /tick-4/);

    // 2) 真正卡死无输出，应在 outputIdleTimeoutMs 附近被精准熔断而非干等 timeoutMs
    const hungSpec = createSandboxSpec({
      cwd: tmpDir,
      projectRoot: tmpDir,
      tier: "host",
      timeoutMs: 10_000,
      outputIdleTimeoutMs: 350
    });
    const started = Date.now();
    const hungRes = await executeInSandbox(hungSpec, {
      command: process.execPath,
      args: ["-e", "setTimeout(()=>{}, 9000);"],
      probe: { os: process.platform, nativeSandbox: null }
    });
    const elapsed = Date.now() - started;
    assert.equal(hungRes.ok, false);
    assert.equal(hungRes.timedOut, true);
    assert.equal(hungRes.idleTimedOut, true);
    assert.ok(elapsed < 5_000, `hung command should terminate well before hard timeout (elapsed=${elapsed}ms)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 1: Shared StaleEditGuard eliminates split-brain and self-lock across consecutive edits", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wave1-stale-"));
  try {
    resetSharedStaleEditGuards();
    const targetFile = path.join(tmpDir, "demo.ts");
    fs.writeFileSync(targetFile, "export const v = 1;\n", "utf8");

    const guardA = getSharedStaleEditGuard(tmpDir);
    const guardB = getSharedStaleEditGuard(path.resolve(tmpDir));
    assert.equal(guardA, guardB, "same workspace must share one StaleEditGuard instance");

    const loopState = createLoopGuardState({ staleEdit: guardA });

    // 先通过 read 建基线
    syncStaleEditAfterToolResult(loopState, { toolName: "read", input: { path: "demo.ts" }, isError: false }, tmpDir);

    // 第一次 edit 落盘后刷新快照
    fs.writeFileSync(targetFile, "export const v = 2;\n", "utf8");
    const synced1 = syncStaleEditAfterToolResult(
      loopState,
      { toolName: "edit", input: { path: "demo.ts" }, isError: false },
      tmpDir
    );
    assert.equal(synced1, 1);

    // 紧接着第二次 edit（不重新 read）必须通过校验，不能自锁报 STALE_EDIT
    const check2 = validateStaleEditAfterPolicy(loopState, {
      toolName: "edit",
      input: { path: "demo.ts" },
      cwd: tmpDir,
      config: {},
      classification: { risk: "low", approval: false },
      desktopMode: null,
      maxRepairAttemptsPerError: 3
    });
    assert.equal(check2.ok, true);

    // 模拟外部进程篡改文件，未重新读取前必须被拦截
    fs.writeFileSync(targetFile, "export const v = 999;\n", "utf8");
    const checkExternal = validateStaleEditAfterPolicy(loopState, {
      toolName: "multi_edit",
      input: { files: [{ path: "demo.ts", edits: [{ oldText: "2", newText: "3" }] }] },
      cwd: tmpDir,
      config: {},
      classification: { risk: "low", approval: false },
      desktopMode: null,
      maxRepairAttemptsPerError: 3
    });
    assert.equal(checkExternal.ok, false);
    assert.equal(checkExternal.validation?.code, "STALE_EDIT");

    // 验证多路径提取覆盖 multi_edit / ast_rename / checkpoint_undo
    assert.deepEqual(
      extractMutationTargetPaths("ast_rename", { expectedHashes: { "a.ts": "h1", "b.ts": "h2" } }),
      ["a.ts", "b.ts"]
    );
    assert.deepEqual(extractMutationTargetPaths("checkpoint_undo", { paths: ["x.ts", "y.ts"] }), ["x.ts", "y.ts"]);
  } finally {
    resetSharedStaleEditGuards();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 1: Cross-step loop guard detects repeated calls, error oscillation, read-only spin, edit drift, and timeout streaks", () => {
  const loopState = createLoopGuardState();

  // 跨 LLM step（不再于 turn_start 清零）仍能命中连续相同调用拦截
  const c1 = checkRepeatedCallLimit(loopState, { toolName: "bash", input: { command: "npm test" }, maxRepeatedCalls: 3, mode: "enforce" });
  const c2 = checkRepeatedCallLimit(loopState, { toolName: "bash", input: { command: "npm test" }, maxRepeatedCalls: 3, mode: "enforce" });
  const c3 = checkRepeatedCallLimit(loopState, { toolName: "bash", input: { command: "npm test" }, maxRepeatedCalls: 3, mode: "enforce" });
  assert.equal(c1.stopped, false);
  assert.equal(c2.stopped, false);
  assert.equal(c3.stopped, true);

  // resetLoopGuardRun 仅在 agent_start 等新运行重置
  resetLoopGuardRun(loopState);

  // 错误签名归一化 + A-B-A-B 震荡检测
  observeToolResultForLoopGuard(loopState, {
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Error: TS2304 at src/a.ts:10:2" }] }
  });
  observeToolResultForLoopGuard(loopState, {
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Error: ENOENT missing file" }] }
  });
  observeToolResultForLoopGuard(loopState, {
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Error: TS2304 at src/a.ts:44:8" }] }
  });
  const osc = observeToolResultForLoopGuard(loopState, {
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Error: ENOENT missing file" }] }
  });
  assert.equal(typeof osc, "string");
  assert.match(osc, /Error oscillation \(A-B-A-B\)/);

  // edit 连续失败纠偏引导
  resetLoopGuardRun(loopState);
  observeToolResultForLoopGuard(loopState, {
    event: { toolName: "edit", input: { path: "foo.ts" }, isError: true, content: [{ type: "text", text: "oldText not found" }] }
  });
  const editGuide = observeToolResultForLoopGuard(loopState, {
    event: { toolName: "edit", input: { path: "foo.ts" }, isError: true, content: [{ type: "text", text: "oldText not found" }] }
  });
  assert.equal(typeof editGuide, "string");
  assert.match(editGuide, /consecutive edit match failures on foo\.ts/i);

  // 只读空转检测
  resetLoopGuardRun(loopState);
  let spinGuide = null;
  for (let i = 0; i < 3; i += 1) {
    spinGuide = observeToolResultForLoopGuard(loopState, {
      event: { toolName: "read", input: { path: "same.ts" }, isError: false, content: [{ type: "text", text: "ok" }] }
    });
  }
  assert.equal(typeof spinGuide, "string");
  assert.match(spinGuide, /Repeated read-only query/i);

  // 连环超时检测 + annotateToolTiming 在 isError=true 时仍透传 loopGuidance
  resetLoopGuardRun(loopState);
  observeToolResultForLoopGuard(loopState, {
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Command timed out after 300s" }] },
    execDurationMs: 300_000
  });
  const timeoutGuide = observeToolResultForLoopGuard(loopState, {
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Command timed out after 300s" }] },
    execDurationMs: 300_000
  });
  assert.equal(typeof timeoutGuide, "string");
  assert.match(timeoutGuide, /consecutive command timeouts/i);

  const annotated = annotateToolTiming({
    event: { toolName: "bash", isError: true, content: [{ type: "text", text: "Command timed out" }], details: { timedOut: true } },
    config: { costBrake: { slowToolThresholdMs: 5_000 } },
    state: initialHarnessState("enforce"),
    ctx: { sessionManager: { getBranch: () => [] } },
    execDurationMs: 300_000,
    loopGuidance: timeoutGuide
  });
  assert.ok(annotated, "annotateToolTiming must preserve loopGuidance even when event.isError is true");
  const joined = annotated.content.map((c) => c.text).join("\n");
  assert.match(joined, /\[equaxis:timing\] tool=bash took 300\.0s \(timed out\)/);
  assert.match(joined, /\[equaxis:loop-guard\].*consecutive command timeouts/);

  // updateTurnProgress 在 hadProgress=true 时重置连续失败计数
  loopState.consecutiveFailedTurns = 2;
  const prog = updateTurnProgress(loopState, { failedCallsThisTurn: 1, hadProgress: true, maxConsecutiveFailedTurns: 3 });
  assert.equal(prog.consecutiveFailedTurns, 0);
  assert.equal(prog.noProgress, false);
});

test("Wave 1: /equaxis-budget reset records costBaselineUsd and set updates costLimitOverrideUsd cleanly", () => {
  const state = initialHarnessState("enforce");
  const config = { costBrake: { enabled: true, maxSessionCostUsd: 2.0, warnAtFraction: 0.8 } };
  let totalUsd = 2.5;
  const ctx = {
    hasUI: true,
    ui: { notify: () => {} },
    sessionManager: {
      getBranch: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: totalUsd } } } }]
    }
  };

  // 超限触发熔断
  const blockedBefore = checkCostBrakeBeforeCall({
    state,
    config,
    ctx,
    classification: { risk: "high" },
    effectiveMode: "enforce"
  });
  assert.equal(blockedBefore.blocked, true);

  // 执行 /equaxis-budget reset 后记录基线 2.5 USD，当前窗口花费归零并解除熔断
  handleBudgetCommand({
    args: "reset",
    ctx,
    state,
    config,
    saveState: () => {},
    trace: () => {}
  });
  assert.equal(state.costBaselineUsd, 2.5);
  assert.equal(state.costBrakeTriggered, false);
  assert.equal(effectiveSessionCost(ctx, state), 0);

  const afterReset = checkCostBrakeBeforeCall({
    state,
    config,
    ctx,
    classification: { risk: "high" },
    effectiveMode: "enforce"
  });
  assert.equal(afterReset.blocked, false, "reset must actually clear cost brake instead of immediately re-triggering");

  // 新增 1.5 USD 仍在 2.0 窗口内；新增 2.1 USD 再次熔断
  totalUsd = 4.0;
  assert.equal(
    checkCostBrakeBeforeCall({ state, config, ctx, classification: { risk: "high" }, effectiveMode: "enforce" }).blocked,
    false
  );
  totalUsd = 4.6;
  assert.equal(
    checkCostBrakeBeforeCall({ state, config, ctx, classification: { risk: "high" }, effectiveMode: "enforce" }).blocked,
    true
  );

  // 执行 /equaxis-budget set 5 动态抬升会话上限并自动解除熔断
  handleBudgetCommand({
    args: "set 5",
    ctx,
    state,
    config,
    saveState: () => {},
    trace: () => {}
  });
  assert.equal(effectiveCostLimit(config, state), 5);
  assert.equal(state.costBrakeTriggered, false);

  // 持久化并恢复后基线与上限覆盖不得丢失
  const persisted = persistedHarnessState(state);
  const restored = restoreHarnessState(
    { sessionManager: { getBranch: () => [{ type: "custom", customType: "equaxis-reliability-state", data: persisted }] } },
    "enforce"
  );
  assert.equal(restored.costBaselineUsd, 2.5);
  assert.equal(restored.costLimitOverrideUsd, 5);
});

test("Long-task defaults disable Cost Brake by default, ignore stale costBrakeTriggered when disabled, and keep 5m subagent timeout", () => {
  assert.equal(DEFAULT_EQUAXIS_CONFIG.reliability.costBrake.enabled, false);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.subagents.budgets.timeoutMs, 300_000);

  const effective = loadEquaxisConfig(process.cwd());
  assert.equal(effective.reliability.costBrake.enabled, false);
  assert.equal(effective.subagents.budgets.timeoutMs, 300_000);
  assert.equal(readConfigMaxCostUsd(process.cwd()), null);

  // 即使历史会话曾锁存 costBrakeTriggered=true 且费用极高，关闭 costBrake 后也不得再拦截高风险工具
  const state = initialHarnessState("enforce");
  state.costBrakeTriggered = true;
  const notices = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (msg) => notices.push(msg) },
    sessionManager: {
      getBranch: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 999 } } } }]
    }
  };
  const disabledCfg = { costBrake: { enabled: false, maxSessionCostUsd: 2.0, warnAtFraction: 0.8 } };
  const check = checkCostBrakeBeforeCall({
    state,
    config: disabledCfg,
    ctx,
    classification: { risk: "high" },
    effectiveMode: "enforce"
  });
  assert.equal(check.blocked, false);

  handleBudgetCommand({
    args: "",
    ctx,
    state,
    config: disabledCfg,
    saveState: () => {},
    trace: () => {}
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /\(brake disabled\)/);
  assert.doesNotMatch(notices[0], /brake ACTIVE/);
});

function createFakeRpcChild(onCommand) {
  const child = new EventEmitter();
  child.pid = 999998;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.writable = true;
  child.stdin.write = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      onCommand(JSON.parse(trimmed), child);
    }
    return true;
  };
  child.stdin.end = () => {};
  child.stdin.destroy = () => {};
  child.kill = (sig = "SIGTERM") => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("exit", null, sig));
    return true;
  };
  return child;
}

test("Wave 1 (Hub PiRpcBackend): same-chunk agent_settled guard, handled slash command, willRetry/compaction/auto_retry passthrough, and abort failure/timeout cleanup", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wave1-hub-rpc-"));
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");
  fs.writeFileSync(fakeCli, "// fake\n", "utf8");

  try {
    // 1) 同分片 prompt response + agent_end + agent_settled 不把会话翻回假 running，且 disposition=handled 不置 running
    let lastChild = null;
    const events1 = [];
    const backend1 = createDefaultPiRpcSessionBackend({
      cliPath: fakeCli,
      abortTimeoutMs: 60,
      spawnImpl: () => {
        lastChild = createFakeRpcChild((cmd, child) => {
          if (cmd.type === "get_state") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: {} })}\n`
            );
            return;
          }
          if (cmd.type === "prompt" && cmd.message === "fast-same-chunk") {
            child.stdout.emit(
              "data",
              [
                JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }),
                JSON.stringify({ type: "agent_start" }),
                JSON.stringify({ type: "agent_end", willRetry: false }),
                JSON.stringify({ type: "agent_settled" })
              ].join("\n") + "\n"
            );
            return;
          }
          if (cmd.type === "prompt" && cmd.message === "/status") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } })}\n`
            );
            return;
          }
          if (cmd.type === "prompt" && cmd.message === "retry-and-compact") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`
            );
            return;
          }
          if (cmd.type === "abort") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: cmd.id, type: "response", command: "abort", success: false, error: "abort rejected" })}\n`
            );
          }
        });
        return lastChild;
      }
    });
    backend1.onEvent((ev) => events1.push(ev));
    await backend1.start({ sessionId: "hub-s1", cwd: tmpDir, permissionMode: "default" });

    await backend1.prompt({ message: "fast-same-chunk" });
    assert.equal((await backend1.getState()).isRunning, false, "same-chunk settled prompt must not stay stuck running");
    assert.equal(
      events1.filter((e) => e.type === "status").at(-1)?.isRunning,
      false,
      "latest status after same-chunk settled prompt must be false"
    );

    // 斜杠命令 disposition=handled 即使带 streamingBehavior 也不应置 isRunning=true
    events1.length = 0;
    const handledRes = await backend1.prompt({ message: "/status", streamingBehavior: "steer" });
    assert.equal(handledRes.disposition, "handled");
    assert.equal((await backend1.getState()).isRunning, false);
    assert.equal(events1.some((e) => e.type === "status" && e.isRunning === true), false);

    // 2) willRetry: true + compaction_start/end + auto_retry_start/end 透传且不提前 settle
    events1.length = 0;
    await backend1.prompt({ message: "retry-and-compact" });
    lastChild.stdout.emit(
      "data",
      [
        JSON.stringify({ type: "auto_compaction_start", reason: "overflow" }),
        JSON.stringify({ type: "auto_compaction_end", reason: "overflow", willRetry: true }),
        JSON.stringify({ type: "agent_end", willRetry: true }),
        JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1200, errorMessage: "HTTP 429" }),
        JSON.stringify({ type: "auto_retry_end", success: true, attempt: 1 })
      ].join("\n") + "\n"
    );
    assert.equal((await backend1.getState()).isRunning, true, "willRetry: true must keep session running");
    assert.ok(events1.some((e) => e.type === "compaction_start" && e.reason === "overflow"));
    assert.ok(events1.some((e) => e.type === "compaction_end" && e.reason === "overflow" && e.willRetry === true));
    assert.ok(events1.some((e) => e.type === "agent_end" && e.willRetry === true));
    assert.ok(events1.some((e) => e.type === "auto_retry_start" && e.attempt === 1 && e.maxAttempts === 3 && e.delayMs === 1200));
    assert.ok(events1.some((e) => e.type === "auto_retry_end" && e.success === true && e.attempt === 1));

    // 3) abort 返回 success: false 时复位 abortRequested 并下发 status(false)
    await assert.rejects(() => backend1.abort(), /abort rejected/);
    assert.equal((await backend1.getState()).isRunning, false);
    assert.equal(events1.filter((e) => e.type === "status").at(-1)?.isRunning, false);
    // 验证 abortRequested 已复位，后续仍可正常接收事件（不再被误判为中止态）
    lastChild.stdout.emit("data", `${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`);
    await backend1.stop();

    // 4) abort 超时强杀后必须触发 onExit 通知上层清理死会话
    const exits = [];
    const backend2 = createDefaultPiRpcSessionBackend({
      cliPath: fakeCli,
      abortTimeoutMs: 50,
      spawnImpl: () =>
        createFakeRpcChild((cmd, child) => {
          if (cmd.type === "get_state") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: {} })}\n`
            );
            return;
          }
          if (cmd.type === "prompt") {
            child.stdout.emit(
              "data",
              `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`
            );
          }
          // 故意不回复 abort，模拟子进程卡死
        })
    });
    backend2.onExit((info) => exits.push(info));
    await backend2.start({ sessionId: "hub-s2", cwd: tmpDir, permissionMode: "default" });
    await backend2.prompt({ message: "hang-on-abort" });
    await backend2.abort();
    assert.equal(backend2.isAlive(), false);
    assert.ok(exits.length >= 1, "abort timeout must notify exit listeners so Hub can clean up dead session");
    assert.equal(exits[0].signal, "SIGKILL");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 1 #80 (Hub & permission-cli): P0-5 setMode atomicity/policy-reject, P1-3 turnHadTools, P2-2 oversized line discard & exit stdio drain", async () => {
  // 1) P0-5 permission-cli.mjs: disableZen 拦截时写入 equaxis.mode_result(ok:false)，RPC 模式抛错反馈、TUI 模式保持 warning 不抛错
  const commands = new Map();
  let activeMode = "default";
  const statuses = new Map();
  const notices = [];
  registerPermissionModeCommand(
    { registerCommand: (name, def) => commands.set(name, def) },
    {
      getActiveMode: () => activeMode,
      setActiveMode: (m) => { activeMode = m; },
      getConfig: () => ({ permissionModeConstraints: { disableZen: true } }),
      isSandboxed: () => false,
      trace: () => {},
      updateStatus: () => {}
    }
  );
  const modeCmd = commands.get("mode");
  await modeCmd.handler("zen", {
    hasUI: true,
    mode: "tui",
    ui: {
      setStatus: (k, v) => statuses.set(k, v),
      notify: (m, l) => notices.push({ m, l })
    }
  });
  assert.equal(activeMode, "default");
  const tuiStatus = JSON.parse(statuses.get(EQUAXIS_MODE_RESULT_STATUS_KEY));
  assert.equal(tuiStatus.ok, false);
  assert.equal(tuiStatus.mode, "default");
  assert.match(tuiStatus.reason, /disableZen=true/);

  await assert.rejects(
    () =>
      modeCmd.handler("zen", {
        hasUI: true,
        mode: "rpc",
        ui: {
          setStatus: (k, v) => statuses.set(k, v),
          notify: (m, l) => notices.push({ m, l })
        }
      }),
    /disableZen=true/
  );
  assert.equal(activeMode, "default");

  // 2) P0-5 + P2-2: Hub pi-rpc-backend setMode 原子更新、策略拒绝不篡改、超限单行 discard-until-newline、exit 排空末尾 stdout/stderr
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wave1-p05-p22-"));
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");
  fs.writeFileSync(fakeCli, "// fake\n", "utf8");
  try {
    let activeChild = null;
    const events = [];
    const exits = [];
    const receivedPrompts = [];
    const backend = createDefaultPiRpcSessionBackend({
      cliPath: fakeCli,
      maxStdoutLineBytes: 256,
      exitDrainTimeoutMs: 40,
      spawnImpl: () => {
        activeChild = createFakeRpcChild((cmd, child) => {
          if (cmd.type === "get_state") {
            child.stdout.emit("data", `${JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: {} })}\n`);
            return;
          }
          if (cmd.type === "get_commands") {
            child.stdout.emit("data", `${JSON.stringify({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "mode" }] } })}\n`);
            return;
          }
          if (cmd.type === "prompt") {
            receivedPrompts.push(cmd.message);
            if (cmd.message === "/mode zen") {
              // 模拟策略拒绝：先发 equaxis.mode_result(ok:false)，再返回 handled
              child.stdout.emit("data", `${JSON.stringify({
                type: "extension_ui_request",
                id: "ui-mode-reject",
                method: "setStatus",
                statusKey: EQUAXIS_MODE_RESULT_STATUS_KEY,
                statusText: JSON.stringify({ ok: false, requestedMode: "zen", mode: "default", reason: "disableZen=true" })
              })}\n`);
              child.stdout.emit("data", `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } })}\n`);
              return;
            }
            if (cmd.message === "/mode plan") {
              child.stdout.emit("data", `${JSON.stringify({
                type: "extension_ui_request",
                id: "ui-mode-ok",
                method: "setStatus",
                statusKey: EQUAXIS_MODE_RESULT_STATUS_KEY,
                statusText: JSON.stringify({ ok: true, requestedMode: "plan", mode: "plan" })
              })}\n`);
              child.stdout.emit("data", `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } })}\n`);
              return;
            }
            if (cmd.message === "start-long") {
              child.stdout.emit("data", `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`);
              child.stdout.emit("data", `${JSON.stringify({ type: "agent_start" })}\n`);
              child.stdout.emit("data", `${JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-big", toolName: "bash", args: { command: "cat huge" } })}\n`);
              return;
            }
            if (cmd.message === "trigger-oversized") {
              // 故意不返回正常响应，改为分片输出一条超过 256 字节的行 + 紧随其后的合法行
              child.stdout.emit("data", `{"type":"response","id":"${cmd.id}","blob":"${"A".repeat(200)}`);
              child.stdout.emit("data", `${"B".repeat(200)}"}\n${JSON.stringify({ type: "thinking_level_changed", level: "high" })}\n`);
              return;
            }
            child.stdout.emit("data", `${JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } })}\n`);
          }
        });
        return activeChild;
      }
    });
    backend.onEvent((ev) => events.push(ev));
    backend.onExit((info) => exits.push(info));
    await backend.start({ sessionId: "hub-p05", cwd: tmpDir, permissionMode: "default" });

    // 空闲期策略拒绝 /mode zen：必须返回 false 且不篡改本地 permissionMode
    assert.equal(await backend.setMode("zen"), false);
    assert.equal((await backend.getState()).permissionMode, "default");
    // 下一次发普通 prompt 不得因上次失败污染而偷偷重试 /mode zen
    receivedPrompts.length = 0;
    await backend.prompt({ message: "start-long" });
    assert.equal(receivedPrompts.includes("/mode zen"), false);

    // 运行中调 setMode("plan")：返回 false 且绝不篡改运行中本地 permissionMode
    assert.equal(await backend.setMode("plan"), false);
    assert.equal((await backend.getState()).permissionMode, "default");

    // 超限单行分片丢弃至 \n：fail-fast 拒绝在途 RPC、清理 activeTools、且正确解析换行后的下一条合法事件
    await assert.rejects(() => backend.prompt({ message: "trigger-oversized", streamingBehavior: "followUp" }), /Dropped oversized/);
    assert.ok(events.some((e) => e.type === "tool_end" && e.toolId === "tc-big" && e.status === "error"));
    assert.ok(events.some((e) => e.type === "thinking_level_changed" && e.level === "high"));

    // 结束后切 /mode plan 应成功并更新 permissionMode
    activeChild.stdout.emit("data", `${JSON.stringify({ type: "agent_end" })}\n${JSON.stringify({ type: "agent_settled" })}\n`);
    assert.equal(await backend.setMode("plan"), true);
    assert.equal((await backend.getState()).permissionMode, "plan");

    // exit 事件触发后先立即置 isAlive()=false，同时排空晚到 stderr/stdout 后再发 error + onExit
    await backend.prompt({ message: "start-long" });
    events.length = 0;
    activeChild.emit("exit", 1, null);
    assert.equal(backend.isAlive(), false, "isAlive() must flip false synchronously on exit");
    activeChild.stdout.emit("data", `${JSON.stringify({ type: "thinking_level_changed", level: "low" })}\n`);
    activeChild.stderr.emit("data", "FATAL OOM CRASH TRACE\n");
    activeChild.stdout.emit("end");
    activeChild.stderr.emit("end");
    assert.equal(exits.length, 1);
    assert.ok(events.some((e) => e.type === "thinking_level_changed" && e.level === "low"), "trailing stdout before stream end must be drained");
    assert.ok(events.some((e) => e.type === "error" && /FATAL OOM CRASH TRACE/.test(e.message)), "trailing stderr before stream end must be captured");
    await backend.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createExtHarness() {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const statuses = new Map();
  const notifications = [];
  const pi = {
    on: (ev, fn) => {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
    registerTool: (def) => tools.set(def.name, def),
    registerToolRenderer: () => {},
    registerCommand: (name, def) => commands.set(name, def),
    registerFlag: () => {},
    getFlag: () => undefined,
    registerShortcut: () => {},
    appendEntry: () => {},
    events: new EventEmitter(),
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()],
    setActiveTools: () => {}
  };
  const emit = async (ev, event, ctx) => {
    let last;
    for (const fn of handlers.get(ev) ?? []) {
      const r = await fn(event, ctx);
      if (r !== undefined) last = r;
    }
    return last;
  };
  const makeCtx = (cwd, extra = {}) => ({
    cwd,
    hasUI: true,
    mode: "tui",
    sessionManager: { getSessionId: () => "ext-reg-sess", getSessionFile: () => undefined, getBranch: () => [] },
    ui: {
      setStatus: (k, v) => statuses.set(k, v),
      notify: (m, l) => notifications.push({ m, l }),
      setWorkingMessage: () => {},
      select: async () => undefined,
      confirm: async () => false
    },
    ...extra
  });
  return { pi, tools, commands, statuses, notifications, emit, makeCtx };
}

test("Wave 2 extensions: willRetry guards, task-todos settle pending guard, sandbox session_start reset, web-crawler allowTunFakeIp, code-intelligence dynamic staleGuard, and empty CLI subcommands", async (t) => {
  withIsolatedHome(t, "eq-w2-isolated-home-");
  const ws1 = fs.mkdtempSync(path.join(os.tmpdir(), "eq-w2-ws1-"));
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), "eq-w2-ws2-"));
  t.after(() => {
    resetSharedStaleEditGuards();
    fs.rmSync(ws1, { recursive: true, force: true });
    fs.rmSync(ws2, { recursive: true, force: true });
  });

  // 1) memory.ts, skills.ts, equaxis-tui.ts, reliability-harness.ts skip finalization on willRetry=true
  const { default: memoryExt } = await import("../.pi/extensions/memory.ts");
  const memH = createExtHarness();
  memoryExt(memH.pi);
  const memCtx = memH.makeCtx(ws1);
  await memH.emit("session_start", {}, memCtx);
  await memH.emit("before_agent_start", { messageType: "user", prompt: "remember alpha", systemPrompt: "" }, memCtx);
  const memEndRetry = await memH.emit("agent_end", { willRetry: true, messages: [{ role: "user", content: "remember alpha" }] }, memCtx);
  assert.equal(memEndRetry, undefined);

  const { default: skillsExt } = await import("../.pi/extensions/skills.ts");
  const skillH = createExtHarness();
  skillsExt(skillH.pi);
  const skillCtx = skillH.makeCtx(ws1);
  await skillH.emit("session_start", {}, skillCtx);
  await skillH.emit("agent_start", {}, skillCtx);
  await skillH.emit("tool_call", { toolCallId: "sc1", toolName: "bash" }, skillCtx);
  await skillH.emit("tool_result", { toolCallId: "sc1", toolName: "bash", isError: true }, skillCtx);
  await skillH.emit("agent_end", { willRetry: true, messages: [] }, skillCtx);
  const candDir = path.join(ws1, ".equaxis", "skills");
  assert.equal(fs.existsSync(candDir), false, "skills agent_end must not write candidates when willRetry=true");

  const { default: tuiExt } = await import("../.pi/extensions/equaxis-tui.ts");
  const tuiH = createExtHarness();
  let workingMsgs = [];
  tuiExt(tuiH.pi);
  const tuiCtx = tuiH.makeCtx(ws1, {
    ui: {
      setStatus: () => {},
      notify: () => {},
      setWorkingMessage: (msg) => workingMsgs.push(msg ?? null)
    }
  });
  await tuiH.emit("agent_start", {}, tuiCtx);
  workingMsgs = [];
  await tuiH.emit("agent_end", { willRetry: true, messages: [] }, tuiCtx);
  assert.equal(workingMsgs.length, 0, "equaxis-tui must keep working message active during willRetry=true");
  await tuiH.emit("agent_end", { willRetry: false, messages: [] }, tuiCtx);
  assert.deepEqual(workingMsgs, [null], "equaxis-tui must clear working message on final agent_end");

  const { default: harnessExt } = await import("../.pi/extensions/reliability-harness.ts");
  const prevMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  t.after(() => {
    if (prevMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevMode;
  });
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "default";
  const rhH = createExtHarness();
  harnessExt(rhH.pi);
  const rhCtx = rhH.makeCtx(ws1);
  await rhH.emit("session_start", { reason: "new" }, rhCtx);
  await rhH.emit("before_agent_start", { messageType: "user", prompt: "Implement feature X", systemPrompt: "" }, rhCtx);
  await rhH.emit("agent_end", { willRetry: true, messages: [] }, rhCtx);
  assert.match(rhH.statuses.get("equaxis") ?? "", /Equaxis/, "harness stays active during retry");

  // 2) task-todos.ts skips settle reminder when event.continue or ctx.hasPendingMessages() is true
  const { default: taskTodosExt } = await import("../.pi/extensions/task-todos.ts");
  const tdH = createExtHarness();
  taskTodosExt(tdH.pi);
  const tdCtx = tdH.makeCtx(ws1);
  await tdH.emit("session_start", {}, tdCtx);
  await tdH.tools.get("todo_write").execute(
    "tw1",
    { items: [{ id: "m1", title: "Step 1", status: "in_progress" }] },
    undefined,
    undefined,
    tdCtx
  );
  assert.equal(await tdH.emit("agent_before_settle", { outcome: "completed", continue: true, entries: [] }, tdCtx), undefined);
  assert.equal(
    await tdH.emit("agent_before_settle", { outcome: "completed", continue: false, entries: [] }, { ...tdCtx, hasPendingMessages: () => true }),
    undefined
  );
  const reminded = await tdH.emit("agent_before_settle", { outcome: "completed", continue: false, entries: [] }, { ...tdCtx, hasPendingMessages: () => false });
  assert.equal(reminded?.continue, true);

  // 3) sandbox.ts clears stale executions across session_start
  const { default: sandboxExt } = await import("../.pi/extensions/sandbox.ts");
  const sbxH = createExtHarness();
  sandboxExt(sbxH.pi);
  const sbxCtx = sbxH.makeCtx(ws1);
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "zen";
  await sbxH.emit("session_start", {}, sbxCtx);
  await sbxH.tools.get("bash").execute("leak-tc", { command: "echo hi" }, undefined, undefined, sbxCtx);
  await sbxH.emit("session_start", {}, sbxH.makeCtx(ws2));
  const leakedRes = await sbxH.emit("tool_result", { toolCallId: "leak-tc", toolName: "bash", details: {} }, sbxH.makeCtx(ws2));
  assert.equal(leakedRes?.details?.equaxisExecution, undefined, "session_start must clear previous session execution receipts");

  // 4) web-crawler.ts forwards config.sandbox.network.allowTunFakeIp (untrusted project strips to default "dns"; global config "off" takes effect)
  fs.mkdirSync(path.join(ws1, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(ws1, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, sandbox: { network: { allowTunFakeIp: "off" } } }),
    "utf8"
  );
  const seenCrawlerOpts = [];
  const { default: crawlerExt } = await import("../.pi/extensions/web-crawler.ts");
  const wcH = createExtHarness();
  crawlerExt(wcH.pi, {
    loadCrawler: async () => ({
      searchWeb: async (_p, deps) => { seenCrawlerOpts.push(["search", deps]); return { results: [] }; },
      crawlWeb: async (_p, deps) => { seenCrawlerOpts.push(["crawl", deps]); return { pages: [] }; },
      formatSearchResult: () => "ok",
      formatCrawlResult: () => "ok"
    })
  });
  const prevFakeIpEnv = process.env.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP;
  const prevEqHome = process.env.EQUAXIS_HOME;
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "eq-w2-home-"));
  delete process.env.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP;
  t.after(() => {
    if (prevFakeIpEnv === undefined) delete process.env.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP;
    else process.env.EQUAXIS_SANDBOX_ALLOW_TUN_FAKE_IP = prevFakeIpEnv;
    if (prevEqHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });
  process.env.EQUAXIS_HOME = fakeHome;
  await wcH.tools.get("web_search").execute("ws-u", { query: "equaxis" }, undefined, undefined, wcH.makeCtx(ws1));
  assert.equal(seenCrawlerOpts.at(-1)[1].allowTunFakeIp, "dns");
  fs.mkdirSync(path.join(fakeHome, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".equaxis", "config.json"),
    JSON.stringify({ schemaVersion: 1, sandbox: { network: { allowTunFakeIp: "off" } } }),
    "utf8"
  );
  seenCrawlerOpts.length = 0;
  await wcH.tools.get("web_search").execute("ws-1", { query: "equaxis" }, undefined, undefined, wcH.makeCtx(ws1));
  await wcH.tools.get("web_crawl").execute("wc-1", { url: "https://example.com" }, undefined, undefined, wcH.makeCtx(ws1));
  assert.equal(seenCrawlerOpts[0][1].allowTunFakeIp, "off");
  assert.equal(seenCrawlerOpts[1][1].allowTunFakeIp, "off");

  // 5) code-intelligence.ts resolves staleGuard dynamically per ctx.cwd (not load-time process.cwd())
  resetSharedStaleEditGuards();
  const targetFile = path.join(ws2, "sample.txt");
  fs.writeFileSync(targetFile, "hello\n", "utf8");
  const { default: codeIntelExt } = await import("../.pi/extensions/code-intelligence.ts");
  const ciH = createExtHarness();
  codeIntelExt(ciH.pi);
  const ciCtx = ciH.makeCtx(ws2);
  await ciH.emit("session_start", {}, ciCtx);
  await ciH.emit("tool_result", { toolCallId: "rd-1", toolName: "read", input: { path: "sample.txt" }, isError: false, content: [] }, ciCtx);
  const ws2Guard = getSharedStaleEditGuard(ws2);
  assert.equal(ws2Guard.validateBeforeEdit("edit", { path: "sample.txt" }, { cwd: ws2 }), null);
  const editRes = await ciH.tools.get("multi_edit").execute(
    "me-1",
    { path: "sample.txt", edits: [{ oldText: "hello", newText: "world" }] },
    undefined,
    undefined,
    ciCtx
  );
  assert.notEqual(editRes.isError, true);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "world\n");

  // 6) goal-state.ts /equaxis-goal "" and companion.ts /companion "" default to status/list
  const { default: goalExt } = await import("../.pi/extensions/goal-state.ts");
  const gH = createExtHarness();
  goalExt(gH.pi);
  await gH.emit("session_start", {}, gH.makeCtx(ws1));
  await gH.commands.get("equaxis-goal").handler("   ", gH.makeCtx(ws1));
  assert.match(gH.notifications.at(-1)?.m ?? "", /No active goal|Active goal/);

  const { default: companionExt } = await import("../.pi/extensions/companion.ts");
  const cH = createExtHarness();
  companionExt(cH.pi);
  await cH.commands.get("companion").handler("   ", cH.makeCtx(ws1));
  assert.match(cH.notifications.at(-1)?.m ?? "", /No teammates|—/);
});
