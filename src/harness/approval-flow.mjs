import { grantScheduleChange } from "./schedule-consent.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateSpanId } from "#observability";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalRequestEvent,
  createApprovalResolvedEvent,
  encodeStructuredApprovalStatus,
  redactApprovalText
} from "#protocol/approval-events";
import {
  approvalRoot,
  readApprovalDecision,
  recordL1Decision as persistL1Decision,
  writeApprovalDecision as persistApprovalDecision,
  writeApprovalRequest as persistApprovalRequest
} from "../approval-queue.mjs";
import { policyRuleVersion } from "../policy.mjs";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_MAX_DENY_REPHRASE_PER_TURN,
  addSessionApprovalRule,
  buildRuleMetadata,
  clearSessionApprovalRules,
  deriveApprovalRuleSignature,
  formatApprovalSummary,
  formatMcpToolSummary,
  formatRiskLabel,
  listSessionApprovalRules,
  matchesSessionApprovalRule,
  resolveApprovalTimeoutMs,
  resolveExternalEditPolicy,
  resolveMaxDenyRephrasePerTurn,
  revokeSessionApprovalRule
} from "./approval-rules.mjs";

export {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_MAX_DENY_REPHRASE_PER_TURN,
  addSessionApprovalRule,
  clearSessionApprovalRules,
  deriveApprovalRuleSignature,
  formatApprovalSummary,
  formatMcpToolSummary,
  formatRiskLabel,
  listSessionApprovalRules,
  matchesSessionApprovalRule,
  resolveApprovalTimeoutMs,
  resolveExternalEditPolicy,
  resolveMaxDenyRephrasePerTurn,
  revokeSessionApprovalRule
};

function isTimeoutError(err) {
  if (!err) return false;
  const name = typeof err === "object" && err !== null && "name" in err ? String(err.name) : "";
  const msg = err instanceof Error ? err.message : String(err);
  return name === "TimeoutError" || /timed?\s*out/i.test(msg);
}

/**
 * 记录 L1 自动门控决策日志（支持可选 sessionId/decision/traceId/spanId）。
 * @param {{ projectRoot: string, traceDir?: string, toolCallId?: string, toolName?: string, risk?: string, reason?: string, config?: any, sessionId?: string, decision?: string, traceId?: string, spanId?: string }} opts
 */
export function recordL1GateDecision({
  projectRoot,
  traceDir,
  toolCallId,
  toolName,
  risk,
  reason,
  config,
  sessionId,
  decision,
  traceId,
  spanId
}) {
  try {
    persistL1Decision(projectRoot, traceDir, {
      toolCallId,
      toolName,
      risk,
      reason,
      ruleVersion: policyRuleVersion(config),
      ...(sessionId ? { sessionId } : {}),
      ...(decision ? { decision } : {}),
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {})
    });
    return true;
  } catch {
    return false;
  }
}

function isNonInteractiveEnv(env = process.env) {
  const raw = typeof env?.EQUAXIS_NONINTERACTIVE === "string" ? env.EQUAXIS_NONINTERACTIVE.trim().toLowerCase() : "";
  return raw === "1" || raw === "true";
}

export function writeWebApprovalRequest(projectRoot, cfg, requestId, toolName, summary, reason, risk, toolCallId) {
  const web = cfg.approval?.webQueue;
  if (!web?.enabled) return null;
  try {
    return persistApprovalRequest(projectRoot, cfg.traceDir, {
      requestId,
      toolCallId,
      toolName,
      summary,
      reason,
      ...(risk ? { risk } : {})
    });
  } catch {
    return null;
  }
}

export function writeWebApprovalDecision(projectRoot, cfg, requestId, decision) {
  const web = cfg.approval?.webQueue;
  if (!web?.enabled) return false;
  try {
    persistApprovalDecision(projectRoot, cfg.traceDir, requestId, decision);
    return true;
  } catch {
    return false;
  }
}

/**
 * 等待 Web 审批队列决策：基于 fs.watch 事件唤醒，辅以有界轮询兜底；支持 `timeoutMs === 0` 永不超时。
 */
