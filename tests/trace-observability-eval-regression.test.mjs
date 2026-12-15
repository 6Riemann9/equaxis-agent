import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { computeMetricsSnapshot, openProjectTelemetryReadOnly, redactWithStats } from "#observability";
import { listL1Decisions } from "../src/approval-queue.mjs";
import { createExtensionRuntimeServices, getWorkspaceTelemetryHub, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { initialHarnessState, restoreHarnessState } from "../src/harness/session-state.mjs";
import { requestToolApproval, resolveTurnOutcome } from "../src/harness/approval-flow.mjs";
import { createPrefixTracker } from "../src/prefix-stability.mjs";
import { RISK } from "../src/policy.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function setupIsolatedWorkspace(t, prefix) {
  const isolated = withIsolatedHome(t, `${prefix}home-`);
  const root = isolated.root;
  const workspace = path.join(root, "ws");
  const homeDir = isolated.homeDir;
  fs.mkdirSync(workspace, { recursive: true });
  const prevDesktopPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevCwd = process.cwd();
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  process.chdir(workspace);

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevDesktopPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopPermMode;
    process.chdir(prevCwd);
  });

  return { root, workspace, homeDir };
}

test("BUG-013: 连续 3 会话共 11 轮冷启动后稳定场景下 events.jsonl 聚合稳定率为 1.0 而非 0.7273", async (t) => {
  const { workspace, homeDir } = setupIsolatedWorkspace(t, "equaxis-bug013-");
  const sessionTurns = [3, 4, 4]; // 共 11 轮，其中 3 次第 0 轮冷启动 + 8 次暖轮次

  for (let s = 0; s < sessionTurns.length; s += 1) {
    const loaded = await discoverAndLoadExtensions(
      [path.join(repoRoot, ".pi", "extensions", "prefix-stability.ts")],
      workspace,
      path.join(repoRoot, ".pi", "agent")
    );
    assert.deepEqual(loaded.errors, []);
    const ext = loaded.extensions.find((e) => path.basename(e.path) === "prefix-stability.ts");
    const beforeStart = ext.handlers.get("before_agent_start")[0];
    const statuses = [];
    const ctx = {
      cwd: workspace,
      hasUI: true,
      sessionManager: { getSessionId: () => `bug013-sess-${s}` },
      ui: { setStatus: (_k, text) => statuses.push(text), notify: () => {} }
    };

    for (let turn = 0; turn < sessionTurns[s]; turn += 1) {
      await beforeStart({ systemPrompt: "STABLE_SYSTEM_PROMPT_BODY" }, ctx);
    }
    assert.match(statuses[0], /Prefix baseline/);
    assert.match(statuses[1], /Prefix 100% stable/);
    for (const h of ext.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
    await resetTelemetryHubs();
  }

  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  assert.equal(ro.exists, true);
  const prefixEvents = ro.events.filter((ev) => ev.event === "prefix_stability");
  assert.equal(prefixEvents.length, 11);
  assert.equal(prefixEvents.filter((ev) => ev.data?.isBaseline === true).length, 3);
  assert.equal(ro.metrics.prefixStability.samples, 8);
  assert.equal(ro.metrics.prefixStability.avgRatio, 1);
  assert.equal(ro.metrics.prefixStability.minRatio, 1);
  assert.equal(ro.metrics.prefixStability.lastRatio, 1);

  // 确认纯 Tracker 也绝不把 Turn 0 压入窗口
  const tracker = createPrefixTracker({ windowSize: 5 });
  const r0 = tracker.snapshot("HELLO");
  assert.equal(r0.isBaseline, true);
  assert.equal(r0.stableRatio, null);
  assert.equal(tracker.history().length, 0);
});

test("BUG-014: redactWithStats 对 DAG 无误报且 ExtensionRuntimeServices 剥离顶层重复键并过滤 debug 落盘", async (t) => {
  const { workspace, homeDir } = setupIsolatedWorkspace(t, "equaxis-bug014-");
  const shared = { nestedKey: "value", token: ["ghp", "shared_dag_secret_123456"].join("_") };
  const cyclic = { label: "cycle" };
  cyclic.loop = cyclic;

  const { value: redactedDag } = redactWithStats({ a: shared, b: shared, list: [shared] }, { mode: "full" });
  assert.equal(redactedDag.a.nestedKey, "value");
  assert.equal(redactedDag.b.nestedKey, "value");
  assert.equal(redactedDag.list[0].token, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(redactedDag), /\[CIRCULAR\]/);

  const { value: redactedCyclic } = redactWithStats(cyclic, { mode: "full" });
  assert.equal(redactedCyclic.loop, "[CIRCULAR]");

  const svc = createExtensionRuntimeServices({ cwd: workspace, extensionId: "bug014-ext", homeDir });
  const ctx = { cwd: workspace, sessionManager: { getSessionId: () => "sess-14" } };
  svc.trace.record(ctx, "noisy_debug", { level: "debug", kind: "tool", extra: 1 });
  svc.trace.record(ctx, "clean_info", {
    level: "info",
    kind: "approval",
    status: "blocked",
    durationMs: 42,
    target: "bash",
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    parentSpanId: "3".repeat(16),
    sessionId: "sess-14",
    toolCallId: "tc-14",
    reason: "denied"
  });

  assert.equal(svc.telemetry.query().length, 2);
  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  assert.equal(ro.events.length, 1);
  assert.equal(ro.events[0].event, "clean_info");
  assert.equal(ro.events[0].durationMs, 42);
  assert.equal(ro.events[0].kind, "approval");
  for (const key of ["level", "kind", "status", "durationMs", "target", "traceId", "spanId", "parentSpanId", "sessionId"]) {
    assert.equal(Object.hasOwn(ro.events[0].data, key), false, `lifted key ${key} must be stripped from data`);
  }
  await svc.dispose();
});

test("BUG-019: 拒批/超时/取消/重述闭环补写 l1-decisions.jsonl 且不污染 toolErrors 与 toolSuccessRate", async (t) => {
  const { workspace } = setupIsolatedWorkspace(t, "equaxis-bug019-");
  const traced = [];
  const trace = (_ctx, event, data) => traced.push({ event, data });
  const state = initialHarnessState("enforce");
  const config = { traceDir: ".pi/runtime", approval: { timeoutMs: 25, denyRephrase: true, webQueue: { enabled: false } } };

  const mkUi = (selectFn) => ({
    cwd: workspace,
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {}, select: selectFn }
  });

  await requestToolApproval({
    event: { toolCallId: "tc-deny", toolName: "bash", input: { command: "rm -rf a" } },
    ctx: mkUi(async () => "Deny this call"),
    state,
    config,
    projectRoot: workspace,
    classification: { risk: RISK.HIGH, reason: "danger", approval: true },
    decision: { toolCallId: "tc-deny", toolName: "bash", parentSpanId: "a".repeat(16) },
    trace,
    updateStatus: () => {}
  });
  await requestToolApproval({
    event: { toolCallId: "tc-rephrase", toolName: "bash", input: { command: "rm -rf b" } },
    ctx: mkUi(async () => "Deny and rephrase this call"),
    state,
    config,
    projectRoot: workspace,
    classification: { risk: RISK.HIGH, reason: "danger", approval: true },
    decision: { toolCallId: "tc-rephrase", toolName: "bash", parentSpanId: "a".repeat(16) },
    trace,
    updateStatus: () => {}
  });
  await requestToolApproval({
    event: { toolCallId: "tc-cancel", toolName: "bash", input: { command: "rm -rf c" } },
    ctx: mkUi(async () => undefined),
    state,
    config,
    projectRoot: workspace,
    classification: { risk: RISK.HIGH, reason: "danger", approval: true },
    decision: { toolCallId: "tc-cancel", toolName: "bash", parentSpanId: "a".repeat(16) },
    trace,
    updateStatus: () => {}
  });
  await requestToolApproval({
    event: { toolCallId: "tc-timeout", toolName: "bash", input: { command: "rm -rf d" } },
    ctx: mkUi((_t, _o, opts) => new Promise((_r, rej) => opts?.signal?.addEventListener("abort", () => rej(new Error("timed out")), { once: true }))),
    state,
    config,
    projectRoot: workspace,
    classification: { risk: RISK.HIGH, reason: "danger", approval: true },
    decision: { toolCallId: "tc-timeout", toolName: "bash", parentSpanId: "a".repeat(16) },
    trace,
    updateStatus: () => {}
  });
  await requestToolApproval({
    event: { toolCallId: "tc-allow", toolName: "bash", input: { command: "rm -rf e" } },
    ctx: mkUi(async () => "Approve this call"),
    state,
    config,
    projectRoot: workspace,
    classification: { risk: RISK.HIGH, reason: "danger", approval: true },
    decision: { toolCallId: "tc-allow", toolName: "bash", parentSpanId: "a".repeat(16) },
    trace,
    updateStatus: () => {}
  });

  const l1 = listL1Decisions(workspace, ".pi/runtime");
  const l1Map = new Map(l1.map((entry) => [entry.toolCallId, entry]));
  for (const id of ["tc-deny", "tc-rephrase", "tc-cancel", "tc-timeout"]) {
    assert.ok(l1Map.has(id), `expected L1 decision entry for ${id}`);
  }

  const granted = traced.find((e) => e.event === "approval_granted");
  assert.equal(granted?.data?.phase, "executing");
  assert.equal(granted?.data?.kind, "approval");
  assert.equal(granted?.data?.status, "ok");
  assert.ok(traced.every((e) => e.data?.kind === "approval" && e.data?.parentSpanId === "a".repeat(16)));

  const metrics = computeMetricsSnapshot([
    { event: "approval_denied", kind: "approval", level: "warn", status: "blocked", data: { toolCallId: "tc-deny" } },
    { event: "tool_exec_end", kind: "tool", level: "error", status: "error", data: { toolCallId: "tc-deny", toolName: "bash", isError: true } },
    { event: "approval_timeout", kind: "approval", level: "warn", status: "blocked", data: { toolCallId: "tc-timeout" } },
    { event: "tool_exec_end", kind: "tool", level: "error", status: "error", data: { toolCallId: "tc-timeout", toolName: "bash", isError: true } },
    { event: "tool_result", kind: "tool", status: "ok", durationMs: 12, data: { toolCallId: "tc-allow", toolName: "bash", isError: false } }
  ]);
  assert.equal(metrics.blockedCount, 2);
  assert.equal(metrics.toolCalls, 1);
  assert.equal(metrics.toolErrors, 0);
  assert.equal(metrics.toolSuccessRate, 1);
});

