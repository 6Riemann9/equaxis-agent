import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { generateSpanId, resolveGitCommonRoot } from "#observability";
import { evaluateDesktopPermissionMode, isPermissionModeAllowed, projectReliabilityConfigForMode } from "#protocol/permission";
import { evaluateToolResultPromptInjection } from "#protocol/prompt-injection";
import { sweepRegisteredChildren } from "#sandbox/process-tree";
import { detectCurrentSandbox } from "#sandbox/probe";
import { cleanupApprovals } from "../../src/approval-queue.mjs";
import { createExtensionRuntimeServices, getSharedStaleEditGuard } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartText } from "../../src/pi-event-utils.mjs";
import { RISK, classifyToolCall, isOutsideWorkspace } from "../../src/policy.mjs";
import { createToolInvocation } from "../../src/tool-contract.mjs";
import { createHarnessRunController, recordL1GateDecision, requestSessionForkApproval, requestToolApproval } from "../../src/harness/approval-flow.mjs";
import { annotateToolTiming, evaluateBudgetWatermark, mergeBudgetMessage, applyCostBrakeAtTurnEnd, checkCostBrakeBeforeCall, checkTurnToolLimits, commitHighRiskToolCall, sessionUsageSummary } from "../../src/harness/budget-guard.mjs";
import { checkRepeatedCallLimit, createLoopGuardState, evaluateConnectorPolicy, evaluateToolResultContractFromEvent, extractMutationTargetPaths, extractToolErrorSignature, formatValidationFailureTrace, observeToolResultForLoopGuardDetailed, resetLoopGuardRun, resetLoopGuardTurn, syncStaleEditAfterToolResult, updateTurnProgress, validateAndTrackRepair, validateStaleEditAfterPolicy } from "../../src/harness/loop-guard.mjs";
import { buildPlanModeMessage, createPermissionModeController, handlePlanModeAgentEnd, registerPermissionModeCommand, resolveEffectiveShellSandboxed } from "../../src/harness/permission-cli.mjs";
import { STATE_ENTRY, buildEvalSnapshot, capabilityForTool, classifyTurnErrorClass, compactToolInput, createStatePersistController, currentModelFromContext, initialHarnessState, isHarnessMode, reactivateMissionForRun, registerHarnessCommands, resolveEffectiveSettledAborted, restoreHarnessState, settleMissionOnAgentSettled, snapshotToolCheckpoint, updateMissionFromPrompt } from "../../src/harness/session-state.mjs";
import { buildEquaxisSystemPrompt, compactColdStartSkillsSection, stripPiBranding } from "../../src/harness/system-prompt.mjs";
import { resolveRetiredSkillNamesForWorkspace } from "../../src/skill-store.mjs";
import { createHarnessHooksRunner } from "../../src/harness/hooks-bridge.mjs";
import { createTurnTraceRouter } from "../../src/harness/trace-router.mjs";

const evaluateDesktopPermission = evaluateDesktopPermissionMode as (opts: Record<string, unknown>) => { allowed: boolean; decision: "allow" | "ask" | "deny"; mode: string; risk: string; reason: string };
const STATUS_KEY = "equaxis";

