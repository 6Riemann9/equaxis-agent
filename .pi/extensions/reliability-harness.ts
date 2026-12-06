import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { evaluateDesktopPermissionMode, projectReliabilityConfigForMode } from "#protocol/permission";
import { evaluateToolResultPromptInjection } from "#protocol/prompt-injection";
import { sweepRegisteredChildren } from "#sandbox/process-tree";
import { detectCurrentSandbox } from "#sandbox/probe";
import { cleanupApprovals } from "../../src/approval-queue.mjs";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartText } from "../../src/pi-event-utils.mjs";
import { RISK, classifyToolCall, isOutsideWorkspace } from "../../src/policy.mjs";
import { createToolInvocation } from "../../src/tool-contract.mjs";
import { recordL1GateDecision, requestSessionForkApproval, requestToolApproval } from "../../src/harness/approval-flow.mjs";
import { applyCostBrakeAtTurnEnd, checkCostBrakeBeforeCall, checkTurnToolLimits, commitHighRiskToolCall, sessionUsageSummary } from "../../src/harness/budget-guard.mjs";
import { checkRepeatedCallLimit, createLoopGuardState, evaluateConnectorPolicy, evaluateToolResultContractFromEvent, formatValidationFailureTrace, recordFileRead, resetLoopGuardTurn, validateAndTrackRepair, validateStaleEditAfterPolicy } from "../../src/harness/loop-guard.mjs";
import { buildPlanModeMessage, createPermissionModeController, handlePlanModeAgentEnd, registerPermissionModeCommand } from "../../src/harness/permission-cli.mjs";
import { STATE_ENTRY, buildEvalSnapshot, capabilityForTool, compactToolInput, currentModelFromContext, initialHarnessState, isHarnessMode, persistedHarnessState, registerHarnessCommands, restoreHarnessState, snapshotToolCheckpoint, updateMissionFromPrompt } from "../../src/harness/session-state.mjs";
import { buildEquaxisSystemPrompt, stripPiBranding } from "../../src/harness/system-prompt.mjs";
import { createHarnessHooksRunner } from "../../src/harness/hooks-bridge.mjs";

const evaluateDesktopPermission = evaluateDesktopPermissionMode as (opts: Record<string, unknown>) => {
  allowed: boolean; decision: "allow" | "ask" | "deny"; mode: string; risk: string; reason: string;
};

const STATUS_KEY = "equaxis";