test("BUG-015 & BUG-021: reliability-harness 写入 cwd/gitRoot、去重 decision.input、修正 tool_result phase/并行计时、Steer/Abort 归因与 Span 链", async (t) => {
  const { workspace } = setupIsolatedWorkspace(t, "equaxis-bug015-");
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};
  loaded.runtime.sendMessage = () => {};
  const ext = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
  const getHandler = (name) => ext.handlers.get(name)[0];

  let abortCtrl = new AbortController();
  const baseCtx = (overrides = {}) => ({
    cwd: workspace,
    hasUI: true,
    signal: abortCtrl.signal,
    model: { provider: "test-prov", id: "test-model" },
    sessionManager: { getSessionId: () => "bug015-sess", getBranch: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => {
        await new Promise((r) => setTimeout(r, 180));
        return "Approve this call";
      }
    },
    ...overrides
  });

  const livePhases = [];
  await getHandler("session_start")({ reason: "startup" }, baseCtx());
  const hub = getWorkspaceTelemetryHub(workspace);
  const unsub = hub.subscribe((ev) => {
    if (ev.event === "tool_result") livePhases.push(ev.data?.phase);
  });
  t.after(() => unsub());

  // Turn 1: 并行 grep + bash（bash 审批阻塞 180ms），验证 BUG-021 计时隔离、tool_result phase="executing" 与 decision 去重
  await getHandler("before_agent_start")({ prompt: "Verify parallel timing", messageType: "user", systemPrompt: "SYS" }, baseCtx());
  await getHandler("turn_start")({ turnIndex: 1 }, baseCtx());
  await getHandler("tool_call")({ toolCallId: "tc-grep", toolName: "grep", input: { pattern: "abc" } }, baseCtx());
  await getHandler("tool_call")({ toolCallId: "tc-bash", toolName: "bash", input: { command: "rm -rf tmp-par" } }, baseCtx());
  await getHandler("tool_execution_start")({ toolCallId: "tc-grep", toolName: "grep", args: {} }, baseCtx());
  await new Promise((r) => setTimeout(r, 20));
  await getHandler("tool_result")({ toolCallId: "tc-grep", toolName: "grep", input: {}, content: [{ type: "text", text: "match" }], isError: false }, baseCtx());
  await getHandler("tool_execution_start")({ toolCallId: "tc-bash", toolName: "bash", args: {} }, baseCtx());
  await new Promise((r) => setTimeout(r, 15));
  await getHandler("tool_result")({ toolCallId: "tc-bash", toolName: "bash", input: {}, content: [{ type: "text", text: "ok" }], isError: false }, baseCtx());

  // 触发 policy_error 验证 kind="policy", level="error"
  const poisonedCall = { toolCallId: "tc-err", toolName: "bash" };
  Object.defineProperty(poisonedCall, "input", { get() { throw new Error("boom input"); } });
  const policyErrBlock = await getHandler("tool_call")(poisonedCall, baseCtx());
  assert.equal(policyErrBlock?.block, true);
  await getHandler("turn_end")({ turnIndex: 1, message: { stopReason: "stop" }, toolResults: [] }, baseCtx());

  // Turn 2: 空 Turn 不得把上一轮 blocked 覆盖成 ok
  await getHandler("turn_start")({ turnIndex: 2 }, baseCtx());
  await getHandler("turn_end")({ turnIndex: 2, toolResults: [] }, baseCtx());

  // Turn 3: Steer 中断与 Signal Abort 不计入 failedCalls
  await getHandler("agent_start")({}, baseCtx());
  await getHandler("turn_start")({ turnIndex: 3 }, baseCtx());
  await getHandler("tool_call")({ toolCallId: "tc-steer-bash", toolName: "read", input: { path: "README.md" } }, baseCtx());
  await getHandler("input")({ text: "stop and switch", source: "interactive", streamingBehavior: "steer" }, baseCtx());
  await getHandler("tool_result")(
    { toolCallId: "tc-steer-bash", toolName: "read", input: {}, content: [{ type: "text", text: "Skipped due to queued user message." }], isError: true },
    baseCtx()
  );
  await getHandler("turn_end")({ turnIndex: 3, message: { stopReason: "aborted" }, toolResults: [] }, baseCtx());
  await getHandler("agent_end")({ messages: [{ stopReason: "aborted" }] }, baseCtx());

  // Turn 4: AbortSignal user_stop
  abortCtrl = new AbortController();
  await getHandler("agent_start")({}, baseCtx());
  await getHandler("turn_start")({ turnIndex: 4 }, baseCtx());
  await getHandler("tool_call")({ toolCallId: "tc-stop-read", toolName: "read", input: { path: "package.json" } }, baseCtx());
  abortCtrl.abort();
  await getHandler("tool_result")(
    { toolCallId: "tc-stop-read", toolName: "read", input: {}, content: [{ type: "text", text: "Operation aborted" }], isError: true },
    baseCtx()
  );
  await getHandler("turn_end")({ turnIndex: 4, message: { stopReason: "aborted" }, toolResults: [] }, baseCtx());
  await getHandler("agent_settled")({ aborted: true }, baseCtx());

  const events = hub.query();
  const sessStart = events.find((e) => e.event === "session_start");
  assert.equal(sessStart?.data?.cwd, workspace);
  assert.ok(typeof sessStart?.data?.gitRoot === "string" && sessStart.data.gitRoot.length > 0);
  assert.ok(sessStart?.spanId);

  const grepAllowed = events.find((e) => e.event === "tool_allowed" && e.data?.toolCallId === "tc-grep");
  assert.equal(Object.hasOwn(grepAllowed.data, "input"), false, "decision must not duplicate arguments as input");
  assert.ok(grepAllowed.data?.arguments);
  assert.ok(grepAllowed.spanId && grepAllowed.parentSpanId);

  const grepRes = events.find((e) => e.event === "tool_result" && e.data?.toolCallId === "tc-grep");
  const bashRes = events.find((e) => e.event === "tool_result" && e.data?.toolCallId === "tc-bash");
  assert.deepEqual(livePhases.slice(0, 2), ["executing", "executing"]);
  assert.ok(grepRes.durationMs < 100 && grepRes.data?.execDurationMs < 100, `grep execDurationMs=${grepRes.data?.execDurationMs}`);
  assert.ok((grepRes.data?.queueWaitMs ?? 0) >= 130, `grep queueWaitMs=${grepRes.data?.queueWaitMs}`);
  assert.ok((bashRes.data?.approvalWaitMs ?? 0) >= 130 && bashRes.data?.execDurationMs < 100);
  assert.ok(grepRes.spanId && grepRes.parentSpanId);

  const policyErr = events.find((e) => e.event === "policy_error");
  assert.equal(policyErr?.kind, "policy");
  assert.equal(policyErr?.level, "error");
  assert.ok(policyErr?.spanId && policyErr?.parentSpanId);

  const turnEnds = events.filter((e) => e.event === "turn_end");
  assert.equal(turnEnds[0].data.mission.lastOutcome, "blocked");
  assert.equal(turnEnds[1].data.mission.lastOutcome, "blocked", "empty turn must preserve blocked outcome");
  assert.equal(turnEnds[2].data.mission.lastOutcome, "aborted");
  assert.equal(turnEnds[3].data.evaluation.failedCalls, 0, "aborted/steered calls must not increment failedCalls");

  const abortEvents = events.filter((e) => e.event === "abort_requested");
  assert.equal(abortEvents.some((e) => e.data?.abortReason === "steer" && e.data?.inputBehavior === "steer"), true);
  assert.equal(abortEvents.some((e) => e.data?.abortReason === "user_stop"), true);

  const abortedResults = events.filter((e) => e.event === "tool_result" && e.data?.aborted === true);
  assert.equal(abortedResults.length, 2);

  // resolveTurnOutcome 纯函数补强验证：failed 也不得被空 Turn 覆盖
  assert.equal(
    resolveTurnOutcome({ deltaFailed: 0, deltaBlocked: 0, toolCallsThisTurn: 0, stopReason: "", prevOutcome: "failed" }),
    "failed"
  );

  for (const h of ext.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, baseCtx());
});

