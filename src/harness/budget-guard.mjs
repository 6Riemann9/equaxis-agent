import { RISK, shouldBlockForLimits } from "../policy.mjs";

/**
 * 统计当前会话分支中助手消息的累计用量与成本（USD / input / output / cache）。
 */
export function sessionUsageSummary(ctx) {
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  try {
    for (const entry of ctx?.sessionManager?.getBranch?.() ?? []) {
      if (entry.type === "message" && entry.message?.role === "assistant") {
        const usage = entry.message.usage ?? {};
        costUsd += Number(usage.cost?.total ?? 0);
        inputTokens += Number(usage.input ?? usage.inputTokens ?? 0);
        outputTokens += Number(usage.output ?? usage.outputTokens ?? 0);
        cacheReadTokens += Number(usage.cacheRead ?? usage.cacheReadTokens ?? 0);
        cacheCreationTokens += Number(usage.cacheWrite ?? usage.cacheCreationTokens ?? 0);
      }
    }
  } catch (err) {
    console.warn(
      "[equaxis-budget] failed to summarize session usage:",
      err instanceof Error ? err.message : String(err)
    );
  }
  return {
    costUsd,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
  };
}

/**
 * 统计当前会话分支中助手消息的累计用量成本（USD）。
 */
export function sessionCost(ctx) {
  return sessionUsageSummary(ctx).costUsd;
}

/**
 * 计算扣除 `/equaxis-budget reset` 基线偏移后的有效会话成本（USD）。
 */
export function effectiveSessionCost(ctx, state) {
  const baseline = Number(state?.costBaselineUsd ?? 0) || 0;
  return Math.max(0, sessionCost(ctx) - baseline);
}

/**
 * 解析当前生效的会话费用上限（优先受控硬上限 `EQUAXIS_MAX_SESSION_COST_USD` 封顶，防止定时任务超支）。
 */
export function effectiveCostLimit(config, state, env = process.env) {
  const rawEnvLimit = Number(env?.EQUAXIS_MAX_SESSION_COST_USD);
  const envHardLimit = Number.isFinite(rawEnvLimit) && rawEnvLimit > 0 ? rawEnvLimit : 0;
  const override = Number(state?.costLimitOverrideUsd ?? 0);
  const configured = Number(config?.costBrake?.maxSessionCostUsd ?? 0);
  const baseLimit = Number.isFinite(override) && override > 0 ? override : configured;
  if (envHardLimit > 0) {
    return baseLimit > 0 ? Math.min(baseLimit, envHardLimit) : envHardLimit;
  }
  return baseLimit;
}

/**
 * 检查单轮工具调用上限与高风险调用上限，并更新单轮计数器。
 * 传入 `{ deferHighRiskCount: true }` 时不在审批前扣减高风险额度，留待真正执行前通过 `commitHighRiskToolCall` 记账。
 */
export function checkTurnToolLimits(state, config, classification, options = {}) {
  const limitReason = shouldBlockForLimits(state, config, classification);
  state.toolCallsThisTurn += 1;
  if (!options?.deferHighRiskCount && classification.risk === RISK.HIGH) {
    state.highRiskCallsThisTurn += 1;
  }
  return limitReason;
}

/**
 * 在审批通过且准备真正执行工具时记录高风险调用计数（避免被拒/超时请求占用配额）。
 */
export function commitHighRiskToolCall(state, classification) {
  if (classification?.risk === RISK.HIGH) {
    state.highRiskCallsThisTurn += 1;
  }
}

/**
 * 判断工具调用在成本熔断激活后是否应被拦截：
 * 保持纯只读低风险诊断可用（`risk === "low"` 且未声明非 `"read"` 副作用），
 * 阻断所有带副作用的写/变更及非低风险工具（`sideEffect !== "read"` 或 `risk !== "low"`），真正止损。
 */
export function isBlockedByCostBrake(classification) {
  if (!classification || typeof classification !== "object") return true;
  const risk = String(classification.risk ?? "").toLowerCase();
  const hasSideEffect =
    typeof classification.sideEffect === "string" && classification.sideEffect.trim().length > 0;
  const sideEffect = hasSideEffect ? classification.sideEffect.trim().toLowerCase() : null;
  if (sideEffect !== null && sideEffect !== "read") {
    return true;
  }
  return risk !== RISK.LOW;
}

/**
 * 工具调用前的成本熔断校验（防止单轮内烧穿预算后继续放行写/变更与高风险操作）。
 */