export async function waitForWebApproval(projectRoot, cfg, requestId, signal) {
  const web = cfg.approval?.webQueue;
  if (!web?.enabled) return null;
  const timeoutMs = resolveApprovalTimeoutMs(cfg, { preferWebQueue: true });
  const deadline = timeoutMs === 0 ? Infinity : Date.now() + timeoutMs;
  const decisionsDir = path.join(approvalRoot(projectRoot, cfg.traceDir), "decisions");
  let watcher = null;
  let wake = null;
  const onAbort = () => wake?.();
  signal?.addEventListener?.("abort", onAbort, { once: true });

  const sleep = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  try {
    fs.mkdirSync(decisionsDir, { recursive: true });
    watcher = fs.watch(decisionsDir, { persistent: false }, () => wake?.());
  } catch {
    watcher = null;
  }
  try {
    const pollMs = watcher ? 5000 : 1000;
    while (Date.now() < deadline) {
      if (signal?.aborted) return null;
      const decision = readApprovalDecision(projectRoot, cfg.traceDir, requestId);
      if (decision?.decision === "approve" || decision?.decision === "deny") return decision.decision;
      const remaining = deadline === Infinity ? pollMs : Math.max(1, Math.min(pollMs, deadline - Date.now()));
      await sleep(remaining);
    }
    return null;
  } finally {
    wake?.();
    signal?.removeEventListener?.("abort", onAbort);
    watcher?.close();
  }
}

function syncWebApprovalDecisionSafe({ projectRoot, config, ctx, approvalId, toolCallId, decision, trace, parentSpanId }) {
  try {
    if (!writeWebApprovalDecision(projectRoot, config, approvalId, decision)) {
      throw new Error("Could not persist the approval decision");
    }
  } catch (err) {
    trace(ctx, "web_approval_sync_failed", {
      kind: "approval",
      level: "warn",
      status: "error",
      spanId: generateSpanId(),
      ...(parentSpanId ? { parentSpanId } : {}),
      approvalId,
      toolCallId,
      decision,
      error: redactApprovalText(err instanceof Error ? err.message : String(err), 160)
    });
  }
}

/**
 * 单次工具调用 HITL 审批流：支持会话记忆规则、本轮批量审批、TUI/RPC 交互（含真实风险等级与三态结束事件）及 headless Web 队列。
 */