test("P0-4 & P1-1/P1-2: single abort_requested on end+settled, checkpoint_failed error/path, turn_end errorClass, dirty-diff state, and subagent single prefix", async (t) => {
  const { workspace, homeDir } = setupIsolatedWorkspace(t, "equaxis-p04-p11-");
  const { snapshotToolCheckpoint } = await import("../src/harness/session-state.mjs");
  const { default: subagentExt } = await import("../.pi/extensions/subagent-engine.ts");
  const { default: harnessExt } = await import("../.pi/extensions/reliability-harness.ts");

  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" }, reliability: { checkpoints: { enabled: true } } }),
    "utf8"
  );

  // 1) checkpoint_failed 携带脱敏 error 与相对 path
  const ckTraces = [];
  snapshotToolCheckpoint({
    event: { toolName: "write", toolCallId: "tc-bad-ck", input: { path: "src/secret.ts" } },
    ctx: { cwd: workspace, sessionManager: { getSessionId: () => "sess-ck" } },
    state: initialHarnessState("enforce"),
    config: { traceDir: "\0bad-dir", checkpoints: { enabled: true } },
    projectRoot: workspace,
    trace: (_c, event, data) => ckTraces.push({ event, data })
  });
  const ckFail = ckTraces.find((e) => e.event === "checkpoint_failed");
  assert.ok(ckFail, "expected checkpoint_failed event");
  assert.ok(typeof ckFail.data.error === "string" && ckFail.data.error.length > 0);
  assert.equal(ckFail.data.path, "src/secret.ts");

  // 2) reliability-harness: abort 不双写、turn_end errorClass、equaxis-reliability-state 节流
  const handlers = new Map();
  const appendedEntries = [];
  const abortCtrl = new AbortController();
  let activeSignal = abortCtrl.signal;
  const mockPi = {
    registerTool() {},
    registerCommand() {},
    registerFlag() {},
    getFlag() { return undefined; },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    appendEntry(type, data) {
      appendedEntries.push({ type, data: JSON.parse(JSON.stringify(data)) });
    },
    events: { emit() {}, on() { return () => {}; } }
  };
  harnessExt(mockPi);

  const ctx = {
    cwd: workspace,
    hasUI: false,
    get signal() { return activeSignal; },
    model: { provider: "openai", id: "gpt-test" },
    sessionManager: {
      getSessionId: () => "sess-p04-1",
      getBranch: () => [],
      getEntries: () => []
    },
    ui: { notify() {}, setStatus() {} }
  };
  const runFirst = (ev, arg) => handlers.get(ev)?.[0]?.(arg, ctx);
  await runFirst("session_start", { reason: "startup" });
  await runFirst("agent_start", {});
  await runFirst("turn_start", { turnIndex: 1 });
  abortCtrl.abort();
  await runFirst("turn_end", {
    turnIndex: 1,
    message: { stopReason: "aborted", errorMessage: "rate limit 429 exceeded" }
  });
  await runFirst("agent_end", { messages: [{ stopReason: "aborted" }] });
  await runFirst("agent_settled", { aborted: true });

  // 连续 8 轮无核心变更，不应每轮写盘
  activeSignal = new AbortController().signal;
  const countBeforeCleanTurns = appendedEntries.filter((e) => e.type === "equaxis-reliability-state").length;
  await runFirst("agent_start", {});
  for (let i = 2; i <= 9; i += 1) {
    await runFirst("turn_start", { turnIndex: i });
    await runFirst("turn_end", {
      turnIndex: i,
      message: { stopReason: i === 5 ? "error" : "stop", ...(i === 5 ? { errorMessage: "upstream 502 bad gateway" } : {}) }
    });
  }
  await runFirst("agent_end", { messages: [] });
  await runFirst("session_shutdown", { reason: "quit" });

  const hub = getWorkspaceTelemetryHub(workspace);
  const events = hub.query();
  const aborts = events.filter((e) => e.event === "abort_requested");
  assert.equal(aborts.length, 1, "agent_end + agent_settled must emit abort_requested once");

  const turnEnds = events.filter((e) => e.event === "turn_end");
  assert.equal(turnEnds[0]?.data?.stopReason, "aborted");
  assert.equal(turnEnds[0]?.data?.errorClass, "aborted");
  const errTurn = turnEnds.find((e) => e.data?.turnIndex === 5);
  assert.equal(errTurn?.data?.stopReason, "error");
  assert.equal(errTurn?.data?.errorClass, "provider_error");

  const l1All = listL1Decisions(workspace);
  assert.ok(Array.isArray(l1All));

  const countAfterCleanTurns = appendedEntries.filter((e) => e.type === "equaxis-reliability-state").length;
  const writesDuring8Turns = countAfterCleanTurns - countBeforeCleanTurns;
  assert.ok(writesDuring8Turns < 8, `expected throttled state writes (<8), got ${writesDuring8Turns}`);

  // 3) subagent-engine 不得生成 subagent_subagent_* 双重前缀
  const subTools = new Map();
  const subHandlers = new Map();
  const subMockPi = {
    registerTool(def) { subTools.set(def.name, def); },
    on(ev, fn) {
      if (!subHandlers.has(ev)) subHandlers.set(ev, []);
      subHandlers.get(ev).push(fn);
    },
    events: { emit() {} },
    sendMessage() {}
  };
  subagentExt(subMockPi);
  for (const h of subHandlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, { cwd: workspace, sessionManager: { getSessionId: () => "sub-pfx-sess" } });
  }
  await subTools.get("subagent_schedule")?.execute("tc-sub-pfx", {
    nodes: [{ name: "n1", prompt: "echo", role: "expert" }]
  });
  const subEvents = getWorkspaceTelemetryHub(workspace).query().map((e) => e.event);
  assert.equal(subEvents.some((name) => name.startsWith("subagent_subagent_")), false, "must not emit double subagent_subagent_ prefix");
  for (const h of subHandlers.get("session_shutdown") ?? []) {
    await h({ reason: "quit" });
  }
  void homeDir;
});

