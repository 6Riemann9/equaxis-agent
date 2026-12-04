import fs from "node:fs";
import path from "node:path";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalRequestEvent,
  encodeStructuredApprovalStatus
} from "#protocol/approval-events";
import {
  approvalRoot,
  readApprovalDecision,
  recordL1Decision as persistL1Decision,
  writeApprovalDecision as persistApprovalDecision,
  writeApprovalRequest as persistApprovalRequest
} from "../approval-queue.mjs";
import {
  RISK,
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  policyRuleVersion
} from "../policy.mjs";

/**
 * 解析外部工作区写入策略（prompt / auto / deny）。
 */
export function resolveExternalEditPolicy(targetPath, config, cwd) {
  if (!isOutsideWorkspace(targetPath, cwd)) {
    return { external: false, risk: RISK.MEDIUM, approval: false, reason: "workspace file mutation" };
  }
  const policy = config?.approval?.externalEditPolicy ?? "prompt";
  if (policy === "deny") {
    return { external: true, risk: RISK.BLOCKED, approval: false, reason: "external edit denied by policy" };
  }
  if (policy === "auto" && isWithinConfiguredRoot(targetPath, cwd, config?.approval?.externalEditRoots ?? [])) {
    return { external: true, risk: RISK.MEDIUM, approval: false, reason: "external edit root auto-approved" };
  }
  if (config?.approval?.writesOutsideWorkspace !== false || policy === "prompt") {
    return { external: true, risk: RISK.HIGH, approval: true, reason: "write outside workspace" };
  }
  return { external: true, risk: RISK.MEDIUM, approval: false, reason: "external write allowed" };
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
 * 等待 Web 审批队列决策：基于 fs.watch 事件唤醒，辅以有界轮询兜底。
 */
export async function waitForWebApproval(projectRoot, cfg, requestId, signal) {
  const web = cfg.approval?.webQueue;
  if (!web?.enabled) return null;
  const timeoutMs = Math.max(1000, web.timeoutMs ?? 60_000);
  const deadline = Date.now() + timeoutMs;
  const decisionsDir = path.join(approvalRoot(projectRoot, cfg.traceDir), "decisions");
  let watcher = null;
  let wake = null;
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
      await sleep(pollMs);
    }
    return null;
  } finally {
    watcher?.close();
  }
}

/**
 * 单次工具调用 HITL 审批流：支持本轮批量审批、TUI 交互（含 denyRephrase）及 headless Web 队列。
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
  state.phase = "awaiting_approval";
  trace(ctx, "approval_requested", decision);
  updateStatus(ctx);

  const inputRecord = event.input && typeof event.input === "object" ? event.input : {};
  const summary = event.toolName === "bash"
    ? String(inputRecord.command ?? "")
    : String(inputRecord.path ?? event.toolName);

  let webRequestId = null;
  try {
    webRequestId = writeWebApprovalRequest(projectRoot, config, event.toolCallId, event.toolName, summary, classification.reason);
  } catch (error) {
    trace(ctx, "approval_queue_write_failed", { error: String(error) });
  }

  let approved = false;
  let batchApproved = false;
  if (state.batchApprovedTurn && config.approval?.batchPerTurn) {
    approved = true;
    batchApproved = true;
    trace(ctx, "approval_batched", decision);
  } else if (ctx.hasUI) {
    ctx.ui.notify(`${classification.reason}\n\n${summary.slice(0, 1200)}`, "warning");
    const options = ["Approve this call", "Deny this call"];
    if (config.approval?.denyRephrase) options.push("Deny and rephrase this call");
    if (config.approval?.batchPerTurn) options.push("Approve this call and all remaining high-risk calls this turn");
    const dialogTimeout = Math.max(10000, config.approval?.webQueue?.timeoutMs ?? 60_000);
    const structuredEvent = createApprovalRequestEvent({
      approvalId: event.toolCallId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: classification.risk,
      reason: classification.reason,
      summary
    });
    let choice;
    try {
      ctx.ui.setStatus?.(
        EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
        encodeStructuredApprovalStatus(structuredEvent)
      );
      choice = await ctx.ui.select(
        `[approval:${event.toolCallId}] High-risk ${event.toolName} action: ${classification.reason}`,
        options,
        { signal: ctx.signal, timeout: dialogTimeout }
      );
    } finally {
      ctx.ui.setStatus?.(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, undefined);
    }
    approved = choice?.startsWith("Approve") ?? false;
    if (choice?.startsWith("Approve this call and all")) {
      state.batchApprovedTurn = true;
      batchApproved = true;
    }
    if (!approved && choice?.startsWith("Deny and rephrase")) {
      state.blockedCalls += 1;
      state.phase = "planning";
      const denyReason = `High-risk action denied; rephrase to avoid: ${classification.reason}`;
      trace(ctx, "approval_denied_rephrase", decision);
      updateStatus(ctx);
      return { approved: false, rephrase: true, block: { block: true, reason: `Reliability Harness: ${denyReason}` } };
    }
  } else if (!config.approval?.webQueue?.enabled) {
    state.blockedCalls += 1;
    state.phase = "planning";
    trace(ctx, "tool_blocked", { ...decision, reason: "high-risk action has no approval UI" });
    updateStatus(ctx);
    return { approved: false, block: { block: true, reason: "Reliability Harness: high-risk action blocked because approval UI is unavailable" } };
  } else {
    const webDecision = await waitForWebApproval(projectRoot, config, event.toolCallId, ctx.signal);
    if (webDecision === null) {
      state.blockedCalls += 1;
      state.phase = "planning";
      trace(ctx, "tool_blocked", { ...decision, reason: `no web approval decision within ${config.approval.webQueue.timeoutMs}ms` });
      updateStatus(ctx);
      return { approved: false, block: { block: true, reason: "Reliability Harness: high-risk action blocked; no web approval decision arrived in time" } };
    }
    approved = webDecision === "approve";
  }

  if (webRequestId) {
    try {
      writeWebApprovalDecision(projectRoot, config, event.toolCallId, approved ? "approve" : "deny");
    } catch {
      // best effort
    }
  }

  if (!approved) {
    state.blockedCalls += 1;
    state.phase = "planning";
    trace(ctx, "approval_denied", decision);
    updateStatus(ctx);
    return { approved: false, block: { block: true, reason: "Reliability Harness: high-risk action denied by user" } };
  }

  state.approvedCalls += 1;
  trace(ctx, "approval_granted", { ...decision, batch: batchApproved });
  return { approved: true, batchApproved };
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
