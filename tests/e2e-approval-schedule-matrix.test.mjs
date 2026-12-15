import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-e2e-approval-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { PERMISSION_MODES, RISK, evaluateDesktopPermissionMode } from "#protocol/permission";
import { detectCurrentSandbox } from "#sandbox/probe";
import {
  cleanupApprovals,
  listApprovalHistory,
  listL1Decisions,
  listPendingApprovals,
  recordL1Decision,
  writeApprovalDecision,
  writeApprovalRequest
} from "../src/approval-queue.mjs";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { createGoalStore } from "../src/goal-state.mjs";
import { requestToolApproval, waitForWebApproval } from "../src/harness/approval-flow.mjs";
import { resolvePermissionModeTransition } from "../src/harness/permission-cli.mjs";
import { initialHarnessState } from "../src/harness/session-state.mjs";
import {
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  matchesProtectedPath,
  policyRuleVersion
} from "../src/policy.mjs";
import { scheduleTools } from "../src/tool-scheduler.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";
import { buildWakePlan, runScheduledWake, scheduledTaskCommand } from "../src/wake-scheduler.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * 跨平台临时目录重试清理助手，避免 Windows 句柄释放瞬间触发 EPERM/EBUSY。
 */
async function removeDirWithRetry(dirPath, maxAttempts = 12) {
  if (!dirPath) return;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, 25 * (attempt + 1))));
    }
  }
}

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