test("P0-2: Harness 终态（completed 与 aborted）在 turn_end 节流保存后经真实 JSON 序列化重载不回退为 active", async (t) => {
  const { workspace } = setupIsolatedWorkspace(t, "equaxis-harness-p0-2-");
  const { default: harnessExt } = await import("../.pi/extensions/reliability-harness.ts");

  function setupHarnessSession(sessionId) {
    const handlers = new Map();
    const persistedLog = [];
    const abortCtrl = new AbortController();
    const mockPi = {
      registerTool() {},
      registerCommand() {},
      registerFlag() {},
      getFlag() { return undefined; },
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      appendEntry(type, data) {
        persistedLog.push({ type: "custom", customType: type, data: JSON.parse(JSON.stringify(data)) });
      },
      events: { emit() {}, on() { return () => {}; } }
    };
    harnessExt(mockPi);
    const ctx = {
      cwd: workspace,
      hasUI: false,
      get signal() { return abortCtrl.signal; },
      model: { provider: "openai", id: "gpt-test" },
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => persistedLog,
        getEntries: () => persistedLog
      },
      ui: { notify() {}, setStatus() {} }
    };
    const emit = async (ev, payload = {}) => {
      for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
    };
    return { emit, persistedLog, ctx };
  }

  // 场景 A：空会话启动后无变动直接退出，不产生冗余状态条目
  const idleCase = setupHarnessSession("sess-p0-2-idle");
  await idleCase.emit("session_start", { reason: "startup" });
  assert.equal(idleCase.persistedLog.length, 0);
  await idleCase.emit("session_shutdown", { reason: "quit" });
  assert.equal(idleCase.persistedLog.length, 0, "空会话退出不得产生冗余持久化");

  // 场景 B：turn_end 已节流写盘后，agent_end 修改 mission.status='completed' 必须触发终态写盘
  const completedCase = setupHarnessSession("sess-p0-2-done");
  await completedCase.emit("session_start", { reason: "startup" });
  await completedCase.emit("before_agent_start", { prompt: "完成回归校验", systemPrompt: "" });
  await completedCase.emit("agent_start", {});
  await completedCase.emit("turn_start", { turnIndex: 1 });
  await completedCase.emit("turn_end", { turnIndex: 1, message: { stopReason: "stop" } });
  await completedCase.emit("agent_end", { messages: [{ stopReason: "stop" }] });
  const restoredCompleted = restoreHarnessState(completedCase.ctx, "enforce");
  assert.equal(restoredCompleted.mission.status, "completed", "正常结束后经 JSON 序列化恢复应保持 completed");
  await completedCase.emit("session_shutdown", { reason: "quit" });

  // 场景 C：agent_end 先置 completed，随后 agent_settled(aborted=true) 置 aborted 必须再次刷盘覆盖终态
  const abortedCase = setupHarnessSession("sess-p0-2-abort");
  await abortedCase.emit("session_start", { reason: "startup" });
  await abortedCase.emit("before_agent_start", { prompt: "执行长任务", systemPrompt: "" });
  await abortedCase.emit("agent_start", {});
  await abortedCase.emit("turn_start", { turnIndex: 1 });
  await abortedCase.emit("turn_end", { turnIndex: 1, message: { stopReason: "stop" } });
  await abortedCase.emit("agent_end", { messages: [{ stopReason: "stop" }] });
  await abortedCase.emit("agent_settled", { aborted: true });
  const restoredAborted = restoreHarnessState(abortedCase.ctx, "enforce");
  assert.equal(restoredAborted.mission.status, "aborted", "收尾中止后经 JSON 序列化恢复应保持 aborted");
  await abortedCase.emit("session_shutdown", { reason: "quit" });

  // 场景 D（R4）：429 自动重试（agent.continue 不重走 before_agent_start）后成功，必须从前次 failed 恢复为 completed
  const retrySuccess = setupHarnessSession("sess-p0-2-retry-ok");
  await retrySuccess.emit("session_start", { reason: "startup" });
  await retrySuccess.emit("before_agent_start", { prompt: "触发限流后重试任务", systemPrompt: "" });
  await retrySuccess.emit("agent_start", {});
  await retrySuccess.emit("turn_start", { turnIndex: 1 });
  await retrySuccess.emit("turn_end", { turnIndex: 1, message: { stopReason: "error", errorMessage: "429 rate limit" } });
  await retrySuccess.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "429 rate limit" }] });
  assert.equal(restoreHarnessState(retrySuccess.ctx, "enforce").mission.status, "failed");
  // 自动重试直接进入 agent_start -> turn_start -> turn_end(stop) -> agent_end -> agent_settled
  await retrySuccess.emit("agent_start", {});
  await retrySuccess.emit("turn_start", { turnIndex: 2 });
  await retrySuccess.emit("turn_end", { turnIndex: 2, message: { stopReason: "stop" } });
  await retrySuccess.emit("agent_end", { messages: [{ stopReason: "stop" }] });
  await retrySuccess.emit("agent_settled", { aborted: false });
  assert.equal(
    restoreHarnessState(retrySuccess.ctx, "enforce").mission.status,
    "completed",
    "429 自动重试最终成功后不得残留上次 failed 终态"
  );
  await retrySuccess.emit("session_shutdown", { reason: "quit" });

  // 场景 E（R4）：自动重试耗尽，最终仍为 failed
  const retryExhausted = setupHarnessSession("sess-p0-2-retry-fail");
  await retryExhausted.emit("session_start", { reason: "startup" });
  await retryExhausted.emit("before_agent_start", { prompt: "持续失败直至重试耗尽", systemPrompt: "" });
  await retryExhausted.emit("agent_start", {});
  await retryExhausted.emit("turn_start", { turnIndex: 1 });
  await retryExhausted.emit("turn_end", { turnIndex: 1, message: { stopReason: "error", errorMessage: "503" } });
  await retryExhausted.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "503" }] });
  await retryExhausted.emit("agent_start", {});
  await retryExhausted.emit("turn_start", { turnIndex: 2 });
  await retryExhausted.emit("turn_end", { turnIndex: 2, message: { stopReason: "error", errorMessage: "503" } });
  await retryExhausted.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "503" }] });
  await retryExhausted.emit("agent_settled", { aborted: false });
  assert.equal(restoreHarnessState(retryExhausted.ctx, "enforce").mission.status, "failed");
  await retryExhausted.emit("session_shutdown", { reason: "quit" });

  // 场景 F（R4）：首次失败后在重试退避等待期间中止，必须收敛为 aborted
  const abortDuringBackoff = setupHarnessSession("sess-p0-2-retry-abort");
  await abortDuringBackoff.emit("session_start", { reason: "startup" });
  await abortDuringBackoff.emit("before_agent_start", { prompt: "退避等待期间被中止", systemPrompt: "" });
  await abortDuringBackoff.emit("agent_start", {});
  await abortDuringBackoff.emit("turn_start", { turnIndex: 1 });
  await abortDuringBackoff.emit("turn_end", { turnIndex: 1, message: { stopReason: "error", errorMessage: "429" } });
  await abortDuringBackoff.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "429" }] });
  await abortDuringBackoff.emit("agent_settled", { aborted: true });
  assert.equal(restoreHarnessState(abortDuringBackoff.ctx, "enforce").mission.status, "aborted");
  await abortDuringBackoff.emit("session_shutdown", { reason: "quit" });

  // 场景 G（R4）：agent_before_settle / Compaction 后续跑（跳过 before_agent_start）成功后收敛为 completed
  const contCase = setupHarnessSession("sess-p0-2-continue");
  await contCase.emit("session_start", { reason: "startup" });
  await contCase.emit("before_agent_start", { prompt: "Compaction 与 settle 续跑验证", systemPrompt: "" });
  await contCase.emit("agent_start", {});
  await contCase.emit("turn_start", { turnIndex: 1 });
  await contCase.emit("turn_end", { turnIndex: 1, message: { stopReason: "stop" } });
  await contCase.emit("agent_end", { messages: [{ stopReason: "stop" }] });
  await contCase.emit("session_compact", { compactionEntry: { id: "cmp-1" } });
  await contCase.emit("agent_start", {});
  await contCase.emit("turn_start", { turnIndex: 2 });
  await contCase.emit("turn_end", { turnIndex: 2, message: { stopReason: "stop" } });
  await contCase.emit("agent_end", { messages: [{ stopReason: "stop" }] });
  await contCase.emit("agent_settled", { aborted: false });
  assert.equal(restoreHarnessState(contCase.ctx, "enforce").mission.status, "completed");
  await contCase.emit("session_shutdown", { reason: "quit" });

  // 场景 H（R4）：createStatePersistController 仅精准跳过 Pi 未初始化异常，包含子串的真实异常必须原样上抛
  const { createStatePersistController, initialHarnessState } = await import("../src/harness/session-state.mjs");
  const strictController = createStatePersistController({
    append() {
      throw new Error("Custom failure wrapping Extension runtime not initialized: disk full");
    }
  });
  const s = initialHarnessState("enforce");
  s.mission = { objective: "抛出非标准异常", startedAt: "2026-12-15T00:00:00Z", turns: 1, lastOutcome: "ok", status: "completed" };
  assert.throws(
    () => strictController.maybeSave(s, { force: true }),
    /Custom failure wrapping Extension runtime not initialized/
  );
});