export async function requestToolApproval({ event, ctx, state, config, projectRoot, classification, decision, trace, updateStatus }) {
  const inputRecord = event.input && typeof event.input === "object" ? event.input : {};
  const single = event.toolName === "schedule_manage";
  const sessionSignature = deriveApprovalRuleSignature(event.toolName, inputRecord);
  const approvalStartedAt = performance.now();
  const approvalSpanId = decision?.spanId || generateSpanId();
  const parentSpanId = decision?.parentSpanId;
  const traceId = decision?.traceId;
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - approvalStartedAt));
  const emitApproval = (eventName, extra = {}) => {
    trace(ctx, eventName, { ...decision, kind: "approval", target: decision?.target ?? event.toolName, ...(traceId ? { traceId } : {}), spanId: approvalSpanId, ...(parentSpanId ? { parentSpanId } : {}), ...extra });
  };
  const recordBlockedL1 = (reasonText) => {
    recordL1GateDecision({
      projectRoot,
      traceDir: config.traceDir,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: classification.risk,
      reason: reasonText,
      config,
      sessionId: ctx?.sessionManager?.getSessionId?.(),
      decision: "block",
      traceId,
      spanId: approvalSpanId
    });
  };
  const rejectBlockedCall = ({ eventName, outcome, reason, blockReason, rephraseFlag = false, extra = {} }) => {
    state.blockedCalls += 1;
    state.phase = "planning";
    recordBlockedL1(`${eventName}: ${reason}`);
    emitApproval(eventName, { level: "warn", status: "blocked", phase: "planning", durationMs: elapsedMs(), outcome, reason, ...extra });
    updateStatus(ctx);
    return { approved: false, ...(rephraseFlag ? { rephrase: true } : {}), outcome, block: { block: true, reason: blockReason } };
  };

  if (!single && matchesSessionApprovalRule(state, sessionSignature)) {
    state.approvedCalls += 1;
    emitApproval("approval_session_rule_matched", { status: "ok", phase: "executing", durationMs: elapsedMs(), signature: sessionSignature });
    return { approved: true, sessionRuleApproved: true, signature: sessionSignature };
  }

  // 本轮批量放行快路径前置到切态与落盘之前，杜绝幻影审批请求文件与 awaiting_approval 抖动
  if (!single && state.batchApprovedTurn && config.approval?.batchPerTurn) {
    state.approvedCalls += 1;
    state.phase = "executing";
    const grantedDurationMs = elapsedMs();
    emitApproval("approval_batched", { status: "ok", phase: "executing", durationMs: grantedDurationMs });
    emitApproval("approval_granted", { status: "ok", phase: "executing", durationMs: grantedDurationMs, batch: true, sessionRule: false });
    return { approved: true, outcome: "approved", durationMs: grantedDurationMs, batchApproved: true, sessionRuleApproved: false };
  }

  const maxDenyRephrase = resolveMaxDenyRephrasePerTurn(config);
  const rephraseUsed = Number(state.denyRephraseCountThisTurn ?? 0);
  if (!single && config.approval?.denyRephrase && maxDenyRephrase > 0 && rephraseUsed > maxDenyRephrase) {
    const limitMsg = `High-risk action denied; per-turn rephrase limit (${maxDenyRephrase}) reached`;
    return rejectBlockedCall({ eventName: "approval_denied", outcome: "denied", reason: limitMsg, blockReason: `Reliability Harness: ${limitMsg}`, extra: { rephraseCount: rephraseUsed, maxDenyRephrase } });
  }

  // 非交互无 UI 运行态（如 eval:live / CI 批处理）直接 fail-closed，不落盘 webQueue 也不干等审批超时
  if (!ctx.hasUI && isNonInteractiveEnv()) {
    return rejectBlockedCall({
      eventName: "tool_blocked",
      outcome: "cancelled",
      reason: "high-risk action blocked in non-interactive mode without approval UI",
      blockReason: "Reliability Harness: high-risk action blocked because approval UI is unavailable in non-interactive mode"
    });
  }

  // Provider call IDs can repeat across sessions. A persisted decision belongs
  // only to the request that created it, even for concurrent calls in one cwd.
  const approvalId = config.approval?.webQueue?.enabled ? randomUUID() : event.toolCallId;
  state.phase = "awaiting_approval";
  emitApproval("approval_requested", { approvalId, status: "ok", phase: "awaiting_approval" });
  updateStatus(ctx);

  const summary = formatApprovalSummary(event.toolName, inputRecord);
  const riskLabel = formatRiskLabel(classification.risk);
  const { ruleId, allowHint } = buildRuleMetadata(event, classification, sessionSignature);
  const dialogTimeout = resolveApprovalTimeoutMs(config);

  let webRequestPath = null;
  try {
    webRequestPath = writeWebApprovalRequest(
      projectRoot,
      config,
      approvalId,
      event.toolName,
      summary,
      classification.reason,
      classification.risk,
      event.toolCallId
    );
    if (config.approval?.webQueue?.enabled && !webRequestPath) {
      throw new Error("Could not persist the approval request");
    }
  } catch (error) {
    emitApproval("approval_queue_write_failed", {
      approvalId,
      level: "warn",
      status: "error",
      spanId: generateSpanId(),
      parentSpanId: approvalSpanId,
      error: String(error)
    });
  }

  let approved = false;
  let batchApproved = false;
  let sessionRuleApproved = false;
  let rephrase = false;
  let userSteerNote = "";
  let resolvedOutcome = null;
  let resolvedReason = "";
  let webDecisionSynced = false;
  const ensureWebDecisionSynced = (decisionValue) => {
    if (!webRequestPath || webDecisionSynced) return;
    webDecisionSynced = true;
    syncWebApprovalDecisionSafe({
      projectRoot,
      config,
      ctx,
      approvalId,
      toolCallId: event.toolCallId,
      decision: decisionValue,
      trace,
      parentSpanId: approvalSpanId
    });
  };

  if (ctx.hasUI) {
    const canRephrase = Boolean(config.approval?.denyRephrase) && maxDenyRephrase > 0 && rephraseUsed < maxDenyRephrase;
    const options = single ? ["Approve this call", "Deny this call"] : ["Approve this call", "Approve for this session", "Deny this call"];
    if (canRephrase) options.push("Deny and rephrase this call");
    if (!single && config.approval?.batchPerTurn) options.push("Approve this call and all remaining high-risk calls this turn");

    const structuredEvent = createApprovalRequestEvent({
      approvalId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: classification.risk,
      reason: classification.reason,
      summary,
      ruleId,
      allowHint,
      timeoutMs: dialogTimeout,
      sessionSignature,
      rememberForSession: !single
    });

    const controller = new AbortController();
    const webController = new AbortController();
    const forwardAbort = () => {
      controller.abort();
      webController.abort();
    };
    if (ctx.signal?.aborted) {
      forwardAbort();
    } else {
      ctx.signal?.addEventListener?.("abort", forwardAbort, { once: true });
    }

    let timeoutTimer = null;
    let timedOut = false;
    const startedAt = Date.now();
    try {
      ctx.ui.notify(`${riskLabel}: ${classification.reason}\n\n${summary.slice(0, 1200)}`, "warning");
      ctx.ui.setStatus?.(
        EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
        encodeStructuredApprovalStatus(structuredEvent)
      );
      const selectOpts =
        dialogTimeout > 0
          ? { signal: controller.signal, timeout: dialogTimeout }
          : { signal: controller.signal };
      const selectPromise = Promise.resolve().then(() =>
        ctx.ui.select(
          ctx.mode === "tui" ? `${riskLabel} ${event.toolName}: ${classification.reason}` : `[approval:${approvalId}] ${riskLabel} ${event.toolName} action: ${classification.reason}`,
          options,
          selectOpts
        )
      );
      const webQueuePromise = webRequestPath
        ? waitForWebApproval(projectRoot, config, approvalId, webController.signal)
        : null;
      selectPromise.catch(() => {
        // catch-ok: handled via raceOutcome promise rejection path
      });
      webQueuePromise?.catch(() => {
        // catch-ok: web queue errors fall back to UI dialog outcome
      });

      // Concurrent race between UI select and file-based web approval queue so Desktop sidebar actions wake blocked Hub workers immediately.
      const raceOutcome = await new Promise((resolve, reject) => {
        let settled = false;
        const settle = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };
        selectPromise.then(
          (value) => settle({ source: "select", value }),
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          }
        );
        if (webQueuePromise) {
          webQueuePromise.then(
            (decisionValue) => {
              if (decisionValue === "approve" || decisionValue === "deny") {
                settle({ source: "web", value: decisionValue });
              }
            },
            () => undefined
          );
        }
        if (dialogTimeout > 0) {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            // 先让 timeout 分支结算退出 race，再触发 abort，避免同步 reject 监听器抢跑抛错
            settle({ source: "timeout" });
            controller.abort();
            webController.abort();
          }, dialogTimeout);
        }
      });

      webController.abort();
      if (raceOutcome.source === "web") {
        controller.abort();
        webDecisionSynced = true;
        approved = raceOutcome.value === "approve";
        resolvedOutcome = approved ? "approved" : "denied";
        resolvedReason = approved ? "Approved via web queue" : "Denied via web queue";
      } else {
        const choice = raceOutcome.source === "select" ? raceOutcome.value : undefined;

        if (typeof choice === "string" && choice.length > 0) {
          if (single && choice.startsWith("Approve") && choice !== "Approve this call") {
            approved = false;
          } else if (choice.startsWith("Approve for this session")) {
            addSessionApprovalRule(state, {
              signature: sessionSignature,
              toolName: event.toolName,
              summary,
              reason: classification.reason
            });
            approved = true;
            sessionRuleApproved = true;
            resolvedOutcome = "approved";
            resolvedReason = "Approved for this session";
          } else if (choice.startsWith("Approve this call and all")) {
            state.batchApprovedTurn = true;
            batchApproved = true;
            approved = true;
            resolvedOutcome = "approved";
            resolvedReason = "Approved for remaining high-risk calls this turn";
          } else if (choice.startsWith("Approve")) {
            approved = true;
            resolvedOutcome = "approved";
            resolvedReason = "Approved by user";
          } else if (choice.startsWith("Deny and rephrase")) {
            approved = false;
            resolvedOutcome = "denied";
            const rawTail = choice.slice("Deny and rephrase".length).replace(/^\s*[:：\-—]\s*/, "").trim();
            const parsedNote = rawTail && !/^this call$/i.test(rawTail) ? redactApprovalText(rawTail, 300, { singleLine: true }) : "";
            userSteerNote = parsedNote;
            if (maxDenyRephrase > 0 && rephraseUsed < maxDenyRephrase) {
              state.denyRephraseCountThisTurn = rephraseUsed + 1;
              rephrase = true;
              resolvedReason = parsedNote
                ? `High-risk action denied by user with guidance: ${parsedNote}`
                : `High-risk action denied; rephrase to avoid: ${classification.reason}`;
            } else {
              state.denyRephraseCountThisTurn = Math.max(rephraseUsed + 1, maxDenyRephrase + 1);
              rephrase = false;
              resolvedReason = parsedNote
                ? `High-risk action denied by user (${parsedNote}); per-turn rephrase limit (${maxDenyRephrase}) reached`
                : `High-risk action denied; per-turn rephrase limit (${maxDenyRephrase}) reached`;
            }
          } else {
            approved = false;
            resolvedOutcome = "denied";
            resolvedReason = "Denied by user";
          }
        } else if (ctx.signal?.aborted) {
          approved = false;
          resolvedOutcome = "cancelled";
          resolvedReason = "Approval cancelled";
        } else if (
          timedOut ||
          (dialogTimeout > 0 && Date.now() - startedAt >= Math.max(0, dialogTimeout - 50))
        ) {
          approved = false;
          resolvedOutcome = "timeout";
          resolvedReason = `Approval timed out after ${dialogTimeout}ms waiting for user decision`;
        } else {
          approved = false;
          resolvedOutcome = "cancelled";
          resolvedReason = "Approval cancelled by user";
        }
      }
    } catch (error) {
      // 捕获超时与 UI/RPC 传输异常并安全收口，绝不穿透未捕获异常把会话锁死在 awaiting_approval
      approved = false;
      if (timedOut || isTimeoutError(error)) {
        resolvedOutcome = "timeout";
        resolvedReason = `Approval timed out after ${dialogTimeout}ms waiting for user decision`;
      } else {
        resolvedOutcome = "cancelled";
        const errMsg = redactApprovalText(error instanceof Error ? error.message : String(error), 200, { singleLine: true });
        resolvedReason = `Approval cancelled: ${errMsg || "approval dialog error"}`;
      }
    } finally {
      webController.abort();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      ctx.signal?.removeEventListener?.("abort", forwardAbort);
      if (resolvedOutcome) {
        ensureWebDecisionSynced(approved ? "approve" : "deny");
        try {
          const resolvedEvent = createApprovalResolvedEvent({
            approvalId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            outcome: resolvedOutcome,
            reason: resolvedReason,
            ...(sessionRuleApproved ? { rememberForSession: true } : {})
          });
          ctx.ui.setStatus?.(
            EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
            encodeStructuredApprovalStatus(resolvedEvent)
          );
        } catch (err) {
          emitApproval("approval_resolved_status_failed", {
            level: "warn",
            status: "error",
            spanId: generateSpanId(),
            parentSpanId: approvalSpanId,
            toolCallId: event.toolCallId,
            error: redactApprovalText(err instanceof Error ? err.message : String(err), 160)
          });
        }
      }
      try {
        ctx.ui.setStatus?.(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, undefined);
      } catch {
        // catch-ok: best-effort status clear when UI transport already disconnected
      }
    }

    if (rephrase) {
      ensureWebDecisionSynced("deny");
      return rejectBlockedCall({
        eventName: "approval_denied_rephrase",
        outcome: "denied",
        reason: resolvedReason || "Denied and rephrased",
        blockReason: `Reliability Harness: ${resolvedReason}`,
        rephraseFlag: true,
        extra: {
          reason: resolvedReason,
          ...(userSteerNote ? { userReason: userSteerNote } : {}),
          ruleId,
          rephraseCount: Number(state.denyRephraseCountThisTurn ?? 0),
          maxDenyRephrase
        }
      });
    }
  } else if (!webRequestPath) {
    return rejectBlockedCall({ eventName: "tool_blocked", outcome: "cancelled", reason: "high-risk action has no approval UI", blockReason: "Reliability Harness: high-risk action blocked because approval UI is unavailable" });
  } else {
    const webTimeout = resolveApprovalTimeoutMs(config, { preferWebQueue: true });
    let webDecision = null;
    try {
      webDecision = await waitForWebApproval(projectRoot, config, approvalId, ctx.signal);
    } catch (error) {
      ensureWebDecisionSynced("deny");
      const errMsg = redactApprovalText(error instanceof Error ? error.message : String(error), 200, { singleLine: true });
      return rejectBlockedCall({ eventName: "approval_cancelled", outcome: "cancelled", reason: `Web approval queue error: ${errMsg || "unknown error"}`, blockReason: `Reliability Harness: Approval cancelled: ${errMsg || "web approval queue error"}` });
    }
    if (webDecision === null) {
      ensureWebDecisionSynced("deny");
      const isAborted = Boolean(ctx.signal?.aborted);
      return rejectBlockedCall({
        eventName: isAborted ? "approval_cancelled" : "tool_blocked",
        outcome: isAborted ? "cancelled" : "timeout",
        reason: isAborted ? "Approval cancelled while waiting for web queue" : `no web approval decision within ${webTimeout}ms`,
        blockReason: isAborted ? "Reliability Harness: Approval cancelled while waiting for web approval decision" : "Reliability Harness: high-risk action blocked; no web approval decision arrived in time"
      });
    }
    webDecisionSynced = true;
    approved = webDecision === "approve";
    resolvedOutcome = approved ? "approved" : "denied";
    resolvedReason = approved ? "Approved via web queue" : "Denied via web queue";
  }

  ensureWebDecisionSynced(approved ? "approve" : "deny");

  if (!approved) {
    if (resolvedOutcome === "timeout") return rejectBlockedCall({ eventName: "approval_timeout", outcome: "timeout", reason: resolvedReason || `Approval timed out after ${dialogTimeout}ms`, blockReason: `Reliability Harness: ${resolvedReason}`, extra: { timeoutMs: dialogTimeout } });
    if (resolvedOutcome === "cancelled") return rejectBlockedCall({ eventName: "approval_cancelled", outcome: "cancelled", reason: resolvedReason || "Approval cancelled", blockReason: `Reliability Harness: ${resolvedReason}` });
    const denyBlockText = resolvedReason && resolvedReason !== "Denied by user" && resolvedReason !== "Denied via web queue" ? resolvedReason : `${riskLabel.toLowerCase()} action denied by user`;
    return rejectBlockedCall({ eventName: "approval_denied", outcome: "denied", reason: resolvedReason || `${riskLabel.toLowerCase()} action denied by user`, blockReason: `Reliability Harness: ${denyBlockText}` });
  }

  state.approvedCalls += 1;
  state.phase = "executing";
  const grantedDurationMs = elapsedMs();
  if (single) grantScheduleChange(ctx, event.toolCallId, inputRecord);
  emitApproval("approval_granted", { status: "ok", phase: "executing", durationMs: grantedDurationMs, batch: batchApproved, sessionRule: sessionRuleApproved });
  return { approved: true, outcome: "approved", durationMs: grantedDurationMs, batchApproved, sessionRuleApproved, ...(sessionRuleApproved ? { signature: sessionSignature } : {}) };
}