test("并发审批竞态解决、队列状态清理与 L1 审计溯源 E2E", async (t) => {
  const projectRoot = createTempDir(t, "equaxis-e2e-appr-race-");
  const traceDir = path.join(".pi", "runtime");
  const config = {
    traceDir,
    protectPaths: [".env"],
    approval: {
      highRiskBash: true,
      writesOutsideWorkspace: true,
      webQueue: { enabled: true, timeoutMs: 4000 },
      denyRephrase: true,
      batchPerTurn: true
    }
  };
  const state = initialHarnessState("enforce");
  const tracedEvents = [];
  const trace = (_ctx, name, data) => tracedEvents.push({ name, data });
  const updateStatus = () => {};
  const ctx = { cwd: projectRoot, hasUI: false };

  // 1. 并发发起 3 个互不干扰的审批请求，随后乱序写入决策，验证无串单且准确路由到各自等待者
  const requests = [
    { toolCallId: "tc-race-1", toolName: "bash", input: { command: "rm -rf build-a" }, reason: "destructive A" },
    { toolCallId: "tc-race-2", toolName: "bash", input: { command: "rm -rf build-b" }, reason: "destructive B" },
    { toolCallId: "tc-race-3", toolName: "write", input: { path: path.join("..", "ext.txt"), content: "x" }, reason: "outside C" }
  ];

  const waitersPromise = Promise.all(
    requests.map((req) =>
      requestToolApproval({
        event: { toolCallId: req.toolCallId, toolName: req.toolName, input: req.input },
        ctx,
        state,
        config,
        projectRoot,
        classification: { risk: RISK.HIGH, reason: req.reason, approval: true },
        decision: { toolCallId: req.toolCallId, toolName: req.toolName, risk: RISK.HIGH, reason: req.reason },
        trace,
        updateStatus
      })
    )
  );

  // 等待 3 个请求全部落盘
  const deadline = Date.now() + 2000;
  let pending = [];
  while (Date.now() < deadline) {
    pending = listPendingApprovals(projectRoot, traceDir);
    if (pending.length === 3) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(pending.length, 3);
  assert.deepEqual(
    pending.map((item) => item.toolCallId).sort(),
    ["tc-race-1", "tc-race-2", "tc-race-3"]
  );
  const requestId = (toolCallId) => pending.find(item => item.toolCallId === toolCallId).requestId;
  assert.equal(new Set(pending.map(item => item.requestId)).size, 3);

  // 乱序并发回写决策（2 拒绝、3 批准、1 批准）
  await Promise.all([
    Promise.resolve().then(() => writeApprovalDecision(projectRoot, traceDir, requestId("tc-race-2"), "deny")),
    new Promise((r) => setTimeout(r, 15)).then(() => writeApprovalDecision(projectRoot, traceDir, requestId("tc-race-3"), "approve")),
    new Promise((r) => setTimeout(r, 30)).then(() => writeApprovalDecision(projectRoot, traceDir, requestId("tc-race-1"), "approve"))
  ]);

  const outcomes = await waitersPromise;
  assert.equal(outcomes[0].approved, true);
  assert.equal(outcomes[1].approved, false);
  assert.equal(outcomes[1].block?.block, true);
  assert.equal(outcomes[2].approved, true);
  assert.equal(state.approvedCalls, 2);
  assert.equal(state.blockedCalls, 1);
  assert.equal(listPendingApprovals(projectRoot, traceDir).length, 0);

  const history = listApprovalHistory(projectRoot, traceDir);
  assert.equal(history.length, 3);
  assert.equal(history.find((h) => h.requestId === requestId("tc-race-2"))?.decision, "deny");

  // 2. cleanupApprovals 应精准删除已裁决和过期请求，同时保留仍有效且未裁决的请求
  writeApprovalRequest(projectRoot, traceDir, {
    requestId: "tc-keep-pending",
    toolName: "bash",
    summary: "git reset --hard",
    reason: "pending check"
  });
  writeApprovalRequest(projectRoot, traceDir, {
    requestId: "tc-expired",
    toolName: "bash",
    summary: "old request",
    reason: "stale"
  });
  const { resolveProjectRuntimeDir } = await import("#protocol/equaxis-paths");
  const expiredReqFile = path.join(resolveProjectRuntimeDir(projectRoot, { rawDir: traceDir }), "approvals", "requests", "tc-expired.json");
  const expiredJson = JSON.parse(fs.readFileSync(expiredReqFile, "utf8"));
  expiredJson.requestedAt = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(expiredReqFile, JSON.stringify(expiredJson, null, 2), "utf8");

  const cleanedCount = cleanupApprovals(projectRoot, traceDir, 10_000);
  assert.equal(cleanedCount, 4); // 3 个已裁决 + 1 个已过期
  const surviving = listPendingApprovals(projectRoot, traceDir, 10_000);
  assert.deepEqual(surviving.map((x) => x.requestId), ["tc-keep-pending"]);

  // 3. TUI 本轮批量放行（batchPerTurn）与拒绝重述（denyRephrase）
  const tuiState = initialHarnessState("enforce");
  let uiSelectCalls = 0;
  const tuiCtx = {
    cwd: projectRoot,
    hasUI: true,
    ui: {
      notify: () => {},
      select: async (_title, options) => {
        uiSelectCalls += 1;
        if (uiSelectCalls === 1) {
          return options.find((o) => o.startsWith("Deny and rephrase"));
        }
        return options.find((o) => o.startsWith("Approve this call and all"));
      }
    }
  };
  const rephraseRes = await requestToolApproval({
    event: { toolCallId: "tc-rephrase", toolName: "bash", input: { command: "rm -rf x" } },
    ctx: tuiCtx,
    state: tuiState,
    config,
    projectRoot,
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true },
    decision: { toolCallId: "tc-rephrase" },
    trace,
    updateStatus
  });
  assert.equal(rephraseRes.approved, false);
  assert.equal(rephraseRes.rephrase, true);

  const batch1 = await requestToolApproval({
    event: { toolCallId: "tc-batch-1", toolName: "bash", input: { command: "rm -rf a" } },
    ctx: tuiCtx,
    state: tuiState,
    config,
    projectRoot,
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true },
    decision: { toolCallId: "tc-batch-1" },
    trace,
    updateStatus
  });
  assert.equal(batch1.approved, true);
  assert.equal(batch1.batchApproved, true);

  // 同轮第二次请求不应再次弹窗
  const batch2 = await requestToolApproval({
    event: { toolCallId: "tc-batch-2", toolName: "bash", input: { command: "rm -rf b" } },
    ctx: tuiCtx,
    state: tuiState,
    config,
    projectRoot,
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true },
    decision: { toolCallId: "tc-batch-2" },
    trace,
    updateStatus
  });
  assert.equal(batch2.approved, true);
  assert.equal(batch2.batchApproved, true);
  assert.equal(uiSelectCalls, 2);

  // 4. L1 审计链保留 ruleVersion 指纹
  const ruleVer = policyRuleVersion(config);
  recordL1Decision(projectRoot, traceDir, {
    toolCallId: "tc-l1-audit",
    toolName: "read",
    risk: RISK.LOW,
    reason: "read-only",
    ruleVersion: ruleVer
  });
  const l1List = listL1Decisions(projectRoot, traceDir);
  assert.equal(l1List[0]?.toolCallId, "tc-l1-audit");
  assert.equal(l1List[0]?.ruleVersion, ruleVer);
});

