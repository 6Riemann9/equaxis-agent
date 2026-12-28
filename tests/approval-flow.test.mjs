import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-approval-flow-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const repoRoot = path.resolve(import.meta.dirname, "..");

const approvalFlowMod = await import(
  pathToFileURL(path.join(repoRoot, "src", "harness", "approval-flow.mjs")).href
);
const budgetGuardMod = await import(
  pathToFileURL(path.join(repoRoot, "src", "harness", "budget-guard.mjs")).href
);
const permCliMod = await import(
  pathToFileURL(path.join(repoRoot, "src", "harness", "permission-cli.mjs")).href
);
const protocolEventsMod = await import(
  pathToFileURL(path.join(repoRoot, "packages", "protocol", "approval-events.mjs")).href
);
const defaultsMod = await import(
  pathToFileURL(path.join(repoRoot, "src", "config", "defaults.mjs")).href
);
const validateMod = await import(
  pathToFileURL(path.join(repoRoot, "src", "config", "validate.mjs")).href
);

const {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  addSessionApprovalRule,
  clearSessionApprovalRules,
  deriveApprovalRuleSignature,
  formatApprovalSummary,
  formatMcpToolSummary,
  formatRiskLabel,
  listSessionApprovalRules,
  matchesSessionApprovalRule,
  requestToolApproval,
  resolveApprovalTimeoutMs,
  revokeSessionApprovalRule
} = approvalFlowMod;
const { checkTurnToolLimits, commitHighRiskToolCall } = budgetGuardMod;
const { registerApprovalRulesCommand } = permCliMod;
const { EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, parseStructuredApprovalStatus } = protocolEventsMod;

function makeState(overrides = {}) {
  return {
    mode: "enforce",
    approvedCalls: 0,
    blockedCalls: 0,
    batchApprovedTurn: false,
    toolCallsThisTurn: 0,
    highRiskCallsThisTurn: 0,
    phase: "planning",
    sessionApprovalRules: [],
    ...overrides
  };
}

test("A8: DEFAULT_APPROVAL_TIMEOUT_MS is 120s and 0 means no timeout in config & resolveApprovalTimeoutMs", () => {
  assert.equal(DEFAULT_APPROVAL_TIMEOUT_MS, 120_000);
  const cfg = structuredClone(defaultsMod.DEFAULT_EQUAXIS_CONFIG);
  assert.equal(cfg.reliability.approval.timeoutMs, 120_000);

  assert.equal(resolveApprovalTimeoutMs({}), 120_000);
  assert.equal(resolveApprovalTimeoutMs({ approval: { timeoutMs: 0 } }), 0);
  assert.equal(resolveApprovalTimeoutMs({ approval: { timeoutMs: 45_000 } }), 45_000);
  assert.equal(
    resolveApprovalTimeoutMs({ approval: { webQueue: { timeoutMs: 0 } } }, { preferWebQueue: true }),
    0
  );

  // Config validation accepts 0 and 120000, rejects negative
  const validZero = validateMod.validateEquaxisConfig({
    ...cfg,
    reliability: { ...cfg.reliability, approval: { ...cfg.reliability.approval, timeoutMs: 0 } }
  });
  assert.equal(validZero.reliability.approval.timeoutMs, 0);

  assert.throws(
    () =>
      validateMod.validateEquaxisConfig({
        ...cfg,
        reliability: { ...cfg.reliability, approval: { ...cfg.reliability.approval, timeoutMs: -10 } }
      }),
    /timeoutMs/
  );
});