export async function requestSessionForkApproval({ event, ctx, config, state, trace }) {
  if (!config.approval?.sessionFork || state.mode !== "enforce") return undefined;
  const startedAt = performance.now();
  const spanId = generateSpanId();
  if (!ctx.hasUI) {
    trace(ctx, "fork_blocked", {
      kind: "approval",
      level: "warn",
      status: "blocked",
      spanId,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      entryId: event.entryId,
      reason: "approval UI unavailable"
    });
    return { cancel: true };
  }
  const approved = await ctx.ui.confirm(
    "Fork governed session?",
    "The Harness state will be reconstructed from the selected branch. Continue?"
  );
  trace(ctx, approved ? "fork_approved" : "fork_blocked", {
    kind: "approval",
    level: approved ? "info" : "warn",
    status: approved ? "ok" : "blocked",
    spanId,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    entryId: event.entryId
  });
  if (!approved) return { cancel: true };
  return undefined;
}

/** 判断工具错误结果是否源自用户/Steer 合法中止，避免将其误算入 failedCalls 或 toolErrors。 */
export function isToolResultAborted(event, ctx, { runAborted = false, signalAborted = false } = {}) {
  if (!event?.isError) return false;
  if (signalAborted || ctx?.signal?.aborted) return true;
  const content = Array.isArray(event.content) ? event.content : [];
  const text = content
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join(" ")
    .trim();
  if (/^(?:operation|command|tool)?\s*aborted\b|\bskipped due to queued user message\b/i.test(text)) {
    return true;
  }
  return Boolean(runAborted && /\babort(?:ed)?\b|\bcancell?ed\b|\binterrupted\b|\bskipped\b/i.test(text));
}