test("Step 4 P1-B: 含密钥首任务脱敏激活不滞留 idle、abortRetry() 分支抹除收敛 aborted，重试耗尽与 compaction 失败维持 failed", async (t) => {
  const { workspace, homeDir } = setupIsolatedWorkspace(t, "equaxis-step4-p1b-");
  const { default: harnessExt } = await import("../.pi/extensions/reliability-harness.ts");

  function makeHarnessRunner(sessionId) {
    const handlers = new Map();
    const persistedLog = [];
    const branchEntries = [];
    const mockPi = {
      registerTool() {},
      registerCommand() {},
      registerFlag() {},
      getFlag() { return undefined; },
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      appendEntry(type, data) {
        const rec = { type: "custom", customType: type, data: JSON.parse(JSON.stringify(data)) };
        persistedLog.push(rec);
        branchEntries.push(rec);
      },
      events: { emit() {}, on() { return () => {}; } }
    };
    harnessExt(mockPi);
    const ctx = {
      cwd: workspace,
      hasUI: false,
      model: { provider: "openai", id: "gpt-test" },
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => branchEntries,
        getEntries: () => branchEntries
      },
      ui: { notify() {}, setStatus() {} }
    };
    const emit = async (ev, payload = {}) => {
      for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
    };
    return { emit, ctx, branchEntries, persistedLog };
  }

  // 1) 含密钥首任务激活：绝不滞留 idle，且重试成功后收敛为 completed，不落盘明文密钥
  const secretToken = ["sk", "live", "secret12345678901234567890"].join("-");
  const secretCase = makeHarnessRunner("sess-step4-secret");
  await secretCase.emit("session_start", { reason: "startup" });
  await secretCase.emit("before_agent_start", { prompt: `请检查令牌 ${secretToken} 的权限配置`, systemPrompt: "" });
  await secretCase.emit("agent_start", {});
  await secretCase.emit("turn_start", { turnIndex: 1 });
  await secretCase.emit("turn_end", { turnIndex: 1, messageEntryId: "err-s1", message: { stopReason: "error", errorMessage: "429" } });
  await secretCase.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "429" }] });
  const afterFailSecret = restoreHarnessState(secretCase.ctx, "enforce");
  assert.ok(afterFailSecret.mission.objective.length > 0, "含密钥首任务仍需激活 mission.objective");
  assert.equal(afterFailSecret.mission.objective.includes(secretToken), false, "mission.objective 禁止泄露明文密钥");
  assert.equal(afterFailSecret.mission.status, "failed");

  await secretCase.emit("agent_start", {});
  await secretCase.emit("turn_start", { turnIndex: 2 });
  await secretCase.emit("turn_end", { turnIndex: 2, messageEntryId: "ok-s2", message: { stopReason: "stop" } });
  await secretCase.emit("agent_end", { messages: [{ stopReason: "stop" }] });
  await secretCase.emit("agent_settled", { aborted: false });
  const afterRetryOk = restoreHarnessState(secretCase.ctx, "enforce");
  assert.equal(afterRetryOk.mission.status, "completed", "含密钥首任务重试成功后必须收敛为 completed 而非 idle");
  assert.equal(JSON.stringify(secretCase.persistedLog).includes(secretToken), false);
  await secretCase.emit("session_shutdown", { reason: "quit" });

  // 2) abortRetry()：Pi 退避中止写入 context_edit(targetId=lastFailedTurnEntryId, replacement=null) 并以 aborted:false 结算
  const abortRetryCase = makeHarnessRunner("sess-step4-abort-retry");
  await abortRetryCase.emit("session_start", { reason: "startup" });
  await abortRetryCase.emit("before_agent_start", { prompt: "退避期间取消重试", systemPrompt: "" });
  await abortRetryCase.emit("agent_start", {});
  await abortRetryCase.emit("turn_start", { turnIndex: 1 });
  await abortRetryCase.emit("turn_end", { turnIndex: 1, messageEntryId: "entry-err-1", message: { stopReason: "error", errorMessage: "429" } });
  await abortRetryCase.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "429" }] });
  abortRetryCase.branchEntries.push({ type: "context_edit", targetId: "entry-err-1", replacement: null });
  await abortRetryCase.emit("agent_settled", { aborted: false });
  assert.equal(restoreHarnessState(abortRetryCase.ctx, "enforce").mission.status, "aborted");
  await abortRetryCase.emit("session_shutdown", { reason: "quit" });

  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  assert.equal(
    ro.events.some(
      (e) =>
        e.sessionId === "sess-step4-abort-retry" &&
        e.event === "abort_requested" &&
        e.data?.source === "agent_settled"
    ),
    true,
    "abortRetry() 结算后必须写入 source=agent_settled 的 abort_requested 遥测事件"
  );

  // 3a) 重试耗尽（无 context_edit）与 3b) session_compact_failed（即使含旧 context_edit）均必须维持 failed
  const exhaustedCase = makeHarnessRunner("sess-step4-exhausted");
  await exhaustedCase.emit("session_start", { reason: "startup" });
  await exhaustedCase.emit("before_agent_start", { prompt: "重试耗尽失败任务", systemPrompt: "" });
  await exhaustedCase.emit("agent_start", {});
  await exhaustedCase.emit("turn_start", { turnIndex: 1 });
  await exhaustedCase.emit("turn_end", { turnIndex: 1, messageEntryId: "entry-err-2", message: { stopReason: "error", errorMessage: "503" } });
  await exhaustedCase.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "503" }] });
  await exhaustedCase.emit("agent_settled", { aborted: false });
  assert.equal(restoreHarnessState(exhaustedCase.ctx, "enforce").mission.status, "failed");
  await exhaustedCase.emit("session_shutdown", { reason: "quit" });

  const compactFailCase = makeHarnessRunner("sess-step4-compact-fail");
  await compactFailCase.emit("session_start", { reason: "startup" });
  await compactFailCase.emit("before_agent_start", { prompt: "Compaction 失败保持 failed", systemPrompt: "" });
  await compactFailCase.emit("agent_start", {});
  await compactFailCase.emit("turn_start", { turnIndex: 1 });
  await compactFailCase.emit("turn_end", { turnIndex: 1, messageEntryId: "entry-err-3", message: { stopReason: "error", errorMessage: "context overflow" } });
  await compactFailCase.emit("agent_end", { messages: [{ stopReason: "error", errorMessage: "context overflow" }] });
  compactFailCase.branchEntries.push({ type: "context_edit", targetId: "entry-err-3", replacement: null });
  await compactFailCase.emit("session_compact_failed", { error: "compaction failed" });
  await compactFailCase.emit("agent_settled", { aborted: false });
  assert.equal(restoreHarnessState(compactFailCase.ctx, "enforce").mission.status, "failed");
  await compactFailCase.emit("session_shutdown", { reason: "quit" });
});
