import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { executeInSandbox } from "#sandbox/executor";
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
import { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_TTFT_TIMEOUT_MS } from "../src/hub-daemon/rpc-helpers.mjs";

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