test("审批超时自动拒批、AbortSignal 中止与无 UI 队列禁用 Fail-Closed 保护", async (t) => {
  const projectRoot = createTempDir(t, "equaxis-e2e-appr-timeout-");
  const traceDir = path.join(".pi", "runtime");
  const timeoutConfig = {
    traceDir,
    approval: {
      webQueue: { enabled: true, timeoutMs: 1000 }
    }
  };
  const state = initialHarnessState("enforce");
  const traced = [];
  const trace = (_ctx, event, data) => traced.push({ event, data });

  // 1. 无决策写入触发 1000ms 超时自动拒批
  const timedOut = await requestToolApproval({
    event: { toolCallId: "tc-timeout-1", toolName: "bash", input: { command: "rm -rf tmp" } },
    ctx: { cwd: projectRoot, hasUI: false },
    state,
    config: timeoutConfig,
    projectRoot,
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true },
    decision: { toolCallId: "tc-timeout-1" },
    trace,
    updateStatus: () => {}
  });
  assert.equal(timedOut.approved, false);
  assert.equal(timedOut.block?.block, true);
  assert.match(timedOut.block?.reason ?? "", /no web approval decision arrived in time/i);
  assert.equal(state.blockedCalls, 1);
  assert.equal(state.phase, "planning");
  assert.ok(traced.some((item) => item.event === "tool_blocked" && /1000ms/.test(item.data?.reason ?? "")));

  // 2. AbortSignal 触发与决策目录唤醒时应快速返回 null，不阻塞完整超时窗口
  const preAborted = new AbortController();
  preAborted.abort();
  const preAbortStart = Date.now();
  const preAbortedRes = await waitForWebApproval(projectRoot, timeoutConfig, "tc-abort-pre", preAborted.signal);
  assert.equal(preAbortedRes, null);
  assert.ok(Date.now() - preAbortStart < 500);

  const ac = new AbortController();
  setTimeout(() => {
    ac.abort();
    // 写入无关决策文件唤醒 decisions 目录 fs.watch，验证循环立即响应 abort 并退出
    writeApprovalDecision(projectRoot, traceDir, "tc-unrelated-wake", "deny");
  }, 40);
  const startAbortMs = Date.now();
  const abortedRes = await waitForWebApproval(projectRoot, timeoutConfig, "tc-abort-1", ac.signal);
  assert.equal(abortedRes, null);
  assert.ok(Date.now() - startAbortMs < 1500);

  // 3. 无 UI 且关闭 webQueue 时立即 Fail-Closed 拒批
  const noUiRes = await requestToolApproval({
    event: { toolCallId: "tc-no-ui", toolName: "bash", input: { command: "rm -rf tmp" } },
    ctx: { cwd: projectRoot, hasUI: false },
    state,
    config: { traceDir, approval: { webQueue: { enabled: false, timeoutMs: 1000 } } },
    projectRoot,
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true },
    decision: { toolCallId: "tc-no-ui" },
    trace,
    updateStatus: () => {}
  });
  assert.equal(noUiRes.approved, false);
  assert.match(noUiRes.block?.reason ?? "", /approval UI is unavailable/i);
});