test("A8: requestToolApproval distinguishes timeout, denied, and cancelled outcomes & emits approval.resolved", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-outcomes-"));
  try {
    // 1) Timeout (never reports "denied by user")
    const timeoutStatuses = [];
    const timeoutTraces = [];
    const timeoutRes = await requestToolApproval({
      event: { toolCallId: "tc-timeout", toolName: "bash", input: { command: "curl https://example.com" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: (k, v) => timeoutStatuses.push({ k, v }),
          select: () => new Promise(() => {}) // never resolves
        }
      },
      state: makeState(),
      config: { approval: { timeoutMs: 40 }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "high", reason: "outbound curl", approval: true },
      decision: { toolCallId: "tc-timeout", toolName: "bash" },
      trace: (_ctx, kind, data) => timeoutTraces.push({ kind, data }),
      updateStatus: () => {}
    });

    assert.equal(timeoutRes.approved, false);
    assert.equal(timeoutRes.outcome, "timeout");
    assert.match(timeoutRes.block.reason, /Approval timed out/i);
    assert.doesNotMatch(timeoutRes.block.reason, /denied by user/i);
    assert.ok(timeoutTraces.some((t) => t.kind === "approval_timeout"));

    const resolvedStatus = timeoutStatuses
      .map((s) => parseStructuredApprovalStatus(s.k, s.v))
      .find((ev) => ev?.kind === "approval.resolved");
    assert.equal(resolvedStatus?.approvalId, "tc-timeout");
    assert.equal(resolvedStatus?.outcome, "timeout");

    // 2) Explicit user deny
    const denyRes = await requestToolApproval({
      event: { toolCallId: "tc-deny", toolName: "bash", input: { command: "rm -rf build" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async () => "Deny this call"
        }
      },
      state: makeState(),
      config: { approval: { timeoutMs: 5000 }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "high", reason: "destructive rm", approval: true },
      decision: { toolCallId: "tc-deny", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });
    assert.equal(denyRes.approved, false);
    assert.equal(denyRes.outcome, "denied");
    assert.match(denyRes.block.reason, /denied by user/i);

    // 3) Cancelled by signal / null selection
    const controller = new AbortController();
    const cancelStatuses = [];
    const cancelPromise = requestToolApproval({
      event: { toolCallId: "tc-cancel", toolName: "write", input: { path: "notes.md" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        signal: controller.signal,
        ui: {
          notify: () => {},
          setStatus: (k, v) => cancelStatuses.push({ k, v }),
          select: (_title, _opts, { signal }) =>
            new Promise((resolve) => {
              signal?.addEventListener("abort", () => resolve(undefined), { once: true });
            })
        }
      },
      state: makeState(),
      config: { approval: { timeoutMs: 0 }, traceDir: ".pi/runtime" }, // 0 = no timeout
      projectRoot: ws,
      classification: { risk: "medium", reason: "write file", approval: true },
      decision: { toolCallId: "tc-cancel", toolName: "write" },
      trace: () => {},
      updateStatus: () => {}
    });
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.approved, false);
    assert.equal(cancelRes.outcome, "cancelled");
    assert.match(cancelRes.block.reason, /cancelled/i);

    // Confirm request event advertised timeoutMs: 0 when configured to 0
    const reqEv = cancelStatuses
      .map((s) => parseStructuredApprovalStatus(s.k, s.v))
      .find((ev) => ev?.kind === "approval.request");
    assert.equal(reqEv?.timeoutMs, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("A9: deriveApprovalRuleSignature, session memory auto-allow, and /approval-rules CLI", async () => {
  const sigGit1 = deriveApprovalRuleSignature("bash", { command: "git push origin feat-a" });
  const sigGit2 = deriveApprovalRuleSignature("bash", { command: "git -C /tmp/repo push origin feat-b" });
  assert.equal(sigGit1, "bash:git push");
  assert.equal(sigGit2, "bash:git push");

  assert.equal(
    deriveApprovalRuleSignature("bash", { command: "npm run test -- --watch" }),
    "bash:npm run test"
  );
  assert.equal(
    deriveApprovalRuleSignature("write", { path: "desktop/src/main/foo.ts" }),
    "write:desktop/src/main"
  );
  assert.equal(
    deriveApprovalRuleSignature("mcp__github__create_issue", { owner: "acme", repo: "app" }),
    "mcp__github__create_issue:acme/app"
  );

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-session-"));
  try {
    const state = makeState();
    let promptCount = 0;

    // 1st call: user clicks "Approve for this session"
    const res1 = await requestToolApproval({
      event: { toolCallId: "tc-s1", toolName: "bash", input: { command: "git push origin branch-1" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async () => "Approve for this session (remember rule)"
        }
      },
      state,
      config: { approval: { timeoutMs: 5000 }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "high", reason: "git push requires approval", approval: true },
      decision: { toolCallId: "tc-s1", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });
    assert.equal(res1.approved, true);
    assert.equal(res1.sessionRuleApproved, true);
    assert.equal(listSessionApprovalRules(state).length, 1);

    // 2nd call with same normalized signature auto-approves without UI select!
    const res2 = await requestToolApproval({
      event: { toolCallId: "tc-s2", toolName: "bash", input: { command: "git push origin branch-2" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async () => {
            promptCount += 1;
            return "Deny this call";
          }
        }
      },
      state,
      config: { approval: { timeoutMs: 5000 }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "high", reason: "git push requires approval", approval: true },
      decision: { toolCallId: "tc-s2", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });
    assert.equal(res2.approved, true);
    assert.equal(promptCount, 0);
    assert.ok(matchesSessionApprovalRule(state, "bash:git push"));

    // /approval-rules command list & revoke
    const commands = new Map();
    const notices = [];
    registerApprovalRulesCommand(
      {
        registerCommand: (name, def) => commands.set(name, def)
      },
      { getState: () => state, trace: () => {}, updateStatus: () => {} }
    );
    const cmdDef = commands.get("approval-rules");
    assert.ok(cmdDef);

    const mockCmdCtx = {
      hasUI: true,
      ui: { notify: (msg) => notices.push(msg) }
    };
    await cmdDef.handler("list", mockCmdCtx);
    assert.match(notices.at(-1), /bash:git push/);

    await cmdDef.handler("revoke 1", mockCmdCtx);
    assert.equal(listSessionApprovalRules(state).length, 0);

    addSessionApprovalRule(state, { signature: "write:src", toolName: "write" });
    assert.equal(listSessionApprovalRules(state).length, 1);
    revokeSessionApprovalRule(state, "write:src");
    assert.equal(listSessionApprovalRules(state).length, 0);
    // 手工构造重复签名的异常列表，revokeSessionApprovalRule 应全部清除，并支持 "*" 通配清空
    state.sessionApprovalRules.push(
      { id: "sar-dup-1", signature: "bash:git push", toolName: "bash" },
      { id: "sar-dup-2", signature: "bash:git push", toolName: "bash" }
    );
    assert.equal(revokeSessionApprovalRule(state, "bash:git push"), true);
    assert.equal(listSessionApprovalRules(state).length, 0);
    addSessionApprovalRule(state, { signature: "edit:src", toolName: "edit" });
    assert.equal(revokeSessionApprovalRule(state, "*"), true);
    assert.equal(listSessionApprovalRules(state).length, 0);
    addSessionApprovalRule(state, { signature: "edit:src", toolName: "edit" });
    assert.equal(clearSessionApprovalRules(state), 1);
    assert.equal(listSessionApprovalRules(state).length, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("A10: real risk labels, MCP redacted summary, structured metadata & deferred highRiskCallsThisTurn", async () => {
  assert.equal(formatRiskLabel("low"), "Low-risk");
  assert.equal(formatRiskLabel("medium"), "Medium-risk");
  assert.equal(formatRiskLabel("high"), "High-risk");
  assert.equal(formatRiskLabel("blocked"), "Blocked");

  const secret = "Bearer secret_live_token_987654";
  const mcpSummary = formatMcpToolSummary("mcp__slack__post_message", {
    channel: "#ops",
    apiKey: "should-be-hidden",
    text: `auth header ${secret}`
  });
  assert.match(mcpSummary, /mcp__slack__post_message\(/);
  assert.match(mcpSummary, /apiKey=\[REDACTED\]/);
  assert.equal(mcpSummary.includes("should-be-hidden"), false);
  assert.equal(mcpSummary.includes("secret_live_token_987654"), false);
  assert.equal(formatApprovalSummary("mcp__db__query", { sql: "SELECT 1", token: "abc123" }).includes("abc123"), false);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-a10-"));
  try {
    const seenTitles = [];
    const seenEvents = [];
    const state = makeState();
    await requestToolApproval({
      event: {
        toolCallId: "tc-med-1",
        toolName: "mcp__github__list_prs",
        input: { owner: "acme", token: "ghp_1234567890abcdef1234" }
      },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: (k, v) => {
            const parsed = parseStructuredApprovalStatus(k, v);
            if (parsed?.kind === "approval.request") seenEvents.push(parsed);
          },
          select: async (title) => {
            seenTitles.push(title);
            return "Approve this call";
          }
        }
      },
      state,
      config: { approval: { timeoutMs: 5000 }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: {
        risk: "medium",
        reason: "External MCP call requires confirmation",
        ruleId: "connector:mcp-ask",
        allowHint: "Set connector policy to allow in Settings",
        approval: true
      },
      decision: { toolCallId: "tc-med-1", toolName: "mcp__github__list_prs" },
      trace: () => {},
      updateStatus: () => {}
    });

    assert.match(seenTitles[0], /Medium-risk mcp__github__list_prs action/);
    assert.equal(seenTitles[0].includes("High-risk"), false);
    assert.equal(seenEvents[0].risk, "medium");
    assert.equal(seenEvents[0].ruleId, "connector:mcp-ask");
    assert.equal(seenEvents[0].allowHint, "Set connector policy to allow in Settings");
    assert.equal(seenEvents[0].sessionSignature, "mcp__github__list_prs:*");
    assert.equal(seenEvents[0].summary.includes("ghp_1234567890abcdef1234"), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // Deferred highRiskCallsThisTurn budget test
  const budgetState = makeState({ highRiskCallsThisTurn: 0, toolCallsThisTurn: 0 });
  const budgetCfg = {
    limits: { maxToolCallsPerTurn: 10, maxHighRiskCallsPerTurn: 1 }
  };
  const limit1 = checkTurnToolLimits(
    budgetState,
    budgetCfg,
    { risk: "high" },
    { deferHighRiskCount: true }
  );
  assert.equal(limit1, null);
  assert.equal(budgetState.highRiskCallsThisTurn, 0, "denied/pending high-risk must not consume quota before approval");

  // Second high-risk attempt after 1st was denied/timed out should still NOT be blocked
  const limit2 = checkTurnToolLimits(
    budgetState,
    budgetCfg,
    { risk: "high" },
    { deferHighRiskCount: true }
  );
  assert.equal(limit2, null);

  // Once approved & committed, quota increments to 1, and next check hits limit!
  commitHighRiskToolCall(budgetState, { risk: "high" });
  assert.equal(budgetState.highRiskCallsThisTurn, 1);
  const limit3 = checkTurnToolLimits(
    budgetState,
    budgetCfg,
    { risk: "high" },
    { deferHighRiskCount: true }
  );
  assert.match(String(limit3), /high-risk tool-call limit exceeded/i);
});

test("A9: requestToolApproval 超时触发 abort 后若 select 异步 reject 不得产生 UnhandledPromiseRejection", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-reject-"));
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const res = await requestToolApproval({
      event: { toolCallId: "tc-abort-rej", toolName: "bash", input: { command: "curl https://example.com" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: (_title, _opts, opts) =>
            new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener("abort", () => {
                setTimeout(() => reject(new Error("dialog aborted asynchronously")), 10);
              });
            })
        }
      },
      state: makeState(),
      config: { approval: { timeoutMs: 25 }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "high", reason: "outbound curl", approval: true },
      decision: { toolCallId: "tc-abort-rej", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });
    assert.equal(res.approved, false);
    assert.equal(res.outcome, "timeout");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandledCount, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("file approvals isolate concurrent calls and old decisions sharing the same tool ID", async (t) => {
  const queue = await import("../src/approval-queue.mjs");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-isolation-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const traceDir = ".equaxis/runtime";
  const toolCallId = "same-call";
  queue.writeApprovalDecision(ws, traceDir, toolCallId, "approve");
  const request = (name) => requestToolApproval({
    event: { toolCallId, toolName: "write", input: { path: name } },
    ctx: { cwd: ws, hasUI: false },
    state: makeState(),
    config: { traceDir, approval: { webQueue: { enabled: true, timeoutMs: 2000 } } },
    projectRoot: ws,
    classification: { risk: "medium", reason: name, approval: true },
    decision: { toolCallId, toolName: "write" },
    trace: () => {},
    updateStatus: () => {}
  });
  const first = request("first.txt");
  const second = request("second.txt");
  const pending = queue.listPendingApprovals(ws, traceDir);
  assert.equal(pending.length, 2);
  assert.ok(pending.every(item => item.toolCallId === toolCallId && item.requestId !== toolCallId));
  const a = pending.find(item => item.reason === "first.txt");
  const b = pending.find(item => item.reason === "second.txt");
  assert.notEqual(a.requestId, b.requestId);
  queue.writeApprovalDecision(ws, traceDir, b.requestId, "approve");
  assert.equal((await second).approved, true);
  assert.equal(queue.listPendingApprovals(ws, traceDir)[0].requestId, a.requestId);
  queue.writeApprovalDecision(ws, traceDir, a.requestId, "deny");
  assert.equal((await first).approved, false);
  assert.equal(queue.listPendingApprovals(ws, traceDir).length, 0);
});

test("approval-queue 保留 risk 且 requestToolApproval 中止/取消时自动收口不留孤儿请求", async () => {
  const queueMod = await import(
    pathToFileURL(path.join(repoRoot, "src", "approval-queue.mjs")).href
  );
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-orphan-"));
  try {
    queueMod.writeApprovalRequest(ws, ".pi/runtime", {
      requestId: "req-risk-med",
      toolName: "bash",
      summary: "node src/slow-task.mjs 15",
      reason: "not in safe allowlist",
      risk: "medium"
    });
    const pendingBefore = queueMod.listPendingApprovals(ws, ".pi/runtime");
    assert.equal(pendingBefore.length, 1);
    assert.equal(pendingBefore[0].risk, "medium");

    // 1) select 期间外部 AbortSignal 取消时，webQueue 请求必须自动写入 deny 决策并清空待审批列表
    const approvalIds = new Map();
    const recordStatus = (key, value) => {
      const evt = parseStructuredApprovalStatus(key, value);
      if (evt?.kind === "approval.request") {
        assert.notEqual(evt.approvalId, evt.toolCallId);
        approvalIds.set(evt.toolCallId, evt.approvalId);
      } else if (evt?.kind === "approval.resolved") {
        assert.equal(approvalIds.get(evt.toolCallId), evt.approvalId);
      }
    };
    const abortCtrl = new AbortController();
    const cancelRes = await requestToolApproval({
      event: { toolCallId: "tc-cancel-queue", toolName: "bash", input: { command: "node src/slow-task.mjs 15" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        signal: abortCtrl.signal,
        ui: {
          notify: () => {},
          setStatus: recordStatus,
          select: (_title, _opts, opts) =>
            new Promise((resolve) => {
              opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
              setTimeout(() => abortCtrl.abort(), 15);
            })
        }
      },
      state: makeState(),
      config: { approval: { timeoutMs: 5000, webQueue: { enabled: true } }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "medium", reason: "not in allowlist", approval: true },
      decision: { toolCallId: "tc-cancel-queue", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });
    assert.equal(cancelRes.approved, false);
    assert.equal(cancelRes.outcome, "cancelled");
    assert.equal(
      queueMod.readApprovalDecision(ws, ".pi/runtime", approvalIds.get("tc-cancel-queue"))?.decision,
      "deny"
    );

    // 2) select 抛出异常时同样必须捕获收口、安全复位 phase，绝不穿透未捕获异常或遗留孤儿请求文件
    const throwState = makeState();
    const throwTraces = [];
    const throwRes = await requestToolApproval({
      event: { toolCallId: "tc-throw-queue", toolName: "bash", input: { command: "echo hi" } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: recordStatus,
          select: async () => {
            throw new Error("ui disconnected");
          }
        }
      },
      state: throwState,
      config: { approval: { timeoutMs: 5000, webQueue: { enabled: true } }, traceDir: ".pi/runtime" },
      projectRoot: ws,
      classification: { risk: "medium", reason: "needs confirmation", approval: true },
      decision: { toolCallId: "tc-throw-queue", toolName: "bash" },
      trace: (_ctx, ev, data) => throwTraces.push({ ev, data }),
      updateStatus: () => {}
    });
    assert.equal(throwRes.approved, false);
    assert.equal(throwRes.outcome, "cancelled");
    assert.equal(throwRes.block?.block, true);
    assert.notEqual(throwState.phase, "awaiting_approval");
    assert.equal(throwState.phase, "planning");
    assert.ok(throwTraces.some((item) => item.ev === "approval_cancelled"));
    assert.equal(
      queueMod.readApprovalDecision(ws, ".pi/runtime", approvalIds.get("tc-throw-queue"))?.decision,
      "deny"
    );
    const remainingPending = queueMod.listPendingApprovals(ws, ".pi/runtime");
    assert.deepEqual(
      remainingPending.map((item) => item.requestId),
      ["req-risk-med"]
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("P1-17 & P1-18: batchApprovedTurn 无幻影落盘、webQueue.timeoutMs 生效、multi_edit 签名防提权与 denyRephrase 单轮上限", async (t) => {
  const queueMod = await import(
    pathToFileURL(path.join(repoRoot, "src", "approval-queue.mjs")).href
  );
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-p117-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  // 1) webQueue.timeoutMs 在 preferWebQueue=true 时优先于默认 approval.timeoutMs
  assert.equal(
    resolveApprovalTimeoutMs(
      { approval: { timeoutMs: 120_000, webQueue: { enabled: true, timeoutMs: 30_000 } } },
      { preferWebQueue: true }
    ),
    30_000
  );
  assert.equal(
    resolveApprovalTimeoutMs(
      { approval: { timeoutMs: 120_000, webQueue: { enabled: true, timeoutMs: 30_000 } } },
      { preferWebQueue: false }
    ),
    120_000
  );

  // 2) deriveApprovalRuleSignature: multi_edit 不得返回通配 "multi_edit:*"，且 write/edit 路径先归一化防 .. 伪造
  const sigMulti1 = deriveApprovalRuleSignature("multi_edit", {
    files: [{ path: "tests/a.test.mjs" }, { path: "src/app.mjs" }]
  });
  const sigMulti2 = deriveApprovalRuleSignature("multi_edit", {
    files: [{ path: "./src/sub/../app.mjs" }, { path: "tests\\b.test.mjs" }]
  });
  assert.equal(sigMulti1, "multi_edit:src,tests");
  assert.equal(sigMulti2, "multi_edit:src,tests");
  assert.notEqual(sigMulti1, "multi_edit:*");
  assert.equal(deriveApprovalRuleSignature("multi_edit", { files: [] }), "multi_edit:<empty>");
  assert.equal(
    deriveApprovalRuleSignature("write", { path: "desktop/src/main/sub/../foo.ts" }),
    "write:desktop/src/main"
  );
  assert.equal(
    deriveApprovalRuleSignature("edit", { path: "desktop/src/main/../../../../outside/secret.ts" }),
    "edit:../outside"
  );

  // 3) batchApprovedTurn 快路径必须在切态与 webQueue 落盘之前放行，杜绝幻影请求文件
  const batchState = makeState({ batchApprovedTurn: true, phase: "planning" });
  const batchTraces = [];
  const batchRes = await requestToolApproval({
    event: { toolCallId: "tc-batch-fast", toolName: "bash", input: { command: "rm -rf dist" } },
    ctx: { cwd: ws, hasUI: false },
    state: batchState,
    config: { traceDir: ".pi/runtime", approval: { batchPerTurn: true, webQueue: { enabled: true, timeoutMs: 5000 } } },
    projectRoot: ws,
    classification: { risk: "high", reason: "rm", approval: true },
    decision: { toolCallId: "tc-batch-fast", toolName: "bash" },
    trace: (_ctx, ev, data) => batchTraces.push({ ev, data }),
    updateStatus: () => {}
  });
  assert.equal(batchRes.approved, true);
  assert.equal(batchRes.batchApproved, true);
  assert.equal(batchTraces.some((e) => e.ev === "approval_requested"), false);
  assert.equal(queueMod.listPendingApprovals(ws, ".pi/runtime").length, 0);
  assert.equal(queueMod.listApprovalHistory(ws, ".pi/runtime").length, 0);

  // 4) denyRephrase 单轮最大重审次数上限，阻止无限弹窗循环
  const rephraseState = makeState();
  const seenOptions = [];
  let selectCalls = 0;
  const rephraseCfg = {
    traceDir: ".pi/runtime",
    approval: { timeoutMs: 5000, denyRephrase: true, maxDenyRephrasePerTurn: 2, webQueue: { enabled: false } }
  };
  const callRephrase = (id) =>
    requestToolApproval({
      event: { toolCallId: id, toolName: "bash", input: { command: `rm -rf tmp-${id}` } },
      ctx: {
        cwd: ws,
        hasUI: true,
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_title, options) => {
            selectCalls += 1;
            seenOptions.push([...options]);
            return "Deny and rephrase this call";
          }
        }
      },
      state: rephraseState,
      config: rephraseCfg,
      projectRoot: ws,
      classification: { risk: "high", reason: "destructive", approval: true },
      decision: { toolCallId: id, toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });

  const rp1 = await callRephrase("rp-1");
  const rp2 = await callRephrase("rp-2");
  const rp3 = await callRephrase("rp-3");
  const rp4 = await callRephrase("rp-4");

  assert.equal(rp1.rephrase, true);
  assert.equal(rp2.rephrase, true);
  assert.equal(seenOptions[0].includes("Deny and rephrase this call"), true);
  assert.equal(seenOptions[1].includes("Deny and rephrase this call"), true);
  assert.equal(seenOptions[2].includes("Deny and rephrase this call"), false, "after maxDenyRephrasePerTurn, rephrase option must be withheld");
  assert.equal(rp3.approved, false);
  assert.equal(Boolean(rp3.rephrase), false);
  assert.match(rp3.block.reason, /rephrase limit/i);
  assert.equal(rp4.approved, false);
  assert.match(rp4.block.reason, /rephrase limit/i);
  assert.equal(selectCalls, 3, "4th call after exhausted rephrase cap must auto-block without opening another popup");
});

test("EQUAXIS_NONINTERACTIVE=1 fails closed immediately without UI instead of blocking on webQueue timeout", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-noninteractive-"));
  const prevNonInteractive = process.env.EQUAXIS_NONINTERACTIVE;
  process.env.EQUAXIS_NONINTERACTIVE = "1";
  t.after(() => {
    if (prevNonInteractive === undefined) delete process.env.EQUAXIS_NONINTERACTIVE;
    else process.env.EQUAXIS_NONINTERACTIVE = prevNonInteractive;
    fs.rmSync(ws, { recursive: true, force: true });
  });

  const started = Date.now();
  const res = await requestToolApproval({
    event: { toolCallId: "ni-1", toolName: "bash", input: { command: "rm -rf probe.tmp" } },
    ctx: { cwd: ws, hasUI: false },
    state: makeState(),
    config: { traceDir: ".pi/runtime", approval: { timeoutMs: 60000, webQueue: { enabled: true, timeoutMs: 60000 } } },
    projectRoot: ws,
    classification: { risk: "high", reason: "destructive", approval: true },
    decision: { toolCallId: "ni-1", toolName: "bash" },
    trace: () => {},
    updateStatus: () => {}
  });
  const elapsed = Date.now() - started;

  assert.equal(res.approved, false);
  assert.match(res.block?.reason || "", /non-interactive/i);
  assert.ok(elapsed < 1000, `expected immediate fail-closed without waiting webQueue timeout, took ${elapsed}ms`);
});