export default function reliabilityHarness(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "reliability", pi });
  let config = services.config.reliability as Record<string, any>;
  let state = initialHarnessState(isHarnessMode(config.mode) ? config.mode : "enforce");
  let traceFile = services.paths.telemetryFile;
  const pending = new Map<string, { queuedAt: number; execStartedAt: number; execStarted: boolean; approvalWaitMs: number; risk: string; reason: string; capability: string; toolName: string; confirmWrite?: () => void }>();
  const loopGuard = createLoopGuardState({ staleEdit: getSharedStaleEditGuard(services.cwd) });
  const permMode = createPermissionModeController();
  let activeModel = { provider: "unknown", id: "unknown" }, blockedCallsAtTurnStart = 0, agentRunActive = false, agentRunEnded = false, toolCallsThisStep = 0, lastFailedTurnEntryId: string | undefined, compactionFailedSinceLastTurn = false, lastUserPrompt = "", turnHasTodoPlan = false, cachedRetiredSkillNames = new Set<string>();
  const runCtl = createHarnessRunController({ services, getState: () => state }), traceRouter = createTurnTraceRouter();
  const { trace, attachSignalWatcher, detachSignalWatcher, resetRun, recordAbortOnce } = runCtl;
  const resetRunLimits = () => {
    state.toolCallsThisTurn = 0; state.highRiskCallsThisTurn = 0;
    state.batchApprovedTurn = false; (state as Record<string, any>).denyRephraseCountThisTurn = 0;
  };

  pi.registerFlag("equaxis-mode", { description: "Equaxis governance mode: enforce, audit, or off", type: "string" });

  const updateStatus = (ctx: ExtensionContext) => services.status.set(ctx, STATUS_KEY, `Equaxis ${state.mode}${permMode.get() ? ` (${permMode.get()})` : ""} · ${state.phase}${state.lastRisk === RISK.LOW ? "" : ` · ${state.lastRisk}`} · blocked ${state.blockedCalls}`);
  const statePersist = createStatePersistController({ append: (snap) => pi.appendEntry(STATE_ENTRY, snap) }); statePersist.reset(state);
  const saveState = () => statePersist.maybeSave(state, { force: true });
  const recordBlockedL1 = (ctx: ExtensionContext, event: { toolCallId: string; toolName: string }, classification: { risk: string; reason: string }, blockReason: string) => {
    if (!recordL1GateDecision({ projectRoot: services.paths.workspace, traceDir: config.traceDir, toolCallId: event.toolCallId, toolName: event.toolName, risk: classification.risk, reason: `blocked: ${blockReason.slice(0, 200)}`, config, sessionId: ctx?.sessionManager?.getSessionId?.(), decision: "block" })) trace(ctx, "l1_audit_write_failed", { kind: "policy", level: "warn", toolName: event.toolName, toolCallId: event.toolCallId });
  };
  const blockToolCall = (ctx: ExtensionContext, event: { toolCallId: string; toolName: string }, classification: { risk: string; reason: string }, risk: string, reason: string, extra: Record<string, unknown> = {}) => {
    state.lastRisk = risk; state.blockedCalls += 1; runCtl.markBlock();
    trace(ctx, "tool_blocked", { kind: "policy", level: "warn", status: "blocked", target: event.toolName, toolCallId: event.toolCallId, toolName: event.toolName, risk: state.lastRisk, reason, ...extra });
    recordBlockedL1(ctx, event, classification, reason);
    if (ctx.hasUI) ctx.ui.notify(`Harness blocked ${event.toolName}: ${reason}`, "warning");
    updateStatus(ctx);
    return { block: true as const, reason: `Reliability Harness: ${reason}` };
  };
  const applyPromptOptions = (opts: Record<string, any>, raw: string, includeControls: boolean) => {
    const cwd = services.paths.workspace;
    const maxContextTokens = services.config.skills?.maxContextTokens;
    if (opts.customPrompt) opts.customPrompt = stripPiBranding(String(opts.customPrompt));
    else {
      const tools = raw.match(/<tools>\n([\s\S]*?)\n<\/tools>/)?.[1];
      const rules = raw.match(/<rules>\n([\s\S]*?)\n<\/rules>/)?.[1];
      opts.customPrompt = stripPiBranding(raw.split(/\n\n<(?:tools|rules|docs|addendum|project_context|skills|cwd)>/)[0]);
      opts.sections = { ...(tools ? { tools: stripPiBranding(tools) } : {}), ...(rules ? { rules: stripPiBranding(rules) } : {}), ...(opts.sections ?? {}) };
    }
    if (opts.appendSystemPrompt) opts.appendSystemPrompt = stripPiBranding(String(opts.appendSystemPrompt));
    if (raw.includes("<available_skills>")) {
      const compacted = compactColdStartSkillsSection(raw, { cwd, maxContextTokens, excludeSkillNames: cachedRetiredSkillNames });
      if (compacted !== raw) {
        const inner = compacted.match(/<skills>\n?([\s\S]*?)\n?<\/skills>/)?.[1]?.trim();
        if (!inner) { opts.skills = []; delete opts.sections?.skills; }
        else opts.sections = { ...(opts.sections ?? {}), skills: inner };
      }
    }
    if (includeControls) {
      const controls = buildEquaxisSystemPrompt(raw, { includeControls: true, cwd, maxContextTokens, excludeSkillNames: cachedRetiredSkillNames }).match(/<equaxis_controls>\n?([\s\S]*?)\n?<\/equaxis_controls>/)?.[1]?.trim();
      if (controls) opts.sections = { ...(opts.sections ?? {}), equaxis_controls: controls };
    } else delete opts.sections?.equaxis_controls;
  };
  const hooks = createHarnessHooksRunner({ getDefaultCwd: () => services.paths.workspace, trace, blockToolCall, blockedRisk: RISK.BLOCKED });

  pi.on("session_start", async (event, ctx) => {
    config = services.configure(ctx.cwd).reliability; traceFile = services.paths.telemetryFile;
    cachedRetiredSkillNames = resolveRetiredSkillNamesForWorkspace(services.paths.workspace, services.config.skills?.rootDir);
    try { cleanupApprovals(services.paths.workspace, config.traceDir); } catch { /* catch-ok: best effort stale approval cleanup */ }
    state = restoreHarnessState(ctx, config.mode); statePersist.reset(state);
    const cliMode = pi.getFlag("equaxis-mode");
    if (isHarnessMode(cliMode)) state.mode = cliMode;
    agentRunActive = false; agentRunEnded = false; toolCallsThisStep = 0; resetRunLimits(); lastFailedTurnEntryId = undefined; compactionFailedSinceLastTurn = false; lastUserPrompt = ""; turnHasTodoPlan = false; pending.clear(); traceRouter.clear(); resetRun(); detachSignalWatcher();
    loopGuard.staleEdit = getSharedStaleEditGuard(services.paths.workspace); resetLoopGuardRun(loopGuard);
    activeModel = currentModelFromContext(ctx); const activePerm = permMode.sync();
    trace(ctx, "session_start", { kind: "lifecycle", spanId: generateSpanId(), reason: event.reason, traceFile, cwd: services.paths.workspace, gitRoot: resolveGitCommonRoot(services.paths.workspace), profile: services.config.runtime.profile, ...(activePerm ? { permissionMode: activePerm } : {}) });
    updateStatus(ctx);
    await hooks.onSessionStart(event, ctx, { harnessMode: state.mode, profile: services.config.runtime.profile, permissionMode: activePerm });
  });
  pi.on("session_tree", async (_event, ctx) => { state = restoreHarnessState(ctx, config.mode); statePersist.reset(state); agentRunActive = false; agentRunEnded = false; toolCallsThisStep = 0; resetRunLimits(); lastFailedTurnEntryId = undefined; compactionFailedSinceLastTurn = false; lastUserPrompt = ""; turnHasTodoPlan = false; traceRouter.clear(); resetLoopGuardRun(loopGuard); trace(ctx, "state_reconstructed", { kind: "lifecycle", source: "session_tree" }); updateStatus(ctx); });
  pi.on("session_compact_failed", async () => { compactionFailedSinceLastTurn = true; });
  pi.on("message_start", async (event, ctx) => { const msg = event?.message as { role?: string; content?: unknown } | undefined; if (msg?.role === "user") { turnHasTodoPlan = false; const txt = typeof msg.content === "string" ? msg.content : Array.isArray(msg.content) ? msg.content.map((b: { type?: string; text?: string }) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n") : ""; if (txt.trim()) lastUserPrompt = txt; } traceRouter.handleMessageStart({ message: event?.message, telemetry: services.telemetry, traceFn: trace, ctx }); });
  pi.on("input", async (event, ctx) => { attachSignalWatcher(ctx); if (event.streamingBehavior === "steer") { runCtl.setAbortReason("steer"); recordAbortOnce(ctx, "steer", { inputBehavior: "steer", inputSource: event.source }); } });
  pi.on("agent_start", async (_event, ctx) => { agentRunActive = true; agentRunEnded = false; toolCallsThisStep = 0; resetRunLimits(); lastFailedTurnEntryId = undefined; compactionFailedSinceLastTurn = false; turnHasTodoPlan = false; resetRun(); resetLoopGuardRun(loopGuard); reactivateMissionForRun(state); attachSignalWatcher(ctx); });

  const resolveGovernance = (perm = permMode.sync()) => {
    const constraints = config?.permissionModeConstraints && typeof config.permissionModeConstraints === "object" && !Array.isArray(config.permissionModeConstraints) ? config.permissionModeConstraints : undefined;
    const sandboxed = perm ? detectCurrentSandbox() : false;
    const effectiveCfg = (perm ? projectReliabilityConfigForMode(config, perm, sandboxed) : config) as Record<string, any>;
    const effectiveMode = perm && isHarnessMode(effectiveCfg.mode) ? effectiveCfg.mode : state.mode;
    return { activePerm: perm, constraints, sandboxed, effectiveCfg, effectiveMode, isZen: perm === "zen" && isPermissionModeAllowed("zen", constraints).allowed };
  };

  pi.on("before_agent_start", async (event, ctx) => {
    attachSignalWatcher(ctx);
    const gov = resolveGovernance(); const activePerm = gov.activePerm;
    const promptText = beforeAgentStartText(event);
    lastUserPrompt = promptText;
    trace(ctx, "agent_requested", { kind: "lifecycle", promptLength: promptText.length, messageType: event.messageType, ...(activePerm ? { permissionMode: activePerm } : {}) });
    updateMissionFromPrompt(state, promptText);
    if (state.mission.objective && state.mission.status !== "active") state.mission.status = "active";
    await hooks.onBeforeAgentStart(event, ctx, { promptText, permissionMode: activePerm });
    // 优先通过 Pi 1.8.0 结构化 systemPromptOptions 原地修改，避免返回 systemPrompt 触发 forceSystemPrompt 拍扁增量 toolsAdded 击穿 KV-Cache
    const rawSystemPrompt = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    const promptOpts = (event as { systemPromptOptions?: Record<string, any> }).systemPromptOptions;
    const isOff = !activePerm && state.mode === "off";
    const planMessage = isOff ? null : mergeBudgetMessage(buildPlanModeMessage(activePerm, promptText), evaluateBudgetWatermark({ state, config: gov.effectiveCfg, ctx, effectiveMode: gov.effectiveMode, isZen: gov.isZen }));
    if (promptOpts && typeof promptOpts === "object") {
      applyPromptOptions(promptOpts, rawSystemPrompt, !isOff);
      return planMessage ? { message: planMessage } : undefined;
    }
    if (isOff) {
      const branded = stripPiBranding(rawSystemPrompt);
      return branded !== rawSystemPrompt ? { systemPrompt: branded } : undefined;
    }
    return { systemPrompt: buildEquaxisSystemPrompt(rawSystemPrompt, { includeControls: true, cwd: services.paths.workspace, maxContextTokens: services.config.skills?.maxContextTokens, excludeSkillNames: cachedRetiredSkillNames }), ...(planMessage ? { message: planMessage } : {}) };
  });

  pi.on("model_select", async (event) => { activeModel = { provider: event.model.provider, id: event.model.id }; });

  pi.on("turn_start", async (event, ctx) => {
    if (agentRunEnded) { agentRunEnded = false; agentRunActive = false; resetRun(); }
    if (!agentRunActive) resetRunLimits();
    compactionFailedSinceLastTurn = false; reactivateMissionForRun(state); attachSignalWatcher(ctx);
    state.turnCount += 1; state.phase = "planning"; toolCallsThisStep = 0;
    state.failedCallsAtTurnStart = state.failedCalls; blockedCallsAtTurnStart = state.blockedCalls;
    resetLoopGuardTurn(loopGuard, { preserveConsecutiveCalls: true });
    const turnSpan = services.telemetry.startSpan({ name: `turn ${event.turnIndex}`, kind: "INTERNAL", key: "active-turn", sessionId: ctx?.sessionManager?.getSessionId?.(), attributes: { turnIndex: event.turnIndex, provider: activeModel.provider, model: activeModel.id } });
    if (traceRouter.hasPendingRoutes()) traceRouter.stageTurnStart({ ctx, turnIndex: event.turnIndex, turnSpan });
    else trace(ctx, "turn_start", { kind: "lifecycle", turnIndex: event.turnIndex, traceId: turnSpan.traceId, spanId: turnSpan.spanId });
    updateStatus(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    traceRouter.flushPendingTurnStart(trace, services.telemetry);
    const queuedAt = performance.now();
    attachSignalWatcher(ctx);
    try {
      const gov = resolveGovernance(); const { activePerm: desktopMode, sandboxed, effectiveCfg: effectiveConfig, effectiveMode, constraints, isZen } = gov;
      if (!desktopMode && effectiveMode === "off") return hooks.onPreToolUse(ctx, event, compactToolInput(event, false));

      const failValidation = (check: { reason?: string }) => {
        trace(ctx, "tool_validation_failed", { kind: "policy", level: "warn", status: "blocked", target: event.toolName, toolCallId: event.toolCallId, ...formatValidationFailureTrace(check, event.toolName, compactToolInput(event, true)) });
        state.blockedCalls += 1; runCtl.markBlock(); updateStatus(ctx);
        return { block: true, reason: `Reliability Harness: ${check.reason ?? "validation failed"}` };
      };
      const handlePolicyFailure = (error: unknown, isDangerous: boolean, msg: string) => {
        const failBlocked = isDangerous && effectiveMode === "enforce";
        trace(ctx, "policy_error", { kind: "policy", level: "error", status: failBlocked ? "blocked" : "error", target: event.toolName, toolCallId: event.toolCallId, toolName: event.toolName, error: String(error), failClosed: isDangerous });
        if (failBlocked) { state.blockedCalls += 1; runCtl.markBlock(); updateStatus(ctx); return { block: true, reason: msg }; }
        return undefined;
      };

      let classification: { risk: string; reason: string; approval: boolean; redactInput?: boolean; ruleId?: string; hasWriteTarget?: boolean };
      try {
        const check = validateAndTrackRepair(loopGuard, { toolName: event.toolName, input: event.input, cwd: ctx.cwd, maxRepairAttemptsPerError: effectiveConfig.limits.maxRepairAttemptsPerError, skipStaleGuard: true });
        if (!check.ok) return failValidation(check);
        classification = classifyToolCall(event.toolName, event.input, effectiveConfig, ctx.cwd);
      } catch (error) {
        return handlePolicyFailure(error, event.toolName === "bash" || event.toolName === "write" || event.toolName === "edit", "Reliability policy failed; dangerous tool blocked fail-closed");
      }

      if (desktopMode) {
        const outside = extractMutationTargetPaths(event.toolName, event.input).some((p) => isOutsideWorkspace(p, ctx.cwd));
        const shellSandboxed = resolveEffectiveShellSandboxed({ cwd: ctx.cwd || services.paths.workspace, desktopMode, processSandboxed: sandboxed });
        const desktopEval = evaluateDesktopPermission({ mode: desktopMode, toolName: event.toolName, input: event.input, classification, sandboxed, shellSandboxed, isOutsideWorkspace: outside, ...(Array.isArray(constraints?.allowedPermissionModes) ? { allowedPermissionModes: constraints.allowedPermissionModes } : {}), disableZen: constraints?.disableZen === true, disableBypass: constraints?.disableBypass === true });
        if (desktopEval.decision === "deny") return blockToolCall(ctx, event, classification, desktopEval.risk ?? RISK.BLOCKED, desktopEval.reason, { desktopPermissionMode: desktopMode });
        classification = desktopEval.decision === "ask"
          ? { ...classification, risk: desktopEval.risk ?? classification.risk, approval: true, reason: desktopEval.reason || classification.reason }
          : { ...classification, risk: desktopEval.risk ?? classification.risk, approval: false };
      }
      const conn = evaluateConnectorPolicy(event.toolName);
      if (!isZen && conn.matched && conn.policy === "block") return blockToolCall(ctx, event, classification, RISK.BLOCKED, `Connector "${conn.connector}" policy blocked tool`, { connector: conn.connector, connectorPolicy: "block" });
      if (!isZen && conn.matched && conn.policy === "ask" && classification.risk !== RISK.BLOCKED) {
        classification = { ...classification, approval: true, reason: `Connector "${conn.connector}" policy requires approval${classification.reason ? `: ${classification.reason}` : ""}` };
      }

      try {
        const staleCheck = validateStaleEditAfterPolicy(loopGuard, { toolName: event.toolName, input: event.input, cwd: ctx.cwd, config: effectiveConfig, classification, desktopMode, maxRepairAttemptsPerError: effectiveConfig.limits.maxRepairAttemptsPerError });
        if (!staleCheck.ok) return failValidation(staleCheck);
      } catch (error) {
        return handlePolicyFailure(error, event.toolName === "write" || event.toolName === "edit", "Reliability path guard failed; write blocked fail-closed");
      }

      state.lastRisk = classification.risk;
      const limitReason = checkTurnToolLimits(state, effectiveConfig, classification, { deferHighRiskCount: true });
      toolCallsThisStep += 1;
      const containsSecret = classification.redactInput === true;
      const redactedInput = compactToolInput(event, containsSecret);
      const turnSpan = services.telemetry.getActiveSpan("active-turn");
      const parentSpanId = turnSpan?.spanId;
      // 保留 arguments 单份脱敏摘要，不再重复写入冗余 decision.input
      const invocation = createToolInvocation({ toolCallId: event.toolCallId, toolName: event.toolName, arguments: redactedInput, risk: classification.risk, reason: classification.reason });
      const decision = { ...invocation, toolCallId: event.toolCallId, toolName: event.toolName, target: event.toolName, ...(turnSpan ? { traceId: turnSpan.traceId, parentSpanId: turnSpan.spanId } : {}), risk: classification.risk, reason: classification.reason };

      const rejectTool = (evName: string, returnMsg: string, l1Reason: string, extra: Record<string, unknown> = {}, notifyUi = false) => {
        state.blockedCalls += 1; runCtl.markBlock();
        trace(ctx, evName, { kind: "policy", level: "warn", status: "blocked", ...decision, ...extra });
        recordBlockedL1(ctx, event, classification, l1Reason);
        if (notifyUi && ctx.hasUI) ctx.ui.notify(`Harness blocked ${event.toolName}: ${l1Reason}`, "warning");
        updateStatus(ctx);
        return { block: true, reason: returnMsg };
      };

      const brakeCheck = isZen ? null : checkCostBrakeBeforeCall({ state, config: effectiveConfig, ctx, classification, effectiveMode, isZen });
      if (brakeCheck?.blocked) return rejectTool("tool_blocked", brakeCheck.reason ?? "Cost brake triggered", brakeCheck.traceReason ?? "cost brake triggered", { reason: brakeCheck.traceReason ?? "cost brake triggered" });
      const loopCheck = isZen ? null : checkRepeatedCallLimit(loopGuard, { toolName: event.toolName, input: event.input, maxRepeatedCalls: effectiveConfig.limits.maxRepeatedCalls, mode: effectiveMode });
      if (loopCheck?.stopped) return rejectTool("loop_stop_triggered", loopCheck.blockReason ?? "Reliability Harness: repeated call loop detected", `loop stop (${loopCheck.repeats}x)`, { repeats: loopCheck.repeats, limit: loopCheck.limit });
      if (!isZen && limitReason && effectiveMode === "enforce") return rejectTool("tool_blocked", `Reliability Harness: ${limitReason}`, limitReason, { reason: limitReason });

      const policyBlocked = classification.risk === RISK.BLOCKED;
      if (!isZen && policyBlocked && (effectiveMode === "enforce" || containsSecret)) return rejectTool("tool_blocked", `Reliability Harness: ${classification.reason}`, classification.reason, {}, true);

      let approvalWaitMs = 0;
      if (classification.approval && (effectiveMode === "enforce" || event.toolName === "schedule_manage")) {
        let approval: { approved: boolean; durationMs?: number; block?: { block: true; reason: string } };
        try {
          approval = (await requestToolApproval({ event, ctx, state, config: effectiveConfig, projectRoot: services.paths.workspace, classification, decision, trace, updateStatus })) as typeof approval;
        } catch (err) {
          state.phase = pending.size > 0 ? "executing" : "planning";
          return rejectTool("approval_cancelled", `Reliability Harness: approval failed (${err instanceof Error ? err.message : String(err)})`, "approval transport error", { error: String(err) });
        }
        if (!approval.approved) {
          if (state.phase === "awaiting_approval" || pending.size > 0) state.phase = pending.size > 0 ? "executing" : "planning";
          runCtl.markBlock();
          return approval.block ?? { block: true, reason: "Reliability Harness: approval denied" };
        }
        approvalWaitMs = typeof approval.durationMs === "number" ? approval.durationMs : 0;
      }

      const hookBlock = await hooks.onPreToolUse(ctx, event, redactedInput, classification);
      if (hookBlock) { runCtl.markBlock(); return hookBlock; }
      if (!recordL1GateDecision({ projectRoot: services.paths.workspace, traceDir: effectiveConfig.traceDir, toolCallId: event.toolCallId, toolName: event.toolName, risk: classification.risk, reason: classification.reason, config: effectiveConfig, sessionId: ctx?.sessionManager?.getSessionId?.(), decision: "allow", traceId: turnSpan?.traceId })) {
        trace(ctx, "l1_audit_write_failed", { kind: "policy", level: "warn", toolName: event.toolName, toolCallId: event.toolCallId });
      }
      const confirmWrite = snapshotToolCheckpoint({ event, ctx, state, config: effectiveConfig, projectRoot: services.paths.workspace, trace });
      commitHighRiskToolCall(state, classification);
      state.toolCalls += 1; state.phase = "executing";
      const capability = capabilityForTool(event.toolName);
      const toolSpan = services.telemetry.startSpan({ name: `execute_tool ${event.toolName}`, kind: "INTERNAL", key: event.toolCallId, ...(parentSpanId ? { parentSpanId } : {}), sessionId: ctx?.sessionManager?.getSessionId?.(), attributes: { toolCallId: event.toolCallId, toolName: event.toolName, risk: classification.risk, capability, provider: activeModel.provider, model: activeModel.id } });
      pending.set(event.toolCallId, { queuedAt, execStartedAt: performance.now(), execStarted: false, approvalWaitMs, risk: classification.risk, reason: classification.reason, capability, toolName: event.toolName, confirmWrite });
      trace(ctx, effectiveMode === "audit" && (policyBlocked || limitReason) ? "tool_audit_violation" : "tool_allowed", { kind: "policy", status: effectiveMode === "audit" && (policyBlocked || limitReason) ? "blocked" : "ok", traceId: toolSpan.traceId, spanId: toolSpan.spanId, ...(parentSpanId ? { parentSpanId } : {}), ...decision, limitReason });
      updateStatus(ctx);
    } finally { runCtl.advanceBatchStarts(pending); }
  });

  pi.on("tool_execution_start", async (event) => { const item = pending.get(event.toolCallId); if (item) { item.execStarted = true; item.execStartedAt = performance.now(); } });

  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    const gov = resolveGovernance(); const activePerm = gov.activePerm;
    if (!activePerm && state.mode === "off") return hooks.onPostToolUse(ctx, event, event.content, Boolean(event.isError));
    const now = performance.now(); const call = pending.get(event.toolCallId); pending.delete(event.toolCallId);
    const aborted = runCtl.isAbortedTool(event, ctx);
    if (!aborted && !event.isError) { call?.confirmWrite?.(); if (event.toolName === "todo_write") turnHasTodoPlan = true; }
    if (event.isError && !aborted) { state.failedCalls += 1; runCtl.markFailure(); }
    if (!aborted) syncStaleEditAfterToolResult(loopGuard, event, ctx.cwd, config.approval?.externalEditRoots ?? []);
    const execEstMs = call ? Math.max(0, Math.round(now - call.execStartedAt)) : null;
    const closedSpan = services.telemetry.endSpan(event.toolCallId, { status: event.isError && !aborted ? "error" : "ok", ...(execEstMs !== null ? { durationMs: execEstMs } : {}) });
    const { execDurationMs, payload } = runCtl.buildToolResultRecord({ event, call, closedSpan, aborted, activeModel, capability: call?.capability ?? capabilityForTool(event.toolName), now });
    const errorSignature = event.isError && !aborted ? extractToolErrorSignature(event) : null;
    // 先于 state.phase 切回 planning 发事件，避免 tool_result 自身错标为 planning
    trace(ctx, "tool_result", errorSignature ? { ...payload, errorSignature } : payload);
    state.phase = pending.size === 0 ? "planning" : "executing";
    const contractRes = evaluateToolResultContractFromEvent(event);
    if (contractRes && !contractRes.complete) trace(ctx, "tool_result_contract_failed", { kind: "tool", level: "warn", target: event.toolName, toolCallId: event.toolCallId, toolName: event.toolName, missing: contractRes.missing, warnings: contractRes.warnings, confidence: contractRes.confidence });
    const piGuard = evaluateToolResultPromptInjection(event, gov.effectiveCfg.promptInjection) as { action: string; detected: boolean; audit?: Record<string, unknown>; result?: ToolResultEventResult };
    if (piGuard.detected) {
      if (piGuard.action === "block") { state.blockedCalls += 1; runCtl.markBlock(); }
      trace(ctx, "prompt_injection_detected", { kind: "policy", level: "warn", status: piGuard.action === "block" ? "blocked" : "ok", target: event.toolName, toolCallId: event.toolCallId, action: piGuard.action, ...piGuard.audit });
    }
    if (!aborted) await hooks.onPostToolUse(ctx, event, piGuard.result?.content ?? event.content, Boolean(piGuard.result?.isError ?? event.isError), execDurationMs);
    updateStatus(ctx);
    const loopObservation = observeToolResultForLoopGuardDetailed(loopGuard, { event, execDurationMs, aborted });
    for (const iv of loopObservation.interventions) trace(ctx, "loop_guard_intervention", { kind: "diagnostic", level: "warn", target: event.toolName, toolName: event.toolName, toolCallId: event.toolCallId, interventionKind: iv.kind, detail: iv.detail, ...(iv.signature ? { errorSignature: iv.signature } : {}), ...(closedSpan ? { traceId: closedSpan.traceId, spanId: closedSpan.spanId } : {}) });
    return annotateToolTiming({ event, config: gov.effectiveCfg, state, ctx, execDurationMs, result: piGuard.result, aborted, blocked: piGuard.action === "block", loopGuidance: loopObservation.guidance, effectiveMode: gov.effectiveMode, isZen: gov.isZen }) as ToolResultEventResult | undefined;
  });

  pi.on("turn_end", async (event, ctx) => {
    traceRouter.flushPendingTurnStart(trace, services.telemetry); state.phase = "complete";
    const activeTurn = services.telemetry.getActiveSpan("active-turn");
    for (const [toolCallId, item] of pending.entries()) {
      const droppedSpan = services.telemetry.endSpan(toolCallId, { status: "error", statusMessage: "tool_dropped" });
      trace(ctx, "tool_dropped", { kind: "tool", level: "warn", status: "error", target: item.toolName, toolCallId, toolName: item.toolName, risk: item.risk, ...(droppedSpan ? { traceId: droppedSpan.traceId, spanId: droppedSpan.spanId, ...(droppedSpan.parentSpanId ?? activeTurn?.spanId ? { parentSpanId: droppedSpan.parentSpanId ?? activeTurn?.spanId } : {}) } : {}) });
    }
    pending.clear(); state.mission.turns += 1;
    const stopReason = String((event as { message?: { stopReason?: string } })?.message?.stopReason ?? "");
    const rawErr = (event as { message?: { errorMessage?: unknown } })?.message?.errorMessage;
    const errorMessage = typeof rawErr === "string" && rawErr.trim() ? rawErr.trim().slice(0, 300) : undefined;
    const deltaFailed = state.failedCalls - state.failedCallsAtTurnStart;
    const outcome = runCtl.resolveTurnEndOutcome({ deltaFailed, deltaBlocked: state.blockedCalls - blockedCallsAtTurnStart, toolCallsThisTurn: toolCallsThisStep, ctx, stopReason, prevOutcome: state.mission.lastOutcome }) as "ok" | "failed" | "blocked" | "aborted";
    const errorClass = classifyTurnErrorClass({ errorMessage, stopReason, outcome, deltaFailed });
    const progress = updateTurnProgress(loopGuard, { failedCallsThisTurn: deltaFailed, hadProgress: loopGuard.madeProgressThisTurn, maxConsecutiveFailedTurns: config.limits?.maxConsecutiveFailedTurns ?? 3 });
    if (progress.noProgress) trace(ctx, "turn_no_progress", { kind: "diagnostic", level: "warn", turnIndex: event.turnIndex, consecutiveFailedTurns: progress.consecutiveFailedTurns, ...(activeTurn ? { traceId: activeTurn.traceId, spanId: activeTurn.spanId } : {}) });
    state.mission.lastOutcome = outcome;
    const turnGov = resolveGovernance(); applyCostBrakeAtTurnEnd({ state, config: turnGov.effectiveCfg, ctx, trace, effectiveMode: turnGov.effectiveMode, isZen: turnGov.isZen });
    const usage = sessionUsageSummary(ctx);
    const closedTurn = services.telemetry.endSpan("active-turn", { status: outcome === "failed" ? "error" : "ok", attributes: { costUsd: Number(usage.costUsd.toFixed(4)), usage, ...(errorClass ? { errorClass } : {}) } });
    const llmPayloadRecordId = closedTurn ? services.llmPayloads?.getRecordIdForTurnSpan?.(closedTurn.spanId) : undefined;
    const turnPointerEv = event as { messageEntryId?: unknown; toolResultEntryIds?: unknown };
    const messageEntryId = typeof turnPointerEv?.messageEntryId === "string" && turnPointerEv.messageEntryId.trim() ? turnPointerEv.messageEntryId.trim() : undefined;
    lastFailedTurnEntryId = (outcome === "failed" || Boolean(errorMessage) || stopReason === "error") ? messageEntryId : undefined;
    const toolResultEntryIds = Array.isArray(turnPointerEv?.toolResultEntryIds) ? turnPointerEv.toolResultEntryIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()) : [];
    trace(ctx, "turn_end", { kind: "llm", ...(closedTurn ? { traceId: closedTurn.traceId, spanId: closedTurn.spanId } : {}), turnIndex: event.turnIndex, ...(llmPayloadRecordId ? { llmPayloadRecordId } : {}), ...(messageEntryId ? { messageEntryId } : {}), ...(toolResultEntryIds.length > 0 ? { toolResultEntryIds } : {}), ...(stopReason ? { stopReason } : {}), ...(errorClass ? { errorClass } : {}), ...(errorMessage ? { error: errorMessage } : {}), evaluation: buildEvalSnapshot(state), mission: state.mission, costUsd: Number(usage.costUsd.toFixed(4)), sessionUsage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheCreationTokens: usage.cacheCreationTokens, totalTokens: usage.totalTokens } });
    statePersist.maybeSave(state); updateStatus(ctx);
  });

  const applyActivePermMode = (nextMode: string | null) => { if (nextMode) process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = nextMode; permMode.set(nextMode); permMode.sync(); };

  pi.on("agent_end", async (event, ctx) => {
    traceRouter.flushPendingTurnStart(trace, services.telemetry);
    const activePerm = permMode.sync(); const willRetry = (event as { willRetry?: boolean } | undefined)?.willRetry === true;
    const endAborted = runCtl.isRunAborted() || (Array.isArray(event?.messages) && (event.messages.at(-1) as { stopReason?: string } | undefined)?.stopReason === "aborted");
    if (!willRetry && state.mission.status === "active") state.mission.status = endAborted ? "aborted" : state.mission.lastOutcome === "failed" ? "failed" : state.mission.lastOutcome === "blocked" ? "blocked" : "completed";
    trace(ctx, "agent_end", { kind: "lifecycle", ...(willRetry ? { willRetry: true } : {}), evaluation: buildEvalSnapshot(state), mission: state.mission, ...(activePerm ? { permissionMode: activePerm } : {}) });
    if (willRetry) { statePersist.flushIfDirty(state); return; }
    await handlePlanModeAgentEnd({ ctx, activeMode: activePerm, sandboxed: detectCurrentSandbox(), baseConfig: config, setActiveMode: applyActivePermMode, trace, updateStatus, event, userPrompt: lastUserPrompt, hasTodoPlan: turnHasTodoPlan, aborted: endAborted });
    statePersist.flushIfDirty(state); agentRunEnded = true; agentRunActive = false;
  });

  pi.on("agent_settled", async (event, ctx) => {
    traceRouter.flushPendingTurnStart(trace, services.telemetry);
    const effectiveAborted = resolveEffectiveSettledAborted({ eventAborted: Boolean(event.aborted), compactionFailed: compactionFailedSinceLastTurn, lastFailedTurnEntryId, branch: ctx?.sessionManager?.getBranch?.() });
    if (effectiveAborted && !runCtl.hasRecordedAbort()) recordAbortOnce(ctx, runCtl.getAbortReason() ?? "user_stop", { source: "agent_settled" });
    settleMissionOnAgentSettled(state, effectiveAborted); statePersist.flushIfDirty(state); agentRunEnded = false; agentRunActive = false; toolCallsThisStep = 0; resetRunLimits(); lastFailedTurnEntryId = undefined; compactionFailedSinceLastTurn = false; lastUserPrompt = ""; turnHasTodoPlan = false; resetRun();
  });

  pi.on("session_shutdown", async (event, ctx) => {
    statePersist.flushIfDirty(state); detachSignalWatcher(); await hooks.onSessionShutdown(event, ctx);
    for (const r of (await sweepRegisteredChildren()).results ?? []) services.trace.record(undefined as unknown as ExtensionContext, "process_cleanup_swept", { kind: "sandbox", pid: r.pid, label: r.label, killed: r.killed, reason: r.reason ?? null });
    await services.telemetry.flush();
  });

  pi.on("session_before_fork", async (event, ctx) => requestSessionForkApproval({ event, ctx, config, state, trace }));
  registerHarnessCommands(pi, { getState: () => state, getConfig: () => config, getTraceFile: () => traceFile, getTelemetry: () => services.telemetry, getWorkspace: () => services.paths.workspace, saveState, trace, updateStatus, traceRouter });
  registerPermissionModeCommand(pi, { getActiveMode: permMode.sync, setActiveMode: applyActivePermMode, getConfig: () => config, isSandboxed: detectCurrentSandbox, getState: () => state, trace, updateStatus });
}
