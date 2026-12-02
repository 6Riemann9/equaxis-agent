import { createHash } from "node:crypto";
import { validateToolInput } from "../policy.mjs";
import { validateEditFreshness } from "../stale-edit.mjs";
import { registerRepairAttempt, validationFeedback } from "../tool-repair.mjs";

export function createLoopGuardState() {
  return {
    consecutiveCalls: { signature: "", count: 0 },
    repairAttempts: new Map(),
    consecutiveFailedTurns: 0
  };
}

export function resetLoopGuardTurn(loopState) {
  loopState.consecutiveCalls = { signature: "", count: 0 };
  loopState.repairAttempts.clear();
}

export function computeCallSignature(toolName, input) {
  return `${toolName}:${createHash("sha256").update(JSON.stringify(input ?? {})).digest("hex").slice(0, 16)}`;
}

/**
 * 输入校验与修复次数上限控制：
 * 不修改模型参数，仅依据唯一 repairAttempts 账本决定是否允许继续提示重试。
 */
export function validateAndTrackRepair(loopState, { toolName, input, cwd, maxRepairAttemptsPerError }) {
  const validation = validateToolInput(toolName, input)
    ?? validateEditFreshness(toolName, input, { cwd });
  if (!validation) return { ok: true };

  const repair = registerRepairAttempt(
    loopState.repairAttempts,
    toolName,
    validation,
    maxRepairAttemptsPerError
  );
  const feedback = validationFeedback(toolName, validation, repair);
  const reason = repair.allowed
    ? `INVALID_ARGUMENT: ${JSON.stringify(feedback)}`
    : `REPAIR_EXHAUSTED: ${JSON.stringify(feedback)}`;
  return {
    ok: false,
    validation,
    repair,
    feedback,
    reason
  };
}

/**
 * 连续重复相同调用循环检测（loop stop condition）。
 */
export function checkRepeatedCallLimit(loopState, { toolName, input, maxRepeatedCalls = 3, mode = "enforce" }) {
  const signature = computeCallSignature(toolName, input);
  if (signature === loopState.consecutiveCalls.signature) {
    loopState.consecutiveCalls.count += 1;
  } else {
    loopState.consecutiveCalls = { signature, count: 1 };
  }
  const limit = Number(maxRepeatedCalls ?? 3);
  const repeats = loopState.consecutiveCalls.count;
  const detected = limit > 0 && repeats >= limit;
  const stopped = detected && mode === "enforce";
  return {
    detected,
    stopped,
    repeats,
    limit,
    signature,
    blockReason: stopped
      ? `Reliability Harness: repeated identical ${toolName} call (${repeats}x) suggests a loop; stop and reassess`
      : null
  };
}

/**
 * 轮次级别无进展检测（连续多轮仅失败无进展时给出停止信号）。
 */
export function updateTurnProgress(loopState, { failedCallsThisTurn, maxConsecutiveFailedTurns = 0 }) {
  if (failedCallsThisTurn > 0) {
    loopState.consecutiveFailedTurns += 1;
  } else {
    loopState.consecutiveFailedTurns = 0;
  }
  const limit = Number(maxConsecutiveFailedTurns ?? 0);
  return {
    consecutiveFailedTurns: loopState.consecutiveFailedTurns,
    noProgress: limit > 0 && loopState.consecutiveFailedTurns >= limit
  };
}
