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
      `[equaxis-budget] failed to summarize session usage: ${err instanceof Error ? err.message : String(err)}`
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
 * 工具调用前的成本熔断校验（防止单轮内烧穿预算后继续放行高风险操作）。
 */
export function checkCostBrakeBeforeCall({ state, config, ctx, classification, effectiveMode }) {
  const activeMode = effectiveMode ?? state.mode;
  if (activeMode === "enforce" && !state.costBrakeTriggered && config.costBrake?.enabled) {
    try {
      const spent = sessionCost(ctx);
      if (spent >= Number(config.costBrake.maxSessionCostUsd ?? 0)) {
        state.costBrakeTriggered = true;
      }
    } catch (err) {
      console.warn(
        `[equaxis-budget] cost brake check failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (state.costBrakeTriggered && classification.risk === RISK.HIGH && activeMode === "enforce") {
    return {
      blocked: true,
      traceReason: "session cost budget exhausted",
      reason: `Reliability Harness: session cost budget reached (${config.costBrake?.maxSessionCostUsd} USD); run /equaxis-budget reset to resume`
    };
  }
  return { blocked: false, traceReason: null, reason: null };
}

/**
 * turn_end 阶段的成本预警与熔断锁存。
 */
export function applyCostBrakeAtTurnEnd({ state, config, ctx, trace, effectiveMode }) {
  const activeMode = effectiveMode ?? state.mode;
  const brake = config.costBrake;
  if (!brake?.enabled || activeMode === "off") return { warned: false, triggered: false, costUsd: 0 };
  const cost = sessionCost(ctx);
  const limit = brake.maxSessionCostUsd;
  if (state.costBrakeTriggered) return { warned: state.costWarned, triggered: true, costUsd: cost };

  let warned = false;
  let triggered = false;
  if (!state.costWarned && limit > 0 && cost >= limit * brake.warnAtFraction) {
    state.costWarned = true;
    warned = true;
    trace(ctx, "cost_brake_warning", { costUsd: Number(cost.toFixed(4)), limitUsd: limit });
    if (ctx?.hasUI) {
      ctx.ui.notify(`Session cost ${cost.toFixed(4)} USD approaching the ${limit} USD budget.`, "warning");
    }
  }
  if (limit > 0 && cost >= limit) {
    state.costBrakeTriggered = true;
    triggered = true;
    trace(ctx, "cost_brake_triggered", { costUsd: Number(cost.toFixed(4)), limitUsd: limit });
    if (ctx?.hasUI) {
      ctx.ui.notify(
        `Session cost ${cost.toFixed(4)} USD reached the ${limit} USD budget. High-risk calls are now blocked; run /equaxis-budget reset to resume.`,
        "error"
      );
    }
  }
  return { warned, triggered, costUsd: cost };
}

export function handleBudgetCommand({ args, ctx, state, config, saveState, trace }) {
  const brake = config.costBrake;
  const cost = sessionCost(ctx);
  const action = String(args ?? "").trim().toLowerCase();
  if (action === "reset") {
    state.costBrakeTriggered = false;
    state.costWarned = false;
    saveState();
    trace(ctx, "cost_brake_reset", { costUsd: Number(cost.toFixed(4)), limitUsd: brake?.maxSessionCostUsd });
    ctx.ui.notify(`Cost brake reset. Session cost ${cost.toFixed(4)} USD.`, "info");
    return;
  }
  ctx.ui.notify(
    `Session cost: ${cost.toFixed(4)} USD${brake?.enabled ? ` of ${brake.maxSessionCostUsd} USD budget` : " (brake disabled)"}${state.costBrakeTriggered ? "; brake ACTIVE" : ""}`,
    "info"
  );
}