export default function reliabilityHarness(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "reliability", pi });
  let config = services.config.reliability as Record<string, any>;
  let state = initialHarnessState(isHarnessMode(config.mode) ? config.mode : "enforce");
  let traceFile = services.paths.telemetryFile;
  const pending = new Map<string, { startedAt: number; risk: string; reason: string; capability: string; toolName: string }>();
  const loopGuard = createLoopGuardState();
  const permMode = createPermissionModeController();
  let activeModel = { provider: "unknown", id: "unknown" };

  pi.registerFlag("equaxis-mode", { description: "Equaxis governance mode: enforce, audit, or off", type: "string" });

  const trace = (ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}) => {
    services.trace.record(ctx, event, { mode: state.mode, phase: state.phase, ...data });
  };
  const updateStatus = (ctx: ExtensionContext) => {
    const risk = state.lastRisk === RISK.LOW ? "" : ` · ${state.lastRisk}`;
    const activePerm = permMode.get();
    const permTag = activePerm ? ` (${activePerm})` : "";
    services.status.set(ctx, STATUS_KEY, `Equaxis ${state.mode}${permTag} · ${state.phase}${risk} · blocked ${state.blockedCalls}`);
  };
  const saveState = () => pi.appendEntry(STATE_ENTRY, persistedHarnessState(state));
  const recordBlockedL1 = (ctx: ExtensionContext, event: { toolCallId: string; toolName: string }, classification: { risk: string; reason: string }, blockReason: string) => {
    const ok = recordL1GateDecision({ projectRoot: services.paths.workspace, traceDir: config.traceDir, toolCallId: event.toolCallId, toolName: event.toolName, risk: classification.risk, reason: `blocked: ${blockReason.slice(0, 200)}`, config });
    if (!ok) trace(ctx, "l1_audit_write_failed", { toolName: event.toolName });
  };
  const blockToolCall = (ctx: ExtensionContext, event: { toolCallId: string; toolName: string }, classification: { risk: string; reason: string }, risk: string, reason: string, extra: Record<string, unknown> = {}) => {
    state.lastRisk = risk; state.blockedCalls += 1;
    trace(ctx, "tool_blocked", { toolCallId: event.toolCallId, toolName: event.toolName, risk: state.lastRisk, reason, ...extra });
    recordBlockedL1(ctx, event, classification, reason);
    if (ctx.hasUI) ctx.ui.notify(`Harness blocked ${event.toolName}: ${reason}`, "warning");
    updateStatus(ctx);
    return { block: true as const, reason: `Reliability Harness: ${reason}` };
  };
  const hooks = createHarnessHooksRunner({ getDefaultCwd: () => services.paths.workspace, trace, blockToolCall, blockedRisk: RISK.BLOCKED });

  pi.on("session_start", async (event, ctx) => {
    config = services.configure(ctx.cwd).reliability;
    traceFile = services.paths.telemetryFile;
    try { cleanupApprovals(services.paths.workspace, config.traceDir); } catch { /* best effort */ }
    state = restoreHarnessState(ctx, config.mode);
    const cliMode = pi.getFlag("equaxis-mode");
    if (isHarnessMode(cliMode)) state.mode = cliMode;
    pending.clear();
    resetLoopGuardTurn(loopGuard);
    activeModel = currentModelFromContext(ctx);
    const activePerm = permMode.sync();
    trace(ctx, "session_start", { kind: "lifecycle", reason: event.reason, traceFile, profile: services.config.runtime.profile, ...(activePerm ? { permissionMode: activePerm } : {}) });
    updateStatus(ctx);
    await hooks.onSessionStart(event, ctx, { harnessMode: state.mode, profile: services.config.runtime.profile, permissionMode: activePerm });
  });

  pi.on("session_tree", async (_event, ctx) => {
    state = restoreHarnessState(ctx, config.mode);
    trace(ctx, "state_reconstructed", { source: "session_tree" });
    updateStatus(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const activePerm = permMode.sync();
    const promptText = beforeAgentStartText(event);
    trace(ctx, "agent_requested", { promptLength: promptText.length, messageType: event.messageType, ...(activePerm ? { permissionMode: activePerm } : {}) });
    updateMissionFromPrompt(state, promptText);
    await hooks.onBeforeAgentStart(event, ctx, { promptText, permissionMode: activePerm });
    // 绝对保持 systemPrompt 由下方纯函数确定性构建，严禁拼接任何动态 Hook 输出以维持 KV Prefix 字节级稳定
    const rawSystemPrompt = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    if (!activePerm && state.mode === "off") {
      const branded = stripPiBranding(rawSystemPrompt);
      return branded !== rawSystemPrompt ? { systemPrompt: branded } : undefined;
    }
    const planMessage = buildPlanModeMessage(activePerm, promptText);
    return { systemPrompt: buildEquaxisSystemPrompt(rawSystemPrompt, { includeControls: true }), ...(planMessage ? { message: planMessage } : {}) };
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
    const turnSpan = services.telemetry.startSpan({ name: `turn ${event.turnIndex}`, kind: "INTERNAL", key: "active-turn", sessionId: ctx?.sessionManager?.getSessionId?.(), attributes: { turnIndex: event.turnIndex, provider: activeModel.provider, model: activeModel.id } });
    trace(ctx, "turn_start", { kind: "lifecycle", turnIndex: event.turnIndex, traceId: turnSpan.traceId, spanId: turnSpan.spanId });
    updateStatus(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    const desktopMode = permMode.sync();
    const sandboxed = desktopMode ? detectCurrentSandbox() : false;
    const effectiveConfig = (desktopMode ? projectReliabilityConfigForMode(config, desktopMode, sandboxed) : config) as Record<string, any>;
    const effectiveMode = desktopMode && isHarnessMode(effectiveConfig.mode) ? effectiveConfig.mode : state.mode;
    if (!desktopMode && effectiveMode === "off") return hooks.onPreToolUse(ctx, event, compactToolInput(event, false));

    const failValidation = (check: { reason?: string }) => {
      trace(ctx, "tool_validation_failed", formatValidationFailureTrace(check, event.toolName, compactToolInput(event, true)));
      state.blockedCalls += 1;
      updateStatus(ctx);
      return { block: true, reason: `Reliability Harness: ${check.reason ?? "validation failed"}` };
    };
    const handlePolicyFailure = (error: unknown, isDangerous: boolean, msg: string) => {
      trace(ctx, "policy_error", { toolName: event.toolName, error: String(error), failClosed: isDangerous });
      if (isDangerous && effectiveMode === "enforce") {
        state.blockedCalls += 1;
        updateStatus(ctx);
        return { block: true, reason: msg };
      }
      return undefined;
    };

    let classification: { risk: string; reason: string; approval: boolean; redactInput?: boolean };
    const inputRecord = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>;
    const rawTargetPath = typeof inputRecord.path === "string" ? inputRecord.path : "";
    try {
      const check = validateAndTrackRepair(loopGuard, {
        toolName: event.toolName, input: event.input, cwd: ctx.cwd, maxRepairAttemptsPerError: effectiveConfig.limits.maxRepairAttemptsPerError, skipStaleGuard: true
      });
      if (!check.ok) return failValidation(check);
      classification = classifyToolCall(event.toolName, event.input, effectiveConfig, ctx.cwd);
    } catch (error) {
      return handlePolicyFailure(error, event.toolName === "bash" || event.toolName === "write" || event.toolName === "edit", "Reliability policy failed; dangerous tool blocked fail-closed");
    }

    if (desktopMode) {
      const outside = rawTargetPath ? isOutsideWorkspace(rawTargetPath, ctx.cwd) : false;
      const desktopEval = evaluateDesktopPermission({ mode: desktopMode, toolName: event.toolName, input: event.input, classification, sandboxed, isOutsideWorkspace: outside });
      if (desktopEval.decision === "deny") return blockToolCall(ctx, event, classification, desktopEval.risk ?? RISK.BLOCKED, desktopEval.reason, { desktopPermissionMode: desktopMode });
      classification = desktopEval.decision === "ask"
        ? { ...classification, risk: desktopEval.risk ?? classification.risk, approval: true, reason: desktopEval.reason || classification.reason }
        : { ...classification, risk: desktopEval.risk ?? classification.risk, approval: false };
    }
    const conn = evaluateConnectorPolicy(event.toolName);
    if (conn.matched && conn.policy === "block") return blockToolCall(ctx, event, classification, RISK.BLOCKED, `Connector "${conn.connector}" policy blocked tool`, { connector: conn.connector, connectorPolicy: "block" });
    if (conn.matched && conn.policy === "ask" && classification.risk !== RISK.BLOCKED) {
      classification = { ...classification, approval: true, reason: `Connector "${conn.connector}" policy requires approval${classification.reason ? `: ${classification.reason}` : ""}` };
    }

    try {
      const staleCheck = validateStaleEditAfterPolicy(loopGuard, {
        toolName: event.toolName, input: event.input, cwd: ctx.cwd, config: effectiveConfig, classification, desktopMode, maxRepairAttemptsPerError: effectiveConfig.limits.maxRepairAttemptsPerError
      });
      if (!staleCheck.ok) return failValidation(staleCheck);
    } catch (error) {
      return handlePolicyFailure(error, event.toolName === "write" || event.toolName === "edit", "Reliability path guard failed; write blocked fail-closed");
    }

    state.lastRisk = classification.risk;
    const limitReason = checkTurnToolLimits(state, effectiveConfig, classification, { deferHighRiskCount: true });
    const containsSecret = classification.redactInput === true;
    const redactedInput = compactToolInput(event, containsSecret);
    const invocation = createToolInvocation({ toolCallId: event.toolCallId, toolName: event.toolName, arguments: redactedInput, risk: classification.risk, reason: classification.reason });
    const decision = { ...invocation, toolCallId: event.toolCallId, toolName: event.toolName, input: redactedInput, risk: classification.risk, reason: classification.reason };

    const brakeCheck = checkCostBrakeBeforeCall({ state, config: effectiveConfig, ctx, classification, effectiveMode });
    if (brakeCheck.blocked) {
      state.blockedCalls += 1;
      const brakeTraceReason = brakeCheck.traceReason ?? "cost brake triggered";
      trace(ctx, "tool_blocked", { ...decision, reason: brakeTraceReason });
      recordBlockedL1(ctx, event, classification, brakeTraceReason);
      updateStatus(ctx);
      return { block: true, reason: brakeCheck.reason ?? "Cost brake triggered" };
    }

    const loopCheck = checkRepeatedCallLimit(loopGuard, {
      toolName: event.toolName,
      input: event.input,
      maxRepeatedCalls: effectiveConfig.limits.maxRepeatedCalls,
      mode: effectiveMode
    });
    if (loopCheck.stopped) {
      state.blockedCalls += 1;
      trace(ctx, "loop_stop_triggered", { ...decision, repeats: loopCheck.repeats, limit: loopCheck.limit });
      recordBlockedL1(ctx, event, classification, `loop stop (${loopCheck.repeats}x)`);
      updateStatus(ctx);
      return { block: true, reason: loopCheck.blockReason ?? "Reliability Harness: repeated call loop detected" };
    }

    if (limitReason && effectiveMode === "enforce") {
      state.blockedCalls += 1;
      trace(ctx, "tool_blocked", { ...decision, reason: limitReason });
      recordBlockedL1(ctx, event, classification, limitReason);
      updateStatus(ctx);
      return { block: true, reason: `Reliability Harness: ${limitReason}` };
    }

    const policyBlocked = classification.risk === RISK.BLOCKED;
    if (policyBlocked && (effectiveMode === "enforce" || containsSecret)) {
      state.blockedCalls += 1;
      trace(ctx, "tool_blocked", decision);
      recordBlockedL1(ctx, event, classification, classification.reason);
      if (ctx.hasUI) ctx.ui.notify(`Harness blocked ${event.toolName}: ${classification.reason}`, "warning");
      updateStatus(ctx);
      return { block: true, reason: `Reliability Harness: ${classification.reason}` };
    }

    if (classification.approval && effectiveMode === "enforce") {
      const approval = await requestToolApproval({
        event, ctx, state, config: effectiveConfig, projectRoot: services.paths.workspace, classification, decision, trace, updateStatus
      });
      if (!approval.approved) return approval.block ?? { block: true, reason: "Reliability Harness: approval denied" };
    }

    const hookBlock = await hooks.onPreToolUse(ctx, event, redactedInput, classification);
    if (hookBlock) return hookBlock;

    if (!recordL1GateDecision({ projectRoot: services.paths.workspace, traceDir: effectiveConfig.traceDir, toolCallId: event.toolCallId, toolName: event.toolName, risk: classification.risk, reason: classification.reason, config: effectiveConfig })) {
      trace(ctx, "l1_audit_write_failed", { toolName: event.toolName });
    }

    snapshotToolCheckpoint({ event, ctx, state, config: effectiveConfig, projectRoot: services.paths.workspace, trace });
    commitHighRiskToolCall(state, classification);
    state.toolCalls += 1;
    state.phase = "executing";
    const capability = capabilityForTool(event.toolName);
    const parentSpanId = services.telemetry.getActiveSpan("active-turn")?.spanId;
    const toolSpan = services.telemetry.startSpan({ name: `execute_tool ${event.toolName}`, kind: "INTERNAL", key: event.toolCallId, ...(parentSpanId ? { parentSpanId } : {}), sessionId: ctx?.sessionManager?.getSessionId?.(), attributes: { toolCallId: event.toolCallId, toolName: event.toolName, risk: classification.risk, capability, provider: activeModel.provider, model: activeModel.id } });
    pending.set(event.toolCallId, { startedAt: performance.now(), risk: classification.risk, reason: classification.reason, capability, toolName: event.toolName });
    trace(ctx, effectiveMode === "audit" && (policyBlocked || limitReason) ? "tool_audit_violation" : "tool_allowed", {
      kind: "policy", status: effectiveMode === "audit" && (policyBlocked || limitReason) ? "blocked" : "ok", traceId: toolSpan.traceId, spanId: toolSpan.spanId, ...(parentSpanId ? { parentSpanId } : {}), ...decision, limitReason
    });
    updateStatus(ctx);
  });

  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    if (!permMode.sync() && state.mode === "off") return hooks.onPostToolUse(ctx, event, event.content, Boolean(event.isError));
    const call = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    if (event.isError) state.failedCalls += 1;
    const readPath = !event.isError && event.toolName === "read" ? (event as unknown as { input?: { path?: unknown } }).input?.path : null;
    if (typeof readPath === "string" && readPath.trim()) {
      recordFileRead(loopGuard, readPath, ctx.cwd, { allowedRoots: config.approval?.externalEditRoots ?? [] });
    }
    state.phase = "planning";
    const durationMs = call ? Math.round(performance.now() - call.startedAt) : null;
    const closedSpan = services.telemetry.endSpan(event.toolCallId, { status: event.isError ? "error" : "ok", ...(durationMs !== null ? { durationMs } : {}) });
    trace(ctx, "tool_result", { kind: "tool", status: event.isError ? "error" : "ok", ...(closedSpan ? { traceId: closedSpan.traceId, spanId: closedSpan.spanId } : {}), toolCallId: event.toolCallId, toolName: event.toolName, isError: Boolean(event.isError), durationMs, risk: call?.risk ?? null, capability: call?.capability ?? capabilityForTool(event.toolName), model: activeModel });
    const contractRes = evaluateToolResultContractFromEvent(event);
    if (contractRes && !contractRes.complete) {
      trace(ctx, "tool_result_contract_failed", { toolCallId: event.toolCallId, toolName: event.toolName, missing: contractRes.missing, warnings: contractRes.warnings, confidence: contractRes.confidence });
    }
    const piGuard = evaluateToolResultPromptInjection(event, config.promptInjection) as { action: string; detected: boolean; audit?: Record<string, unknown>; result?: ToolResultEventResult };
    if (piGuard.detected) {
      if (piGuard.action === "block") state.blockedCalls += 1;
      trace(ctx, "prompt_injection_detected", { toolCallId: event.toolCallId, action: piGuard.action, ...piGuard.audit });
    }
    await hooks.onPostToolUse(ctx, event, piGuard.result?.content ?? event.content, Boolean(piGuard.result?.isError ?? event.isError), durationMs);
    updateStatus(ctx);
    if (piGuard.result) return piGuard.result;
  });

  pi.on("turn_end", async (event, ctx) => {
    state.phase = "complete";
    for (const [toolCallId, item] of pending.entries()) {
      services.telemetry.endSpan(toolCallId, { status: "error", statusMessage: "tool_dropped" });
      trace(ctx, "tool_dropped", { kind: "tool", status: "error", toolCallId, toolName: item.toolName, risk: item.risk });
    }
    pending.clear();
    state.mission.turns += 1;
    state.mission.lastOutcome = state.failedCalls > state.failedCallsAtTurnStart ? "failed" : "ok";
    const turnPermMode = permMode.sync();
    const turnSandboxed = turnPermMode ? detectCurrentSandbox() : false;
    const turnEffectiveCfg = (turnPermMode ? projectReliabilityConfigForMode(config, turnPermMode, turnSandboxed) : config) as Record<string, any>;
    const turnEffectiveMode = turnPermMode && isHarnessMode(turnEffectiveCfg.mode) ? turnEffectiveCfg.mode : state.mode;
    applyCostBrakeAtTurnEnd({ state, config: turnEffectiveCfg, ctx, trace, effectiveMode: turnEffectiveMode });
    const usage = sessionUsageSummary(ctx);
    const closedTurn = services.telemetry.endSpan("active-turn", { status: state.mission.lastOutcome === "failed" ? "error" : "ok", attributes: { costUsd: Number(usage.costUsd.toFixed(4)), usage } });
    trace(ctx, "turn_end", { kind: "llm", ...(closedTurn ? { traceId: closedTurn.traceId, spanId: closedTurn.spanId } : {}), turnIndex: event.turnIndex, evaluation: buildEvalSnapshot(state), mission: state.mission, costUsd: Number(usage.costUsd.toFixed(4)), sessionUsage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheCreationTokens: usage.cacheCreationTokens, totalTokens: usage.totalTokens } });
    saveState();
    updateStatus(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    const activePerm = permMode.sync();
    trace(ctx, "agent_end", { kind: "lifecycle", evaluation: buildEvalSnapshot(state), ...(activePerm ? { permissionMode: activePerm } : {}) });
    await handlePlanModeAgentEnd({ ctx, activeMode: activePerm, sandboxed: detectCurrentSandbox(), baseConfig: config, setActiveMode: permMode.set, trace, updateStatus });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    await hooks.onSessionShutdown(event, ctx);
    const swept = await sweepRegisteredChildren();
    for (const r of swept.results ?? []) {
      services.trace.record(undefined as unknown as ExtensionContext, "process_cleanup_swept", { kind: "sandbox", pid: r.pid, label: r.label, killed: r.killed, reason: r.reason ?? null });
    }
    await services.telemetry.flush();
  });

  pi.on("session_before_fork", async (event, ctx) => requestSessionForkApproval({ event, ctx, config, state, trace }));

  registerHarnessCommands(pi, { getState: () => state, getConfig: () => config, getTraceFile: () => traceFile, getTelemetry: () => services.telemetry, getWorkspace: () => services.paths.workspace, saveState, trace, updateStatus });
  registerPermissionModeCommand(pi, { getActiveMode: permMode.sync, setActiveMode: permMode.set, getConfig: () => config, isSandboxed: detectCurrentSandbox, getState: () => state, trace, updateStatus });
}