export function checkCostBrakeBeforeCall({ state, config, ctx, classification, effectiveMode, isZen = false }) {
  if (isZen || !config?.costBrake?.enabled) {
    return { blocked: false, traceReason: null, reason: null };
  }
  const activeMode = effectiveMode ?? state.mode;
  const limit = effectiveCostLimit(config, state);
  if (activeMode === "enforce" && !state.costBrakeTriggered && limit > 0) {
    try {
      const spent = effectiveSessionCost(ctx, state);
      if (spent >= limit) {
        state.costBrakeTriggered = true;
      }
    } catch (err) {
      console.warn(
        "[equaxis-budget] cost brake check failed:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }
  if (state.costBrakeTriggered && activeMode === "enforce" && isBlockedByCostBrake(classification)) {
    return {
      blocked: true,
      traceReason: "session cost budget exhausted",
      reason: `Reliability Harness: session cost budget reached (${limit} USD); run /equaxis-budget reset to resume`
    };
  }
  return { blocked: false, traceReason: null, reason: null };
}

/**
 * turn_end 阶段的成本预警与熔断锁存。
 */
export function applyCostBrakeAtTurnEnd({ state, config, ctx, trace, effectiveMode, isZen = false }) {
  const activeMode = effectiveMode ?? state.mode;
  const brake = config?.costBrake;
  if (isZen || !brake?.enabled || activeMode === "off") return { warned: false, triggered: false, costUsd: 0 };
  const cost = effectiveSessionCost(ctx, state);
  const limit = effectiveCostLimit(config, state);
  if (state.costBrakeTriggered && state.costBrakeEventEmitted) {
    return { warned: state.costWarned, triggered: true, costUsd: cost };
  }

  let warned = false;
  let triggered = Boolean(state.costBrakeTriggered);
  if (!state.costWarned && limit > 0 && cost >= limit * brake.warnAtFraction) {
    state.costWarned = true;
    warned = true;
    trace(ctx, "cost_brake_warning", { costUsd: Number(cost.toFixed(4)), limitUsd: limit, mode: activeMode });
    if (ctx?.hasUI) {
      ctx.ui.notify(`Session cost ${cost.toFixed(4)} USD approaching the ${limit} USD budget.`, "warning");
    }
  }
  if (!state.costBrakeEventEmitted && limit > 0 && (cost >= limit || (activeMode === "enforce" && state.costBrakeTriggered))) {
    const isEnforce = activeMode === "enforce";
    if (isEnforce) state.costBrakeTriggered = true;
    state.costBrakeEventEmitted = true;
    triggered = true;
    trace(ctx, "cost_brake_triggered", { costUsd: Number(cost.toFixed(4)), limitUsd: limit, mode: activeMode });
    if (isEnforce && process.env.EQUAXIS_HARD_ABORT_ON_BUDGET === "1" && typeof ctx?.abort === "function") {
      try {
        ctx.abort();
      } catch {
        // catch-ok: 无头模式终止回调可能已处于结束态
      }
    }
    if (ctx?.hasUI) {
      ctx.ui.notify(
        isEnforce
          ? `Session cost ${cost.toFixed(4)} USD reached the ${limit} USD budget. Mutating and non-read-only tool calls are now blocked; run /equaxis-budget reset to resume.`
          : `Session cost ${cost.toFixed(4)} USD reached the ${limit} USD budget (audit mode: monitoring only).`,
        "error"
      );
    }
  }
  return { warned, triggered, costUsd: cost };
}

export function handleBudgetCommand({ args, ctx, state, config, saveState, trace }) {
  const brake = config.costBrake;
  const rawCost = sessionCost(ctx);
  const effectiveCost = effectiveSessionCost(ctx, state);
  const limit = effectiveCostLimit(config, state);
  const rawAction = String(args ?? "").trim();
  const action = rawAction.toLowerCase();
  if (action === "reset") {
    state.costBaselineUsd = rawCost;
    state.costBrakeTriggered = false;
    state.costBrakeEventEmitted = false;
    state.costWarned = false;
    state.costWarnedThresholds = [];
    state.costBrakeNoticeSent = false;
    saveState();
    trace(ctx, "cost_brake_reset", {
      costUsd: Number(rawCost.toFixed(4)),
      baselineUsd: Number(rawCost.toFixed(4)),
      limitUsd: limit
    });
    ctx.ui.notify(`Cost brake reset (baseline ${rawCost.toFixed(4)} USD; new budget window ${limit} USD).`, "info");
    return;
  }
  const setMatch = rawAction.match(/^set\s+(\d+(?:\.\d+)?)$/i);
  if (setMatch) {
    const nextLimit = Number(setMatch[1]);
    if (Number.isFinite(nextLimit) && nextLimit > 0) {
      state.costLimitOverrideUsd = nextLimit;
      if (effectiveCost < nextLimit) {
        state.costBrakeTriggered = false;
        state.costBrakeEventEmitted = false;
        state.costBrakeNoticeSent = false;
      }
      saveState();
      trace(ctx, "cost_brake_limit_updated", { costUsd: Number(effectiveCost.toFixed(4)), limitUsd: nextLimit });
      ctx.ui.notify(`Session cost limit updated to ${nextLimit} USD (window spend ${effectiveCost.toFixed(4)} USD).`, "info");
      return;
    }
  }
  ctx.ui.notify(
    `Session cost: ${effectiveCost.toFixed(4)} USD${state.costBaselineUsd > 0 ? ` (total ${rawCost.toFixed(4)} USD)` : ""}${brake?.enabled ? ` of ${limit} USD budget` : " (brake disabled)"}${brake?.enabled && state.costBrakeTriggered ? "; brake ACTIVE" : ""}`,
    "info"
  );
}

export function evaluateBudgetWatermark({ state, config, ctx, costUsd = effectiveSessionCost(ctx, state), effectiveMode, isZen = false }) {
  const activeMode = effectiveMode ?? state.mode;
  const brake = config?.costBrake;
  const limit = effectiveCostLimit(config, state);
  if (isZen || !brake?.enabled || activeMode === "off" || !Number.isFinite(costUsd) || !(limit > 0)) return null;
  const ratio = costUsd / limit;
  const thresholds = brake.warnThresholds ?? [brake.warnAtFraction ?? 0.8];
  const seen = state.costWarnedThresholds ??= state.costWarned ? [0.8] : [];
  const crossed = thresholds.filter(x => x <= ratio && !seen.includes(x));
  if (!crossed.length && (ratio < 1 || state.costBrakeNoticeSent)) return null;
  seen.push(...crossed);
  if (ratio >= 1) {
    if (state.costBrakeNoticeSent) return null;
    state.costBrakeNoticeSent = true;
    if (activeMode === "enforce") state.costBrakeTriggered = true;
  }
  const percent = ratio >= 1 ? 100 : Math.round(Math.max(...crossed) * 100);
  const exhaustedText =
    activeMode === "audit"
      ? "Budget reached (audit mode: warning only)."
      : "Budget exhausted. Stop mutating work; read-only diagnostics only.";
  return "[equaxis:budget] " + percent + "% reached (" + costUsd.toFixed(4) + "/" + limit +
    " USD). " + (percent === 100 ? exhaustedText : "Prioritize remaining work.");
}

export function mergeBudgetMessage(plan, notice) {
  if (!notice) return plan;
  return plan ? { ...plan, content: plan.content + "\n" + notice } :
    { customType: "equaxis-budget", display: false, content: notice };
}

/**
 * @param {{ event: any; config: any; state: any; ctx: any; execDurationMs?: number | null; result?: any; aborted?: boolean; blocked?: boolean; loopGuidance?: string | null; effectiveMode?: string; isZen?: boolean }} params
 */
export function annotateToolTiming({ event, config, state, ctx, execDurationMs, result, aborted, blocked, loopGuidance = null, effectiveMode, isZen = false }) {
  if (aborted || blocked) return result;
  const notes = [];
  const isErr = Boolean(result?.isError ?? event?.isError);
  const timedOut = Boolean(event?.details?.timedOut || event?.details?.equaxisExecution?.timedOut);
  if (!isErr) {
    const notice = evaluateBudgetWatermark({ state, config, ctx, effectiveMode, isZen });
    if (notice) notes.push(notice);
  }
  const slow = config.costBrake?.slowToolThresholdMs;
  if (
    (!isErr || timedOut) &&
    slow > 0 &&
    execDurationMs >= slow &&
    !["ask_user", "swarm_wait", "subagent_wait"].includes(event.toolName)
  ) {
    notes.push(
      "[equaxis:timing] tool=" +
        event.toolName +
        " took " +
        (execDurationMs / 1000).toFixed(1) +
        "s" +
        (timedOut ? " (timed out)" : "")
    );
  }
  if (typeof loopGuidance === "string" && loopGuidance.trim()) {
    notes.push(loopGuidance.trim());
  }
  if (!notes.length) return result;
  const structuredContent =
    result && Object.hasOwn(result, "structuredContent")
      ? result.structuredContent
      : event?.structuredContent;
  return {
    ...(result ?? {}),
    content: [...(result?.content ?? event.content ?? []), { type: "text", text: notes.join("\n") }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}
