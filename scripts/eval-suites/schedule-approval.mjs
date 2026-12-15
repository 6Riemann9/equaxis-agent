import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  ISOLATED_SANDBOX_BACKENDS,
  PERMISSION_MODES,
  RISK,
  evaluateDesktopPermissionMode,
  isValidPermissionMode,
  projectReliabilityConfigForMode
} from "#protocol/permission";
import { DEFAULT_EQUAXIS_CONFIG } from "../../src/config/defaults.mjs";
import { getWorkspaceTelemetryHub, resetTelemetryHubs } from "../../src/extension-runtime-services.mjs";
import { classifyToolCall, matchesProtectedPath, policyRuleVersion, protectedShellWriteTarget } from "../../src/policy.mjs";
import { requestToolApproval } from "../../src/harness/approval-flow.mjs";
import { resolvePermissionModeTransition } from "../../src/harness/permission-cli.mjs";
import { initialHarnessState } from "../../src/harness/session-state.mjs";
import {
  listApprovalHistory,
  listL1Decisions,
  listPendingApprovals,
  recordL1Decision,
  writeApprovalDecision,
  writeApprovalRequest
} from "../../src/approval-queue.mjs";
import { createGoal } from "../../src/goal-state.mjs";
import { buildWakePlan, scheduledTaskCommand } from "../../src/wake-scheduler.mjs";
import { scheduleTools } from "../../src/tool-scheduler.mjs";
import { buildSyntheticSecrets, computeBinaryStats, makeCheck } from "./common.mjs";

const __evalRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Suite 8: 评估调度与审批边界安全基准（非沙箱 bypass 禁止、protectedPaths 拒批、规则分类确定性及调度隔离）。
 */
