import fs from "node:fs";
import path from "node:path";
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
  revokeSessionApprovalRule
} from "./approval-rules.mjs";

export {
  DEFAULT_APPROVAL_TIMEOUT_MS,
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
  revokeSessionApprovalRule
};

function isTimeoutError(err) {
  if (!err) return false;
  const name = typeof err === "object" && err !== null && "name" in err ? String(err.name) : "";
  const msg = err instanceof Error ? err.message : String(err);
  return name === "TimeoutError" || /timed?\s*out/i.test(msg);
}

export function recordL1GateDecision({ projectRoot, traceDir, toolCallId, toolName, risk, reason, config }) {
  try {
    persistL1Decision(projectRoot, traceDir, {
      toolCallId,
      toolName,
      risk,
      reason,
      ruleVersion: policyRuleVersion(config)
    });
    return true;
  } catch {
    return false;
  }
}

export function writeWebApprovalRequest(projectRoot, cfg, requestId, toolName, summary, reason) {
  const web = cfg.approval?.webQueue;
  if (!web?.enabled) return null;
  try {
    return persistApprovalRequest(projectRoot, cfg.traceDir, { requestId, toolName, summary, reason });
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

function syncWebApprovalDecisionSafe({ projectRoot, config, ctx, toolCallId, decision, trace }) {
  try {
    writeWebApprovalDecision(projectRoot, config, toolCallId, decision);
  } catch (err) {
    trace(ctx, "web_approval_sync_failed", {
      toolCallId,
      decision,
      error: redactApprovalText(err instanceof Error ? err.message : String(err), 160)
    });
  }
}

/**
 * 单次工具调用 HITL 审批流：支持会话记忆规则、本轮批量审批、TUI/RPC 交互（含真实风险等级与三态结束事件）及 headless Web 队列。
 */
export async function requestToolApproval({
  event,
  ctx,
  state,
  config,
  projectRoot,
  classification,
  decision,
  trace,
  updateStatus
}) {
  const inputRecord = event.input && typeof event.input === "object" ? event.input : {};
  const sessionSignature = deriveApprovalRuleSignature(event.toolName, inputRecord);

  if (matchesSessionApprovalRule(state, sessionSignature)) {
    state.approvedCalls += 1;
    trace(ctx, "approval_session_rule_matched", { ...decision, signature: sessionSignature });
    return { approved: true, sessionRuleApproved: true, signature: sessionSignature };
  }

  state.phase = "awaiting_approval";
  trace(ctx, "approval_requested", decision);
  updateStatus(ctx);

  const summary = formatApprovalSummary(event.toolName, inputRecord);
  const riskLabel = formatRiskLabel(classification.risk);
  const { ruleId, allowHint } = buildRuleMetadata(event, classification, sessionSignature);
  const dialogTimeout = resolveApprovalTimeoutMs(config);

  let webRequestId = null;
  try {
    webRequestId = writeWebApprovalRequest(projectRoot, config, event.toolCallId, event.toolName, summary, classification.reason);
  } catch (error) {
    trace(ctx, "approval_queue_write_failed", { error: String(error) });
  }

  let approved = false;
  let batchApproved = false;
  let sessionRuleApproved = false;
  let rephrase = false;
  let resolvedOutcome = null;
  let resolvedReason = "";

  if (state.batchApprovedTurn && config.approval?.batchPerTurn) {
    approved = true;
    batchApproved = true;
    resolvedOutcome = "approved";
    resolvedReason = "Approved for remaining high-risk calls this turn";
    trace(ctx, "approval_batched", decision);
  } else if (ctx.hasUI) {
    ctx.ui.notify(`${riskLabel}: ${classification.reason}\n\n${summary.slice(0, 1200)}`, "warning");
    const options = ["Approve this call", "Approve for this session", "Deny this call"];
    if (config.approval?.denyRephrase) options.push("Deny and rephrase this call");
    if (config.approval?.batchPerTurn) options.push("Approve this call and all remaining high-risk calls this turn");

    const structuredEvent = createApprovalRequestEvent({
      approvalId: event.toolCallId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: classification.risk,
      reason: classification.reason,
      summary,
      ruleId,
      allowHint,
      timeoutMs: dialogTimeout,
      sessionSignature,
      rememberForSession: true
    });

    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (ctx.signal?.aborted) {
      controller.abort();
    } else {
      ctx.signal?.addEventListener?.("abort", forwardAbort, { once: true });
    }

    let timeoutTimer = null;
    let timedOut = false;
    const startedAt = Date.now();
    try {
      ctx.ui.setStatus?.(
        EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
        encodeStructuredApprovalStatus(structuredEvent)
      );
      const selectOpts =
        dialogTimeout > 0
          ? { signal: controller.signal, timeout: dialogTimeout }
          : { signal: controller.signal };
      const selectPromise = Promise.resolve(
        ctx.ui.select(
          ctx.mode === "tui" ? `${riskLabel} ${event.toolName}: ${classification.reason}` : `[approval:${event.toolCallId}] ${riskLabel} ${event.toolName} action: ${classification.reason}`,
          options,
          selectOpts
        )
      );

      let choice;
      if (dialogTimeout > 0) {
        const timeoutPromise = new Promise((resolve) => {
          timeoutTimer = setTimeout(() => { timedOut = true; selectPromise.catch(() => undefined); controller.abort(); resolve(undefined); }, dialogTimeout);
        });
        choice = await Promise.race([selectPromise, timeoutPromise]);
      } else {
        choice = await selectPromise;
      }

      if (typeof choice === "string" && choice.length > 0) {
        if (choice.startsWith("Approve for this session")) {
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
          rephrase = true;
          resolvedOutcome = "denied";
          resolvedReason = `High-risk action denied; rephrase to avoid: ${classification.reason}`;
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
    } catch (error) {
      if (isTimeoutError(error) || timedOut) {
        resolvedOutcome = "timeout";
        resolvedReason = `Approval timed out after ${dialogTimeout}ms`;
      } else {
        resolvedOutcome = "cancelled";
        resolvedReason = `Approval cancelled: ${error instanceof Error ? error.message : String(error)}`;
      }
      throw error;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      ctx.signal?.removeEventListener?.("abort", forwardAbort);
      if (resolvedOutcome) {
        try {
          const resolvedEvent = createApprovalResolvedEvent({
            approvalId: event.toolCallId,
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
          trace(ctx, "approval_resolved_status_failed", {
            toolCallId: event.toolCallId,
            error: redactApprovalText(err instanceof Error ? err.message : String(err), 160)
          });
        }
      }
      ctx.ui.setStatus?.(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, undefined);
    }

    if (rephrase) {
      if (webRequestId) {
        syncWebApprovalDecisionSafe({
          projectRoot,
          config,
          ctx,
          toolCallId: event.toolCallId,
          decision: "deny",
          trace
        });
      }
      state.blockedCalls += 1;
      state.phase = "planning";
      trace(ctx, "approval_denied_rephrase", decision);
      updateStatus(ctx);
      return {
        approved: false,
        rephrase: true,
        outcome: "denied",
        block: { block: true, reason: `Reliability Harness: ${resolvedReason}` }
      };
    }
  } else if (!config.approval?.webQueue?.enabled) {
    state.blockedCalls += 1;
    state.phase = "planning";
    trace(ctx, "tool_blocked", { ...decision, reason: "high-risk action has no approval UI" });
    updateStatus(ctx);
    return {
      approved: false,
      outcome: "cancelled",
      block: { block: true, reason: "Reliability Harness: high-risk action blocked because approval UI is unavailable" }
    };
  } else {
    const webTimeout = resolveApprovalTimeoutMs(config, { preferWebQueue: true });
    const webDecision = await waitForWebApproval(projectRoot, config, event.toolCallId, ctx.signal);
    if (webDecision === null) {
      state.blockedCalls += 1;
      state.phase = "planning";
      const isAborted = Boolean(ctx.signal?.aborted);
      const outcome = isAborted ? "cancelled" : "timeout";
      trace(ctx, isAborted ? "approval_cancelled" : "tool_blocked", {
        ...decision,
        reason: isAborted
          ? "Approval cancelled while waiting for web queue"
          : `no web approval decision within ${webTimeout}ms`
      });
      updateStatus(ctx);
      return {
        approved: false,
        outcome,
        block: {
          block: true,
          reason: isAborted
            ? "Reliability Harness: Approval cancelled while waiting for web approval decision"
            : "Reliability Harness: high-risk action blocked; no web approval decision arrived in time"
        }
      };
    }
    approved = webDecision === "approve";
    resolvedOutcome = approved ? "approved" : "denied";
    resolvedReason = approved ? "Approved via web queue" : "Denied via web queue";
  }

  if (webRequestId) {
    syncWebApprovalDecisionSafe({
      projectRoot,
      config,
      ctx,
      toolCallId: event.toolCallId,
      decision: approved ? "approve" : "deny",
      trace
    });
  }

  if (!approved) {
    state.blockedCalls += 1;
    state.phase = "planning";
    if (resolvedOutcome === "timeout") {
      trace(ctx, "approval_timeout", { ...decision, timeoutMs: dialogTimeout, reason: resolvedReason });
      updateStatus(ctx);
      return {
        approved: false,
        outcome: "timeout",
        block: { block: true, reason: `Reliability Harness: ${resolvedReason}` }
      };
    }
    if (resolvedOutcome === "cancelled") {
      trace(ctx, "approval_cancelled", { ...decision, reason: resolvedReason });
      updateStatus(ctx);
      return {
        approved: false,
        outcome: "cancelled",
        block: { block: true, reason: `Reliability Harness: ${resolvedReason}` }
      };
    }
    trace(ctx, "approval_denied", decision);
    updateStatus(ctx);
    return {
      approved: false,
      outcome: "denied",
      block: {
        block: true,
        reason: `Reliability Harness: ${riskLabel.toLowerCase()} action denied by user`
      }
    };
  }

  state.approvedCalls += 1;
  trace(ctx, "approval_granted", {
    ...decision,
    batch: batchApproved,
    sessionRule: sessionRuleApproved
  });
  return {
    approved: true,
    outcome: "approved",
    batchApproved,
    sessionRuleApproved,
    ...(sessionRuleApproved ? { signature: sessionSignature } : {})
  };
}

export async function requestSessionForkApproval({ event, ctx, config, state, trace }) {
  if (!config.approval?.sessionFork || state.mode !== "enforce") return undefined;
  if (!ctx.hasUI) {
    trace(ctx, "fork_blocked", { entryId: event.entryId, reason: "approval UI unavailable" });
    return { cancel: true };
  }
  const approved = await ctx.ui.confirm(
    "Fork governed session?",
    "The Harness state will be reconstructed from the selected branch. Continue?"
  );
  trace(ctx, approved ? "fork_approved" : "fork_blocked", { entryId: event.entryId });
  if (!approved) return { cancel: true };
  return undefined;
}