/** 结合失败增量、拦截增量、中止信号与空 Turn 上下文计算本轮 mission.lastOutcome，防止空 Turn 覆盖失败/拦截状态。 */
export function resolveTurnOutcome({
  deltaFailed = 0,
  deltaBlocked = 0,
  toolCallsThisTurn = 0,
  turnAborted = false,
  stopReason = "",
  runHadFailure = false,
  runHadBlock = false,
  prevOutcome = "none"
} = {}) {
  if (deltaFailed > 0) return "failed";
  if (deltaBlocked > 0) return "blocked";
  const emptyTurn = toolCallsThisTurn === 0;
  if (turnAborted || stopReason === "aborted") {
    if (emptyTurn && (prevOutcome === "failed" || prevOutcome === "blocked" || runHadFailure || runHadBlock)) {
      return prevOutcome === "failed" || runHadFailure ? "failed" : "blocked";
    }
    return "aborted";
  }
  if (stopReason === "error") return "failed";
  if (emptyTurn && (runHadFailure || runHadBlock) && (prevOutcome === "failed" || prevOutcome === "blocked")) {
    return prevOutcome;
  }
  if (emptyTurn && (prevOutcome === "failed" || prevOutcome === "blocked") && stopReason === "") {
    return prevOutcome;
  }
  return "ok";
}