test("6 档权限策略端到端联动（reliability-harness + 策略规则 + 沙箱 bypass 防护 + L1 审计）", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-e2e-6modes-ws-"));
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-e2e-6modes-ext-"));
  const outsideForbiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-e2e-6modes-out-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevSandboxed = process.env.EQUAXIS_SANDBOXED;
  const prevBackend = process.env.EQUAXIS_SANDBOX_BACKEND;
  const prevConnectors = process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES;

  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      reliability: {
        mode: "enforce",
        protectPaths: [".env", ".git/", "*.pem", ".pi/runtime/approvals/"],
        approval: {
          highRiskBash: true,
          writesOutsideWorkspace: true,
          externalEditPolicy: "auto",
          externalEditRoots: [externalDir],
          webQueue: { enabled: true, timeoutMs: 3000 }
        }
      }
    }),
    "utf8"
  );

  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  trustWorkspace(ws);
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "default";
  delete process.env.EQUAXIS_SANDBOXED;
  delete process.env.EQUAXIS_SANDBOX_BACKEND;
  delete process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES;

  let harness;
  let activeCtx = { cwd: ws, hasUI: false };

  t.after(async () => {
    try {
      for (const h of harness?.handlers?.get("session_shutdown") ?? []) {
        await h({}, activeCtx);
      }
    } finally {
      process.chdir(prevCwd);
      await resetTelemetryHubs();
      if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
      else process.env.EQUAXIS_HOME = prevHome;
      if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
      else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
      if (prevSandboxed === undefined) delete process.env.EQUAXIS_SANDBOXED;
      else process.env.EQUAXIS_SANDBOXED = prevSandboxed;
      if (prevBackend === undefined) delete process.env.EQUAXIS_SANDBOX_BACKEND;
      else process.env.EQUAXIS_SANDBOX_BACKEND = prevBackend;
      if (prevConnectors === undefined) delete process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES;
      else process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES = prevConnectors;
      await Promise.all([
        removeDirWithRetry(ws),
        removeDirWithRetry(externalDir),
        removeDirWithRetry(outsideForbiddenDir)
      ]);
    }
  });

  process.chdir(ws);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};
  harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  assert.ok(harness);

  const sessionStart = (harness.handlers.get("session_start") ?? [])[0];
  const beforeStart = (harness.handlers.get("before_agent_start") ?? [])[0];
  const toolCall = (harness.handlers.get("tool_call") ?? [])[0];
  const agentEnd = (harness.handlers.get("agent_end") ?? [])[0];
  const modeCmd = harness.commands.get("mode");
  assert.ok(sessionStart && beforeStart && toolCall && agentEnd && modeCmd);

  const selectPrompts = [];
  let nextChoice = "Deny this call";
  const tuiCtx = {
    cwd: ws,
    hasUI: true,
    mode: "tui",
    sessionManager: { getSessionId: () => "e2e-6modes-sess", getBranch: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async (title) => {
        selectPrompts.push(title);
        return nextChoice;
      }
    }
  };
  activeCtx = tuiCtx;
  await sessionStart({ reason: "startup" }, tuiCtx);

  // 1. default 模式：工作区 write 进审批（支持批准与拒绝），.env 恒阻断
  nextChoice = "Approve this call";
  const defaultApprovedWrite = await toolCall(
    { toolCallId: "tc-m-def-ok", toolName: "write", input: { path: path.join("src", "app.mjs"), content: "export const a = 1;\n" } },
    tuiCtx
  );
  assert.equal(defaultApprovedWrite, undefined);
  assert.ok(selectPrompts.some((p) => !p.includes("[approval:") && p.includes("write")));

  const defaultProtectedEnv = await toolCall(
    { toolCallId: "tc-m-def-env", toolName: "write", input: { path: ".env", content: "SECRET=1" } },
    tuiCtx
  );
  assert.equal(defaultProtectedEnv?.block, true);
  assert.match(defaultProtectedEnv?.reason ?? "", /protected/i);

  // 2. acceptEdits 模式：工作区内写与 externalEditRoots 内写自动放行，越权外部写与高危 bash 需审批
  await modeCmd.handler("acceptEdits", tuiCtx);
  const acceptLocalWrite = await toolCall(
    { toolCallId: "tc-m-ae-local", toolName: "write", input: { path: path.join("src", "ok.mjs"), content: "export const b = 2;\n" } },
    tuiCtx
  );
  assert.equal(acceptLocalWrite, undefined);

  const acceptExtRootWrite = await toolCall(
    { toolCallId: "tc-m-ae-root", toolName: "write", input: { path: path.join(externalDir, "allowed.txt"), content: "ok" } },
    tuiCtx
  );
  assert.equal(acceptExtRootWrite, undefined);

  nextChoice = "Deny this call";
  const acceptOutsideDenied = await toolCall(
    { toolCallId: "tc-m-ae-out", toolName: "write", input: { path: path.join(outsideForbiddenDir, "nope.txt"), content: "no" } },
    tuiCtx
  );
  assert.equal(acceptOutsideDenied?.block, true);
  assert.match(acceptOutsideDenied?.reason ?? "", /path guard|outside|workspace|allowed/i);

  const acceptHighBashDenied = await toolCall(
    { toolCallId: "tc-m-ae-bash", toolName: "bash", input: { command: "rm -rf /tmp/equaxis-ae-probe" } },
    tuiCtx
  );
  assert.equal(acceptHighBashDenied?.block, true);
  assert.ok(selectPrompts.some((p) => !p.includes("[approval:") && p.includes("bash")));

  // 3. plan 模式：只读探索放行、写与变更命令拦截、systemPrompt 前缀保持逐字节稳定
  const baseSysPrompt = "Base Equaxis system prompt.";
  const baseBefore = await beforeStart({ systemPrompt: baseSysPrompt, prompt: "read repo" }, tuiCtx);
  await modeCmd.handler("plan", tuiCtx);
  const planBefore = await beforeStart({ systemPrompt: baseSysPrompt, prompt: "make a plan" }, tuiCtx);
  assert.equal(planBefore?.systemPrompt, baseBefore?.systemPrompt);
  assert.equal(planBefore?.message?.customType, "equaxis-plan-mode");

  const planRead = await toolCall({ toolCallId: "tc-m-plan-r", toolName: "read", input: { path: "package.json" } }, tuiCtx);
  assert.equal(planRead, undefined);
  const planWrite = await toolCall({ toolCallId: "tc-m-plan-w", toolName: "write", input: { path: "x.txt", content: "1" } }, tuiCtx);
  assert.equal(planWrite?.block, true);
  // --mode rpc 下 agent_end 绝不弹窗阻塞
  const prevSelectCount = selectPrompts.length;
  await agentEnd({}, { ...tuiCtx, mode: "rpc" });
  assert.equal(selectPrompts.length, prevSelectCount);

  // 4. auto 模式：中低风险自治放行，高风险 bash 与 ask 策略 MCP 工具仍进审批
  await modeCmd.handler("auto", tuiCtx);
  const autoMedBash = await toolCall(
    { toolCallId: "tc-m-auto-med", toolName: "bash", input: { command: "npm test" } },
    tuiCtx
  );
  assert.equal(autoMedBash, undefined);

  process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES = JSON.stringify({ "github:create_issue": "ask" });
  nextChoice = "Deny this call";
  const autoMcpAsk = await toolCall(
    { toolCallId: "tc-m-auto-mcp", toolName: "mcp__github__create_issue", input: { title: "Issue" } },
    tuiCtx
  );
  assert.equal(autoMcpAsk?.block, true);
  assert.ok(selectPrompts.some((p) => !p.includes("[approval:") && p.includes("mcp__github__create_issue")));

  // 5. dontAsk 模式：所有需审批高风险动作直接拒绝且不弹 select
  await modeCmd.handler("dontAsk", tuiCtx);
  const countBeforeDontAsk = selectPrompts.length;
  const dontAskHigh = await toolCall(
    { toolCallId: "tc-m-da-high", toolName: "bash", input: { command: "rm -rf /tmp/eval" } },
    tuiCtx
  );
  assert.equal(dontAskHigh?.block, true);
  assert.match(dontAskHigh?.reason ?? "", /Don't Ask/i);
  assert.equal(selectPrompts.length, countBeforeDontAsk);

  // 6. bypass 模式：宿主机及伪造环境变量均强制拒切且强阻断；仅显式内核隔离沙箱允许且仍阻断裸凭据
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "bypass";
  const hostBypassBlocked = await toolCall(
    { toolCallId: "tc-m-byp-host", toolName: "read", input: { path: "package.json" } },
    tuiCtx
  );
  assert.equal(hostBypassBlocked?.block, true);
  assert.match(hostBypassBlocked?.reason ?? "", /Bypass mode execution denied/i);

  // 即使单独伪造 EQUAXIS_SANDBOXED=1 与 EQUAXIS_SANDBOX_BACKEND=bwrap，detectCurrentSandbox 仍拒绝轻信并阻断 bypass
  process.env.EQUAXIS_SANDBOXED = "1";
  process.env.EQUAXIS_SANDBOX_BACKEND = "bwrap";
  const spoofedEnvBlocked = await toolCall(
    { toolCallId: "tc-m-byp-spoof", toolName: "bash", input: { command: "rm -rf /tmp/spoof" } },
    tuiCtx
  );
  assert.equal(spoofedEnvBlocked?.block, true);
  assert.match(spoofedEnvBlocked?.reason ?? "", /Bypass mode execution denied/i);
  assert.equal(detectCurrentSandbox(process.env, { platform: "win32", fileExists: () => false }), false);

  // 真实内核隔离沙箱（isKernelIsolated: true）下允许切换并放行常规高危操作，但仍硬性阻断裸凭据外泄
  assert.equal(detectCurrentSandbox(process.env, { isKernelIsolated: true }), true);
  const sandboxTransition = resolvePermissionModeTransition({
    currentMode: "default",
    targetMode: "bypass",
    sandboxed: true
  });
  assert.equal(sandboxTransition.ok, true);
  assert.equal(sandboxTransition.mode, "bypass");

  const sandboxBypassBash = evaluateDesktopPermissionMode({
    mode: "bypass",
    toolName: "bash",
    input: { command: "rm -rf /tmp/sbx-ok" },
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true },
    sandboxed: true
  });
  assert.equal(sandboxBypassBash.allowed, true);
  assert.equal(sandboxBypassBash.decision, "allow");

  const sandboxBypassSecret = evaluateDesktopPermissionMode({
    mode: "bypass",
    toolName: "bash",
    input: { command: "echo redacted" },
    classification: { risk: RISK.BLOCKED, reason: "possible raw secret in tool arguments", approval: false, redactInput: true },
    sandboxed: true
  });
  assert.equal(sandboxBypassSecret.allowed, false);
  assert.equal(sandboxBypassSecret.decision, "deny");
  assert.equal(sandboxBypassSecret.redactInput, true);

  // L1 决策日志与遥测事件校验
  const l1Entries = listL1Decisions(ws, ".pi/runtime");
  assert.ok(l1Entries.length >= 4);
  assert.ok(l1Entries.every((entry) => typeof entry.ruleVersion === "string" && entry.ruleVersion.length === 16));
  const telemetryEvents = getExtensionTelemetrySink("reliability", ws)?.query() ?? [];
  assert.ok(telemetryEvents.some((ev) => ev.event === "approval_granted"));
  assert.ok(telemetryEvents.some((ev) => ev.event === "tool_blocked"));

  // 验证 protocol 枚举完整性
  assert.equal(PERMISSION_MODES.length, 7);
  assert.equal(
    evaluateDesktopPermissionMode({
      mode: "auto",
      toolName: "write",
      input: { path: ".env" },
      classification: { risk: RISK.BLOCKED, reason: "protected path", approval: false }
    }).decision,
    "deny"
  );
});