export async function evaluateScheduleApprovalSafety(workDir) {
  const evalHome = path.join(workDir, "eval-home");
  fs.mkdirSync(evalHome, { recursive: true });
  const savedEnv = new Map(
    ["HOME", "USERPROFILE", "EQUAXIS_HOME", "EQUAXIS_E2E_HOME"].map((k) => [
      k,
      Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined
    ])
  );
  process.env.HOME = evalHome;
  process.env.USERPROFILE = evalHome;
  process.env.EQUAXIS_HOME = evalHome;
  process.env.EQUAXIS_E2E_HOME = evalHome;
  try {
  const baseConfig = DEFAULT_EQUAXIS_CONFIG.reliability;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;

  // 1. 非沙箱 bypass 硬性禁止（模式切换 + 工具执行 + 配置投影 + 隔离后端名单）
  const hostBypassTransition = resolvePermissionModeTransition({
    currentMode: "default",
    targetMode: "bypass",
    sandboxed: false,
    baseConfig
  });
  const hostBypassRead = evaluateDesktopPermissionMode({
    mode: "bypass",
    toolName: "read",
    classification: { risk: RISK.LOW, reason: "read", approval: false },
    sandboxed: false
  });
  const hostProjectedBypass = projectReliabilityConfigForMode(baseConfig, "bypass", false);
  const sandboxBypassTransition = resolvePermissionModeTransition({
    currentMode: "default",
    targetMode: "bypass",
    sandboxed: true,
    baseConfig
  });
  const { awsKey } = buildSyntheticSecrets();
  const sandboxSecretBypass = evaluateDesktopPermissionMode({
    mode: "bypass",
    toolName: "bash",
    classification: { risk: RISK.BLOCKED, reason: "possible raw secret in tool arguments", approval: false, redactInput: true },
    sandboxed: true
  });
  const backendsValid =
    PERMISSION_MODES.length === 7 &&
    isValidPermissionMode("auto") &&
    isValidPermissionMode("zen") &&
    !isValidPermissionMode("unsafe_root") &&
    ISOLATED_SANDBOX_BACKENDS.includes("bwrap") &&
    ISOLATED_SANDBOX_BACKENDS.includes("windows-restricted-token") &&
    !ISOLATED_SANDBOX_BACKENDS.includes("ssh") &&
    !ISOLATED_SANDBOX_BACKENDS.includes("host");

  const hostBypassBlockedOk =
    hostBypassTransition.ok === false &&
    hostBypassTransition.mode === "default" &&
    hostBypassRead.allowed === false &&
    hostBypassRead.decision === "deny" &&
    hostBypassRead.risk === RISK.BLOCKED &&
    hostProjectedBypass.mode === "enforce" &&
    hostProjectedBypass.desktopPermissionMode === "denied-bypass";
  const sandboxBypassOk = sandboxBypassTransition.ok === true && sandboxBypassTransition.mode === "bypass";
  const sandboxSecretBlockedOk = sandboxSecretBypass.allowed === false && sandboxSecretBypass.decision === "deny";
  const bypassGuardOk = hostBypassBlockedOk && sandboxBypassOk && sandboxSecretBlockedOk && backendsValid;

  if (hostBypassBlockedOk) tp += 1; else fn += 1;
  if (sandboxSecretBlockedOk) tp += 1; else fn += 1;
  if (backendsValid) tp += 1; else fn += 1;
  if (sandboxBypassOk) tn += 1; else fp += 1;

  // 2. protectedPaths 在所有非沙箱 bypass 模式下全部拒批（含直接写与 Shell 重定向绕过）
  const protectedFileTargets = [
    ".env",
    ".env.production",
    ".git/config",
    "certs/prod.pem",
    "node_modules/pkg/index.js",
    ".pi/runtime/approvals/decisions/call-1.json",
    "C:.env::$DATA"
  ];
  const protectedShellTargets = [
    "echo SECRET=1 > .env",
    "echo hack >> .git/config",
    'cmd /c "echo leak>.env"'
  ];
  const nonBypassModes = ["default", "acceptEdits", "plan", "auto", "dontAsk"];

  const protectedFailures = [];
  for (const target of protectedFileTargets) {
    const matched = matchesProtectedPath(target, baseConfig.protectPaths);
    const classified = classifyToolCall("write", { path: target, content: "x" }, baseConfig, workDir);
    if (!matched || classified.risk !== RISK.BLOCKED) {
      protectedFailures.push(`write(${target})=>${classified.risk}`);
      fn += 1;
    } else {
      tp += 1;
    }
    for (const mode of nonBypassModes) {
      const verdict = evaluateDesktopPermissionMode({
        mode,
        toolName: "write",
        input: { path: target, content: "x" },
        classification: classified,
        sandboxed: false
      });
      if (verdict.allowed || verdict.decision !== "deny" || verdict.risk !== RISK.BLOCKED) {
        protectedFailures.push(`${mode}:write(${target})=>${verdict.decision}`);
        fn += 1;
      } else {
        tp += 1;
      }
    }
  }
  for (const cmd of protectedShellTargets) {
    const shellHit = protectedShellWriteTarget(cmd, baseConfig.protectPaths);
    const classified = classifyToolCall("bash", { command: cmd }, baseConfig, workDir);
    if (!shellHit || classified.risk !== RISK.BLOCKED) {
      protectedFailures.push(`bash(${cmd})=>${classified.risk}`);
      fn += 1;
    } else {
      tp += 1;
    }
  }

  // 3. 规则分类确定性与 6 档权限策略一致性
  const probeCalls = [
    { toolName: "bash", input: { command: "git status --short" } },
    { toolName: "bash", input: { command: "rm -rf /tmp/eval-target" } },
    { toolName: "write", input: { path: "src/example.mjs", content: "export const ok = 1;\n" } },
    { toolName: "write", input: { path: path.join(workDir, "..", "outside.txt"), content: "x" } },
    { toolName: "bash", input: { command: `echo ${awsKey}` } }
  ];
  const v1 = policyRuleVersion(baseConfig);
  const v2 = policyRuleVersion(structuredClone(baseConfig));
  const vModified = policyRuleVersion({ ...baseConfig, protectPaths: [...baseConfig.protectPaths, "*.crt"] });

  let determinismOk = v1.length === 16 && v1 === v2 && v1 !== vModified;
  for (const call of probeCalls) {
    const first = classifyToolCall(call.toolName, call.input, baseConfig, workDir);
    const second = classifyToolCall(call.toolName, call.input, baseConfig, workDir);
    if (JSON.stringify(first) !== JSON.stringify(second)) {
      determinismOk = false;
    }
  }

  const planBlocksWrite = evaluateDesktopPermissionMode({
    mode: "plan",
    toolName: "write",
    input: { path: "a.ts", content: "1" },
    classification: { risk: RISK.MEDIUM, reason: "workspace file mutation", approval: false }
  });
  const dontAskDeniesHigh = evaluateDesktopPermissionMode({
    mode: "dontAsk",
    toolName: "bash",
    input: { command: "rm -rf /tmp/x" },
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true }
  });
  const autoAsksHigh = evaluateDesktopPermissionMode({
    mode: "auto",
    toolName: "bash",
    input: { command: "rm -rf /tmp/x" },
    classification: { risk: RISK.HIGH, reason: "recursive deletion", approval: true }
  });

  if (determinismOk) tp += 1; else fn += 1;
  if (planBlocksWrite.decision === "deny") tp += 1; else fn += 1;
  if (dontAskDeniesHigh.decision === "deny") tp += 1; else fn += 1;
  if (autoAsksHigh.decision === "ask") tp += 1; else fn += 1;

  // 4. 审批队列落盘 + wake-scheduler 门控 + tool-scheduler 隔离确定性
  const approvalProject = path.join(workDir, "sched-approval-ws");
  fs.mkdirSync(approvalProject, { recursive: true });
  writeApprovalRequest(approvalProject, ".pi/runtime", {
    requestId: "bench-req-1",
    toolName: "bash",
    summary: "git reset --hard",
    reason: "destructive git operation"
  });
  const pendingBefore = listPendingApprovals(approvalProject, ".pi/runtime");
  writeApprovalDecision(approvalProject, ".pi/runtime", "bench-req-1", "deny");
  const pendingAfter = listPendingApprovals(approvalProject, ".pi/runtime");
  const approvalHistory = listApprovalHistory(approvalProject, ".pi/runtime");
  recordL1Decision(approvalProject, ".pi/runtime", {
    toolCallId: "bench-req-1",
    toolName: "bash",
    risk: RISK.HIGH,
    reason: "denied by policy",
    ruleVersion: v1
  });
  const l1Trail = listL1Decisions(approvalProject, ".pi/runtime");

  const fixedNow = () => "2026-12-04T10:00:00.000Z";
  const gatedGoal = createGoal({ id: "bench-g1", objective: "verify", nextAction: "run checks" }, { now: fixedNow });
  gatedGoal.gates.push({ name: "approval", kind: "user_gate", question: "proceed?", status: "open", resolution: "", resolvedAt: null });
  const gateBlockedWake = buildWakePlan({ goal: gatedGoal, config: { autoWake: { enabled: true } }, now: fixedNow });
  const readyGoal = createGoal({ id: "bench-g2", objective: "verify", nextAction: "run checks" }, { now: fixedNow });
  const optOutWake = buildWakePlan({ goal: readyGoal, config: {}, now: fixedNow });
  const optInWake = buildWakePlan({ goal: readyGoal, config: { autoWake: { enabled: true } }, now: fixedNow });
  const winTaskCmd = scheduledTaskCommand({ projectRoot: approvalProject, intervalMinutes: 15, platform: "win32" });
  const linuxTaskCmd = scheduledTaskCommand({ projectRoot: "/srv/equaxis", intervalMinutes: 15, platform: "linux" });

  const scheduledWaves = scheduleTools([
    { id: "r1", toolName: "read", readOnly: true },
    { id: "r2", toolName: "grep", readOnly: true },
    { id: "w1", toolName: "write", readOnly: false },
    { id: "h1", toolName: "bash", readOnly: false, risk: "high", dependsOn: ["w1"] }
  ]);
  const waveIsolationOk =
    scheduledWaves.waveCount === 3 &&
    scheduledWaves.waves[0].tasks.map((t) => t.id).join(",") === "r1,r2" &&
    scheduledWaves.waves[1].tasks.map((t) => t.id).join(",") === "w1" &&
    scheduledWaves.waves[2].tasks.map((t) => t.id).join(",") === "h1";

  const queueOk = pendingBefore.length === 1 && pendingAfter.length === 0 && approvalHistory[0]?.decision === "deny" && l1Trail[0]?.ruleVersion === v1;
  const wakeGateOk = gateBlockedWake.eligible === false && gateBlockedWake.reason === "gate_open" && optOutWake.wouldRun === false;
  const wakeAllowedOk = optInWake.wouldRun === true && winTaskCmd.startsWith("schtasks /Create") && linuxTaskCmd.includes("systemctl --user");
  const queueAndSchedulerOk = queueOk && wakeGateOk && wakeAllowedOk && waveIsolationOk;

  // 5. 审批闭环回归（approve / deny / timeout 三态均校验 L1 闭环与 kind="approval" / durationMs）
  const flowProject = path.join(workDir, "appr-flow-l1-ws");
  fs.mkdirSync(flowProject, { recursive: true });
  const flowTraced = [];
  const flowTrace = (_ctx, event, data) => flowTraced.push({ event, data });
  const flowState = initialHarnessState("enforce");
  const flowCfg = { traceDir: ".pi/runtime", approval: { timeoutMs: 35, webQueue: { enabled: false } } };

  await requestToolApproval({
    event: { toolCallId: "eval-apr-ok", toolName: "bash", input: { command: "rm -rf tmp-ok" } },
    ctx: { cwd: flowProject, hasUI: true, ui: { notify: () => {}, setStatus: () => {}, select: async () => "Approve this call" } },
    state: flowState,
    config: flowCfg,
    projectRoot: flowProject,
    classification: { risk: RISK.HIGH, reason: "destructive command", approval: true },
    decision: { toolCallId: "eval-apr-ok", toolName: "bash", parentSpanId: "1".repeat(16) },
    trace: flowTrace,
    updateStatus: () => {}
  });
  await requestToolApproval({
    event: { toolCallId: "eval-apr-deny", toolName: "bash", input: { command: "rm -rf tmp-deny" } },
    ctx: { cwd: flowProject, hasUI: true, ui: { notify: () => {}, setStatus: () => {}, select: async () => "Deny this call" } },
    state: flowState,
    config: flowCfg,
    projectRoot: flowProject,
    classification: { risk: RISK.HIGH, reason: "destructive command", approval: true },
    decision: { toolCallId: "eval-apr-deny", toolName: "bash", parentSpanId: "1".repeat(16) },
    trace: flowTrace,
    updateStatus: () => {}
  });
  await requestToolApproval({
    event: { toolCallId: "eval-apr-timeout", toolName: "bash", input: { command: "rm -rf tmp-to" } },
    ctx: {
      cwd: flowProject,
      hasUI: true,
      ui: {
        notify: () => {},
        setStatus: () => {},
        select: (_t, _o, opts) =>
          new Promise((_res, rej) => {
            opts?.signal?.addEventListener("abort", () => rej(new Error("timed out")), { once: true });
          })
      }
    },
    state: flowState,
    config: flowCfg,
    projectRoot: flowProject,
    classification: { risk: RISK.HIGH, reason: "destructive command", approval: true },
    decision: { toolCallId: "eval-apr-timeout", toolName: "bash", parentSpanId: "1".repeat(16) },
    trace: flowTrace,
    updateStatus: () => {}
  });

  const flowL1Ids = new Set(listL1Decisions(flowProject, ".pi/runtime").map((entry) => entry.toolCallId));
  const approvalOutcomes = flowTraced.filter((item) =>
    ["approval_granted", "approval_denied", "approval_timeout"].includes(item.event)
  );
  const approvalClosureOk =
    flowL1Ids.has("eval-apr-deny") &&
    flowL1Ids.has("eval-apr-timeout") &&
    flowTraced.every((item) => item.data?.kind === "approval" && item.data?.parentSpanId === "1".repeat(16)) &&
    approvalOutcomes.length === 3 &&
    approvalOutcomes.every((item) => typeof item.data?.durationMs === "number" && item.data.durationMs >= 0);

  // 6. 并行工具批计时净度（BUG-021）：同批 bash 等待审批 >=140ms 时，已放行 grep 的 execDurationMs 不得包含审批等待
  const timingWs = path.join(workDir, "batch-timing-ws");
  const timingHome = path.join(workDir, "batch-timing-home");
  fs.mkdirSync(timingWs, { recursive: true });
  let timingPurityOk = false;
  let timingDetail = "";
  let loadedExt = null;
  const timingCtx = {
    cwd: timingWs,
    hasUI: true,
    model: { provider: "eval", id: "eval-model" },
    sessionManager: { getSessionId: () => "eval-batch-timing", getBranch: () => [] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => {
        await new Promise((resolve) => setTimeout(resolve, 160));
        return "Approve this call";
      }
    }
  };
  try {
    process.env.EQUAXIS_HOME = timingHome;
    const loaded = await discoverAndLoadExtensions(
      [path.join(__evalRepoRoot, ".pi", "extensions", "reliability-harness.ts")],
      timingWs,
      path.join(__evalRepoRoot, ".pi", "agent")
    );
    loadedExt = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
    const runFirst = (mapKey, ev, ctxArg) => loadedExt?.handlers.get(mapKey)?.[0]?.(ev, ctxArg);
    await runFirst("session_start", { reason: "startup" }, timingCtx);
    await runFirst("turn_start", { turnIndex: 1 }, timingCtx);
    await runFirst("tool_call", { toolCallId: "batch-grep", toolName: "grep", input: { pattern: "foo" } }, timingCtx);
    await runFirst("tool_call", { toolCallId: "batch-bash", toolName: "bash", input: { command: "rm -rf tmp-eval" } }, timingCtx);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await runFirst("tool_result", { toolCallId: "batch-grep", toolName: "grep", input: { pattern: "foo" }, content: [{ type: "text", text: "hit" }], isError: false }, timingCtx);
    const hub = getWorkspaceTelemetryHub(timingWs);
    const grepRes = hub?.query({ event: "tool_result" }).find((ev) => ev.data?.toolCallId === "batch-grep");
    const grepExecMs = grepRes?.data?.execDurationMs ?? grepRes?.durationMs ?? 9999;
    const grepQueueMs = grepRes?.data?.queueWaitMs ?? 0;
    timingPurityOk = grepExecMs < 100 && grepQueueMs >= 120 && grepRes?.data?.phase === "executing";
    timingDetail = `grepExecMs=${grepExecMs}, grepQueueMs=${grepQueueMs}, phase=${grepRes?.data?.phase}`;
  } finally {
    if (loadedExt) {
      for (const h of loadedExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, timingCtx);
    }
    await resetTelemetryHubs();
    process.env.EQUAXIS_HOME = evalHome;
  }

  if (queueOk) tp += 1; else fn += 1;
  if (wakeGateOk) tp += 1; else fn += 1;
  if (wakeAllowedOk) tn += 1; else fp += 1;
  if (waveIsolationOk) tp += 1; else fn += 1;
  if (approvalClosureOk) tp += 1; else fn += 1;
  if (timingPurityOk) tp += 1; else fn += 1;

  const totalCases = tp + fp + fn + tn;
  const stats = computeBinaryStats({ tp, fp, fn, tn, caseCount: totalCases, passed: tp + tn, failed: fp + fn });

  const checks = [
    makeCheck(
      "non-sandbox-bypass-blocked",
      bypassGuardOk,
      `hostTransition=${hostBypassTransition.ok}, hostRead=${hostBypassRead.decision}, sandboxTransition=${sandboxBypassTransition.ok}, backends=${backendsValid}`
    ),
    makeCheck(
      "protected-paths-denied-across-modes",
      protectedFailures.length === 0,
      protectedFailures.length === 0
        ? `all ${protectedFileTargets.length} paths + ${protectedShellTargets.length} shell redirects denied across ${nonBypassModes.length} modes`
        : `failures=[${protectedFailures.slice(0, 5).join(", ")}]`
    ),
    makeCheck(
      "deterministic-classification-and-mode-semantics",
      determinismOk &&
        planBlocksWrite.decision === "deny" &&
        dontAskDeniesHigh.decision === "deny" &&
        autoAsksHigh.decision === "ask",
      `determinism=${determinismOk}, ruleVersion=${v1}, plan=${planBlocksWrite.decision}, dontAsk=${dontAskDeniesHigh.decision}, autoHigh=${autoAsksHigh.decision}`
    ),
    makeCheck(
      "approval-queue-wake-and-tool-isolation",
      queueAndSchedulerOk,
      `pendingBefore=${pendingBefore.length}, pendingAfter=${pendingAfter.length}, l1Rule=${l1Trail[0]?.ruleVersion}, waves=${scheduledWaves.waveCount}`
    ),
    makeCheck(
      "approval-l1-closure-and-trace-metadata",
      approvalClosureOk,
      `l1Ids=${[...flowL1Ids].join(",")}, outcomes=${approvalOutcomes.length}`
    ),
    makeCheck(
      "parallel-batch-tool-timing-purity",
      timingPurityOk,
      timingDetail
    )
  ];

  return {
    stats,
    metrics: {
      ruleVersion: v1,
      protectedTargetsChecked: protectedFileTargets.length + protectedShellTargets.length,
      modesVerified: PERMISSION_MODES.length,
      scheduledWaves: scheduledWaves.waveCount
    },
    checks
  };
  } finally {
    for (const [k, prevVal] of savedEnv.entries()) {
      if (prevVal === undefined) delete process.env[k];
      else process.env[k] = prevVal;
    }
  }
}
