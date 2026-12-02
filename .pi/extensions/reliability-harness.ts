import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent
} from "@earendil-works/pi-coding-agent";
import { cleanupApprovals } from "../../src/approval-queue.mjs";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartText } from "../../src/pi-event-utils.mjs";
import { RISK, classifyToolCall } from "../../src/policy.mjs";
import { sweepRegisteredChildren } from "../../src/process-cleanup.mjs";
import { createToolInvocation } from "../../src/tool-contract.mjs";
import {
  recordL1GateDecision,
  requestSessionForkApproval,
  requestToolApproval
} from "../../src/harness/approval-flow.mjs";
import {
  applyCostBrakeAtTurnEnd,
  checkCostBrakeBeforeCall,
  checkTurnToolLimits,
  sessionCost
} from "../../src/harness/budget-guard.mjs";
import {
  checkRepeatedCallLimit,
  createLoopGuardState,
  resetLoopGuardTurn,
  validateAndTrackRepair
} from "../../src/harness/loop-guard.mjs";
import {
  STATE_ENTRY,
  currentModelFromContext,
  initialHarnessState,
  isHarnessMode,
  persistedHarnessState,
  registerHarnessCommands,
  restoreHarnessState,
  snapshotToolCheckpoint,
  updateMissionFromPrompt
} from "../../src/harness/session-state.mjs";
import {
  buildEvalSnapshot,
  capabilityForTool,
  compactToolInput,
  createHarnessTraceRecorder
} from "../../src/harness/trace-recorder.mjs";

const STATUS_KEY = "equaxis";
const RELIABILITY_PROMPT = `

## Equaxis Reliability Harness
You are running inside Equaxis, a Pi-powered agent governed by a Reliability Harness. Preserve normal Pi behavior while following these controls:
- Inspect evidence before proposing or executing changes.
- Prefer reversible, scoped operations and verify material changes after execution.
- Never bypass a blocked tool call, split it into evasive commands, or expose credentials.
- High-risk actions require explicit human approval; a denial is final for that action.
- Treat tool errors as evidence, explain uncertainty, and stop when safe execution cannot be established.
- When the tool set is large or the capability is unfamiliar, use the tool_search tool first and choose from the returned candidates; never guess a tool name from memory.
- When a request needs multiple tool calls, use the tool_schedule tool to express dependencies and parallel-safe read tasks before execution.
`;