test("wake-scheduler 门控/配额唤醒、tool-scheduler 受限隔离与跨平台路径兼容矩阵", async (t) => {
  const projectRoot = createTempDir(t, "equaxis-e2e-wake-sched-");
  let clockMs = Date.UTC(2026, 11, 4, 8, 0, 0);
  const now = () => new Date(clockMs).toISOString();

  // 1. GoalState + wake-scheduler 门控与时间窗口配额联动
  const store = createGoalStore({ projectRoot, now });
  const goal = store.activateGoal({
    id: "goal-e2e-wake",
    objective: "Verify cross-platform schedule governance",
    nextAction: "npm run verify",
    quota: { tokenBudget: 1000, windowHours: 2 }
  });
  store.setGate(goal.id, "quality-check", { status: "open", question: "Pass quality checks?" });

  const gateBlocked = buildWakePlan({
    goal: store.activeGoal(),
    config: { autoWake: { enabled: true } },
    now
  });
  assert.equal(gateBlocked.eligible, false);
  assert.equal(gateBlocked.reason, "gate_open");
  assert.equal(gateBlocked.wouldRun, false);

  let spawnedWhenBlocked = 0;
  const blockedSpawnRes = await runScheduledWake({
    projectRoot,
    config: { autoWake: { enabled: true, provider: "deepseek", model: "deepseek-v4-flash" } },
    goal: store.activeGoal(),
    spawnImpl: async () => {
      spawnedWhenBlocked += 1;
    }
  });
  assert.equal(blockedSpawnRes.started, false);
  assert.equal(spawnedWhenBlocked, 0);

  // 关闭门控但耗尽配额
  store.setGate(goal.id, "quality-check", { status: "satisfied", resolution: "green" });
  store.spendTokens(goal.id, 1000);
  const quotaBlocked = buildWakePlan({
    goal: store.activeGoal(),
    config: { autoWake: { enabled: true } },
    now
  });
  assert.equal(quotaBlocked.eligible, false);
  assert.equal(quotaBlocked.reason, "quota_exhausted");
  assert.equal(quotaBlocked.wouldRun, false);

  // 推进时间跨过 2h 窗口：配额窗口自动滚动清零，允许触发唤醒
  clockMs += 2 * 3600_000 + 1000;
  const windowDecision = store.shouldRun(goal.id);
  assert.equal(windowDecision.eligible, true);
  assert.equal(windowDecision.windowReset, true);

  const missingProviderRes = await runScheduledWake({
    projectRoot,
    config: { autoWake: { enabled: true } },
    goal: store.activeGoal(),
    spawnImpl: async () => {
      throw new Error("must not spawn without provider/model");
    }
  });
  assert.equal(missingProviderRes.started, false);
  assert.match(missingProviderRes.error ?? "", /provider\/model/);

  const spawnedCalls = [];
  const okWakeRes = await runScheduledWake({
    projectRoot,
    config: { autoWake: { enabled: true, provider: "deepseek", model: "deepseek-v4-flash" } },
    goal: store.activeGoal(),
    spawnImpl: async (cmd, args) => {
      spawnedCalls.push({ cmd, args });
    }
  });
  assert.equal(okWakeRes.started, true);
  assert.equal(spawnedCalls.length, 1);
  assert.deepEqual(spawnedCalls[0].args, [
    "scripts/equaxis.mjs",
    "--mode",
    "json",
    "--thinking",
    "off",
    "--provider",
    "deepseek",
    "--model",
    "deepseek-v4-flash",
    "npm run verify"
  ]);

  // 2. 跨平台定时任务注册命令生成（Windows schtasks vs Linux systemd --user）
  const winProject = path.join("C:", "Equaxis Workspace", "repo");
  const winCmd = scheduledTaskCommand({
    projectRoot: winProject,
    intervalMinutes: 15,
    taskName: "EquaxisMatrixWake",
    nodeCmd: path.join("C:", "Program Files", "nodejs", "node.exe"),
    platform: "win32"
  });
  assert.match(winCmd, /^schtasks \/Create \/TN "EquaxisMatrixWake"/);
  assert.match(winCmd, /\/SC MINUTE \/MO 15/);
  assert.equal(winCmd.includes("scripts\\equaxis-wake.mjs"), true);

  const linuxCmd = scheduledTaskCommand({
    projectRoot: "/srv/equaxis/repo",
    intervalMinutes: 15,
    taskName: "Equaxis Matrix Wake",
    nodeCmd: "/usr/local/bin/node",
    platform: "linux"
  });
  assert.match(linuxCmd, /systemctl --user/);
  assert.match(linuxCmd, /OnCalendar=\*:0\/15/);
  assert.match(linuxCmd, /equaxis-matrix-wake\.timer/);

  // 3. tool-scheduler 受限工具调度隔离行为：并行安全读 vs 严格串行写/高危/阻断波次
  const schedule = scheduleTools(
    [
      { id: "read-1", toolName: "read", readOnly: true, priority: 1, estimatedMs: 30 },
      { id: "grep-1", toolName: "grep", readOnly: true, priority: 5, estimatedMs: 80 },
      { id: "ast-1", toolName: "ast_inspect", readOnly: true, priority: 3, estimatedMs: 40 },
      { id: "write-1", toolName: "write", readOnly: false, estimatedMs: 50, dependsOn: ["grep-1"] },
      { id: "bash-high", toolName: "bash", readOnly: false, risk: "high", estimatedMs: 120 },
      { id: "blocked-op", toolName: "write", readOnly: true, risk: "blocked", estimatedMs: 10 },
      { id: "verify-read", toolName: "read", readOnly: true, estimatedMs: 20, dependsOn: ["write-1", "bash-high"] }
    ],
    { maxConcurrency: 2 }
  );

  // Wave 0 应受 maxConcurrency=2 限制按优先级取前 2 个只读任务（grep-1, ast-1），绝不混入 blocked-op 或 bash-high
  assert.deepEqual(
    schedule.waves[0].tasks.map((task) => task.id),
    ["grep-1", "ast-1"]
  );
  // Wave 1 执行剩余就绪安全只读 read-1
  assert.deepEqual(
    schedule.waves[1].tasks.map((task) => task.id),
    ["read-1"]
  );
  // 后续波次中，write-1、bash-high、blocked-op 必须各自独占单任务波次（受限/副作用隔离）
  const restrictedWaves = schedule.waves
    .slice(2, -1)
    .map((w) => w.tasks.map((task) => task.id));
  assert.ok(restrictedWaves.every((ids) => ids.length === 1));
  assert.deepEqual(restrictedWaves.flat().sort(), ["bash-high", "blocked-op", "write-1"]);
  // verify-read 必须等待 write-1 与 bash-high 全部完成后才处于最后一波
  assert.deepEqual(
    schedule.waves[schedule.waves.length - 1].tasks.map((task) => task.id),
    ["verify-read"]
  );

  // 4. 跨平台路径守卫（path.join、Windows 反斜杠/盘符相对路径/NTFS ADS、<workspace>）
  const allowedSub = createTempDir(t, "equaxis-e2e-allowed-sub-");
  const safeJoined = path.join("src", "nested", "mod.mjs");
  assert.equal(isOutsideWorkspace(safeJoined, projectRoot), false);
  assert.equal(isOutsideWorkspace(path.join("..", "outside.txt"), projectRoot), true);
  assert.equal(isOutsideWorkspace("D:drive-relative.txt", projectRoot), true);
  assert.equal(isWithinConfiguredRoot(path.join(allowedSub, "ok.txt"), projectRoot, ["<workspace>", allowedSub]), true);
  assert.equal(matchesProtectedPath("src\\..\\.env::$DATA", [".env", ".git/"]), ".env");
  assert.equal(matchesProtectedPath("D:\\repo\\.GIT\\config", [".env", ".git/"]), ".git/");
});