/** 创建可靠性 Harness 的单次运行级状态、Span 补全、Abort 监听与工具执行计时辅助器。 */
export function createHarnessRunController({ services, getState }) {
  let runAborted = false;
  let signalAborted = false;
  let abortReason = null;
  let abortRecordedForRun = false;
  let runHadFailure = false;
  let runHadBlock = false;
  let boundSignal = null;
  let signalAbortHandler = null;

  const trace = (ctx, event, data = {}) => {
    const st = getState();
    const turnSpan = services.telemetry.getActiveSpan("active-turn");
    const callId = typeof data.toolCallId === "string" ? data.toolCallId : "";
    const toolSpan = callId ? services.telemetry.getActiveSpan(callId) : undefined;
    const spanId = (typeof data.spanId === "string" && data.spanId) || generateSpanId();
    const parentSpanId =
      (typeof data.parentSpanId === "string" && data.parentSpanId) ||
      (toolSpan && toolSpan.spanId !== spanId ? toolSpan.spanId : undefined) ||
      (turnSpan && turnSpan.spanId !== spanId ? turnSpan.spanId : undefined);
    const traceId = (typeof data.traceId === "string" && data.traceId) || toolSpan?.traceId || turnSpan?.traceId;
    services.trace.record(ctx, event, {
      mode: st.mode,
      phase: st.phase,
      ...(traceId ? { traceId } : {}),
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      ...data
    });
  };

  const detachSignalWatcher = () => {
    if (boundSignal && signalAbortHandler) boundSignal.removeEventListener("abort", signalAbortHandler);
    boundSignal = null;
    signalAbortHandler = null;
  };

  const resetRun = () => {
    runAborted = false;
    signalAborted = false;
    abortReason = null;
    abortRecordedForRun = false;
    runHadFailure = false;
    runHadBlock = false;
  };

  const recordAbortOnce = (ctx, reason, extra = {}) => {
    runAborted = true;
    if (!abortReason) abortReason = reason || "user_stop";
    if (abortRecordedForRun) return;
    abortRecordedForRun = true;
    trace(ctx, "abort_requested", { kind: "lifecycle", level: "warn", status: "ok", abortReason, ...extra });
  };

  const attachSignalWatcher = (ctx) => {
    const sig = ctx?.signal;
    if (!sig || sig === boundSignal) return;
    detachSignalWatcher();
    boundSignal = sig;
    if (sig.aborted) {
      signalAborted = true;
      recordAbortOnce(ctx, abortReason ?? "user_stop", { source: "abort_signal" });
      return;
    }
    signalAbortHandler = () => {
      signalAborted = true;
      recordAbortOnce(ctx, abortReason ?? "user_stop", { source: "abort_signal" });
    };
    sig.addEventListener("abort", signalAbortHandler, { once: true });
  };

  return {
    trace,
    attachSignalWatcher,
    detachSignalWatcher,
    resetRun,
    recordAbortOnce,
    markFailure: () => { runHadFailure = true; },
    markBlock: () => { runHadBlock = true; },
    setAbortReason: (reason) => { abortReason = reason; },
    isRunAborted: () => runAborted || signalAborted,
    hasRecordedAbort: () => abortRecordedForRun,
    getAbortReason: () => abortReason,
    isAbortedTool: (event, ctx) => isToolResultAborted(event, ctx, { runAborted, signalAborted }),
    advanceBatchStarts: (pending, prepFinishedAt = performance.now()) => {
      for (const item of pending.values()) {
        if (!item.execStarted) item.execStartedAt = Math.max(item.execStartedAt, prepFinishedAt);
      }
    },
    buildToolResultRecord: ({ event, call, closedSpan, aborted, activeModel, capability, now = performance.now() }) => {
      const execDurationMs = call ? Math.max(0, Math.round(now - call.execStartedAt)) : null;
      const approvalWaitMs = call?.approvalWaitMs ?? 0;
      const queueWaitMs = call ? Math.max(0, Math.round(call.execStartedAt - call.queuedAt) - approvalWaitMs) : 0;
      return {
        execDurationMs,
        payload: {
          kind: "tool",
          phase: "executing",
          level: aborted ? "warn" : (event.isError ? "error" : "info"),
          status: event.isError && !aborted ? "error" : "ok",
          ...(closedSpan ? { traceId: closedSpan.traceId, spanId: closedSpan.spanId, ...(closedSpan.parentSpanId ? { parentSpanId: closedSpan.parentSpanId } : {}) } : {}),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          target: event.toolName,
          isError: Boolean(event.isError),
          ...(aborted ? { aborted: true, abortReason: abortReason ?? "user_stop" } : {}),
          durationMs: execDurationMs,
          ...(execDurationMs !== null ? { execDurationMs } : {}),
          ...(queueWaitMs > 0 ? { queueWaitMs } : {}),
          ...(approvalWaitMs > 0 ? { approvalWaitMs } : {}),
          risk: call?.risk ?? null,
          capability,
          model: activeModel
        }
      };
    },
    resolveTurnEndOutcome: ({ deltaFailed, deltaBlocked, toolCallsThisTurn, ctx, stopReason, prevOutcome }) =>
      resolveTurnOutcome({
        deltaFailed,
        deltaBlocked,
        toolCallsThisTurn,
        turnAborted: runAborted || signalAborted || Boolean(ctx?.signal?.aborted),
        stopReason,
        runHadFailure,
        runHadBlock,
        prevOutcome
      })
  };
}