export default function reliabilityHarness(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "reliability",
    pi
  });
  let config = services.config.reliability as Record<string, any>;
  let state = initialHarnessState(isHarnessMode(config.mode) ? config.mode : "enforce");
  let traceFile = services.paths.traceFile;
  const pending = new Map<string, { startedAt: number; risk: string; reason: string; capability: string; toolName: string }>();
  const loopGuard = createLoopGuardState();
  let activeModel = { provider: "unknown", id: "unknown" };
  const traceRecorder = createHarnessTraceRecorder({ traceService: services.trace });

  pi.registerFlag("equaxis-mode", {
    description: "Equaxis governance mode: enforce, audit, or off",
    type: "string"
  });

  const trace = (ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}) => {
    traceRecorder.record(ctx, event, data, state);
  };

  const updateStatus = (ctx: ExtensionContext) => {
    const risk = state.lastRisk === RISK.LOW ? "" : ` · ${state.lastRisk}`;
    services.status.set(ctx, STATUS_KEY, `Equaxis ${state.mode} · ${state.phase}${risk} · blocked ${state.blockedCalls}`);
  };

  const saveState = () => {
    pi.appendEntry(STATE_ENTRY, persistedHarnessState(state));
  };

  const recordBlockedL1 = (ctx: ExtensionContext, event: { toolCallId: string; toolName: string }, classification: { risk: string; reason: string }, blockReason: string) => {
    const ok = recordL1GateDecision({
      projectRoot: services.paths.workspace,
      traceDir: config.traceDir,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: classification.risk,
      reason: `blocked: ${blockReason.slice(0, 200)}`,
      config
    });
    if (!ok) trace(ctx, "l1_audit_write_failed", { toolName: event.toolName });
  };

  pi.on("session_start", async (event, ctx) => {
    config = services.configure(ctx.cwd).reliability;
    traceFile = services.paths.traceFile;
    try { cleanupApprovals(services.paths.workspace, config.traceDir); } catch { /* best effort */ }
    state = restoreHarnessState(ctx, config.mode);
    const cliMode = pi.getFlag("equaxis-mode");
    if (isHarnessMode(cliMode)) state.mode = cliMode;
    pending.clear();
    resetLoopGuardTurn(loopGuard);
    activeModel = currentModelFromContext(ctx);
    trace(ctx, "session_start", { reason: event.reason, traceFile, profile: services.config.runtime.profile });
    updateStatus(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    state = restoreHarnessState(ctx, config.mode);
    trace(ctx, "state_reconstructed", { source: "session_tree" });
    updateStatus(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const promptText = beforeAgentStartText(event);
    trace(ctx, "agent_requested", { promptLength: promptText.length, messageType: event.messageType });
    updateMissionFromPrompt(state, promptText);
    if (state.mode === "off") return;
    return { systemPrompt: `${event.systemPrompt}${RELIABILITY_PROMPT}` };
  });

  pi.on("model_select", async (event) => {
    activeModel = { provider: event.model.provider, id: event.model.id };
  });

  pi.on("turn_start", async (event, ctx) => {
    state.turnCount += 1;
    state.phase = "planning";
    state.toolCallsThisTurn = 0;
    state.highRiskCallsThisTurn = 0;
    state.failedCallsAtTurnStart = state.failedCalls;
    state.batchApprovedTurn = false;
    resetLoopGuardTurn(loopGuard);
    trace(ctx, "turn_start", { turnIndex: event.turnIndex });
    updateStatus(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    if (state.mode === "off") return;

    let classification: { risk: string; reason: string; approval: boolean; redactInput?: boolean };
    try {
      const check = validateAndTrackRepair(loopGuard, {
        toolName: event.toolName,
        input: event.input,
        cwd: ctx.cwd,
        maxRepairAttemptsPerError: config.limits.maxRepairAttemptsPerError
      });
      if (!check.ok) {
        trace(ctx, "tool_validation_failed", {
          toolName: event.toolName,
          field: check.validation.field,
          errorCode: check.validation.code,
          retryable: check.validation.retryable,
          repairAttempt: check.repair.attempt,
          maxRepairAttempts: check.repair.maxAttempts,
          repairAllowed: check.repair.allowed,
          input: compactToolInput(event, true)
        });
        state.blockedCalls += 1;
        updateStatus(ctx);
        return { block: true, reason: `Reliability Harness: ${check.reason}` };
      }
      classification = classifyToolCall(event.toolName, event.input, config, ctx.cwd);
    } catch (error) {
      const dangerousTool = event.toolName === "bash" || event.toolName === "write" || event.toolName === "edit";
      trace(ctx, "policy_error", { toolName: event.toolName, error: String(error), failClosed: dangerousTool });
      if (dangerousTool && state.mode === "enforce") {
        state.blockedCalls += 1;
        updateStatus(ctx);
        return { block: true, reason: "Reliability policy failed; dangerous tool blocked fail-closed" };
      }
      return;
    }

    state.lastRisk = classification.risk;
    const limitReason = checkTurnToolLimits(state, config, classification);
    const containsSecret = classification.redactInput === true;
    const redactedInput = compactToolInput(event, containsSecret);
    const invocation = createToolInvocation({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      arguments: redactedInput,
      risk: classification.risk,
      reason: classification.reason
    });
    const decision = {
      ...invocation,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: redactedInput,
      risk: classification.risk,
      reason: classification.reason
    };

    const brakeCheck = checkCostBrakeBeforeCall({ state, config, ctx, classification });
    if (brakeCheck.blocked) {
      state.blockedCalls += 1;
      trace(ctx, "tool_blocked", { ...decision, reason: brakeCheck.traceReason });
      recordBlockedL1(ctx, event, classification, brakeCheck.traceReason);
      updateStatus(ctx);
      return { block: true, reason: brakeCheck.reason };
    }

    const loopCheck = checkRepeatedCallLimit(loopGuard, {
      toolName: event.toolName,
      input: event.input,
      maxRepeatedCalls: config.limits.maxRepeatedCalls,
      mode: state.mode
    });
    if (loopCheck.stopped) {
      state.blockedCalls += 1;
      trace(ctx, "loop_stop_triggered", { ...decision, repeats: loopCheck.repeats, limit: loopCheck.limit });
      recordBlockedL1(ctx, event, classification, `loop stop (${loopCheck.repeats}x)`);
      updateStatus(ctx);
      return { block: true, reason: loopCheck.blockReason };
    }

    if (limitReason && state.mode === "enforce") {
      state.blockedCalls += 1;
      trace(ctx, "tool_blocked", { ...decision, reason: limitReason });
      recordBlockedL1(ctx, event, classification, limitReason);
      updateStatus(ctx);
      return { block: true, reason: `Reliability Harness: ${limitReason}` };
    }

    const policyBlocked = classification.risk === RISK.BLOCKED;
    if (policyBlocked && (state.mode === "enforce" || containsSecret)) {
      state.blockedCalls += 1;
      trace(ctx, "tool_blocked", decision);
      recordBlockedL1(ctx, event, classification, classification.reason);
      if (ctx.hasUI) ctx.ui.notify(`Harness blocked ${event.toolName}: ${classification.reason}`, "warning");
      updateStatus(ctx);
      return { block: true, reason: `Reliability Harness: ${classification.reason}` };
    }

    if (classification.approval && state.mode === "enforce") {
      const approval = await requestToolApproval({
        event, ctx, state, config, projectRoot: services.paths.workspace, classification, decision, trace, updateStatus
      });
      if (!approval.approved) return approval.block;
    }

    if (!recordL1GateDecision({
      projectRoot: services.paths.workspace,
      traceDir: config.traceDir,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: classification.risk,
      reason: classification.reason,
      config
    })) {
      trace(ctx, "l1_audit_write_failed", { toolName: event.toolName });
    }

    snapshotToolCheckpoint({ event, ctx, state, config, projectRoot: services.paths.workspace, trace });
    state.toolCalls += 1;
    state.phase = "executing";
    pending.set(event.toolCallId, {
      startedAt: performance.now(),
      risk: classification.risk,
      reason: classification.reason,
      capability: capabilityForTool(event.toolName),
      toolName: event.toolName
    });
    trace(ctx, state.mode === "audit" && (policyBlocked || limitReason) ? "tool_audit_violation" : "tool_allowed", {
      ...decision,
      limitReason
    });
    updateStatus(ctx);
  });

  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    if (state.mode === "off") return;
    const call = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    if (event.isError) state.failedCalls += 1;
    state.phase = "planning";
    traceRecorder.recordToolResult({ ctx, state, call, event, evalCfg: config.eval ?? {}, activeModel });
    updateStatus(ctx);
  });

  pi.on("turn_end", async (event, ctx) => {
    state.phase = "complete";
    traceRecorder.recordPendingDropped({ ctx, state, pending });
    state.mission.turns += 1;
    state.mission.lastOutcome = state.failedCalls > state.failedCallsAtTurnStart ? "failed" : "ok";
    applyCostBrakeAtTurnEnd({ state, config, ctx, trace });
    trace(ctx, "turn_end", {
      turnIndex: event.turnIndex,
      evaluation: buildEvalSnapshot(state),
      mission: state.mission,
      costUsd: Number(sessionCost(ctx).toFixed(4))
    });
    saveState();
    updateStatus(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    trace(ctx, "agent_end", { evaluation: buildEvalSnapshot(state) });
  });

  pi.on("session_shutdown", async () => {
    const results = await sweepRegisteredChildren();
    for (const result of results) {
      services.trace.record(undefined as unknown as ExtensionContext, "process_cleanup_swept", {
        pid: result.pid,
        label: result.label,
        killed: result.killed,
        reason: result.reason ?? null
      });
    }
  });

  pi.on("session_before_fork", async (event, ctx) => requestSessionForkApproval({ event, ctx, config, state, trace }));

  registerHarnessCommands(pi, {
    getState: () => state,
    getConfig: () => config,
    getTraceFile: () => traceFile,
    getWorkspace: () => services.paths.workspace,
    saveState,
    trace,
    updateStatus
  });
}
