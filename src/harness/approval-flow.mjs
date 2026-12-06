import crypto from "node:crypto";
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
import {
  RISK,
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  policyRuleVersion
} from "../policy.mjs";
import { extractCommandApprovalSignature } from "../shell-ast.mjs";

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "pwsh", "cmd", "shell", "sh", "zsh"]);
const SENSITIVE_ARG_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|auth(?:orization)?|cookie|credential|private[-_]?key|bearer)/i;

/**
 * 解析审批超时配置（毫秒）：显式传入 `0` 表示永不超时；默认 `DEFAULT_APPROVAL_TIMEOUT_MS` (120s)。
 * @param {Record<string, any> | undefined | null} config
 * @param {{ preferWebQueue?: boolean }} [options]
 * @returns {number}
 */
export function resolveApprovalTimeoutMs(config, options = {}) {
  const rawTimeout = config?.approval?.timeoutMs;
  if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 0) {
    return Math.trunc(rawTimeout);
  }
  if (options.preferWebQueue) {
    const webTimeout = config?.approval?.webQueue?.timeoutMs;
    if (typeof webTimeout === "number" && Number.isFinite(webTimeout) && webTimeout >= 0) {
      return webTimeout === 0 ? 0 : Math.max(100, Math.trunc(webTimeout));
    }
  }
  return DEFAULT_APPROVAL_TIMEOUT_MS;
}

/**
 * 将内部风险等级枚举格式化为人类可读的风险标签。
 * @param {unknown} risk
 * @returns {"Low-risk" | "Medium-risk" | "High-risk" | "Blocked"}
 */
export function formatRiskLabel(risk) {
  switch (String(risk ?? "").toLowerCase()) {
    case RISK.LOW:
      return "Low-risk";
    case RISK.MEDIUM:
      return "Medium-risk";
    case RISK.BLOCKED:
      return "Blocked";
    case RISK.HIGH:
    default:
      return "High-risk";
  }
}

/**
 * 格式化 `mcp_*` 工具的脱敏参数摘要，屏蔽凭据字段并对长参数做有界截断。
 * @param {string} toolName
 * @param {unknown} input
 * @returns {string}
 */
export function formatMcpToolSummary(toolName, input) {
  const safeName = String(toolName ?? "mcp_tool").trim() || "mcp_tool";
  const record = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const parts = [];
  for (const [key, val] of Object.entries(record)) {
    if (parts.length >= 6) {
      parts.push("…");
      break;
    }
    if (SENSITIVE_ARG_KEY_RE.test(key)) {
      parts.push(`${key}=[REDACTED]`);
      continue;
    }
    let formattedVal;
    if (typeof val === "string") {
      formattedVal = JSON.stringify(redactApprovalText(val, 96, { singleLine: true }));
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      formattedVal = String(val);
    } else if (Array.isArray(val)) {
      formattedVal = `[${val.length} items]`;
    } else if (val && typeof val === "object") {
      formattedVal = "{…}";
    } else {
      continue;
    }
    parts.push(`${key}=${formattedVal}`);
  }
  const summary = parts.length > 0 ? `${safeName}(${parts.join(", ")})` : safeName;
  return redactApprovalText(summary, 480, { singleLine: true }) || safeName;
}

/**
 * 为审批提示与结构化事件生成脱敏且可读的工具调用摘要。
 * @param {string} toolName
 * @param {unknown} input
 * @returns {string}
 */
export function formatApprovalSummary(toolName, input) {
  const name = String(toolName ?? "tool").trim() || "tool";
  const lower = name.toLowerCase();
  const record = input && typeof input === "object" && !Array.isArray(input) ? input : {};

  if (SHELL_TOOL_NAMES.has(lower)) {
    return redactApprovalText(String(record.command ?? ""), 1024) || name;
  }
  if (/^mcp(?:__|_|[:/])/i.test(lower)) {
    return formatMcpToolSummary(name, record);
  }
  if (typeof record.path === "string" && record.path.trim()) {
    return redactApprovalText(record.path, 512, { singleLine: true }) || name;
  }
  if (typeof record.filePath === "string" && record.filePath.trim()) {
    return redactApprovalText(record.filePath, 512, { singleLine: true }) || name;
  }
  if (typeof record.url === "string" && record.url.trim()) {
    return redactApprovalText(record.url, 512, { singleLine: true }) || name;
  }
  if (Object.keys(record).length > 0) {
    return formatMcpToolSummary(name, record);
  }
  return name;
}

function normalizeFallbackExecutable(rawToken) {
  const stripped = String(rawToken ?? "")
    .replace(/^[&.]\s*/, "")
    .trim();
  if (!stripped) return "";
  const slashNorm = stripped.replace(/\\/g, "/");
  const base = slashNorm.split("/").pop() ?? slashNorm;
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

function normalizeTargetPrefix(rawPath) {
  const cleaned = String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
  if (!cleaned) return "";
  if (cleaned.includes("/")) {
    const dir = path.posix.dirname(cleaned);
    return dir && dir !== "." ? dir : cleaned;
  }
  return cleaned;
}

/**
 * 纯函数：提取单次工具调用的会话级审批签名（Shell 优先复用 AST 签名提取器，其它工具提取 `toolName:目标前缀`）。
 * @param {string} toolName
 * @param {unknown} input
 * @returns {string}
 */
export function deriveApprovalRuleSignature(toolName, input) {
  const lower = String(toolName ?? "").trim().toLowerCase() || "tool";
  const record = input && typeof input === "object" && !Array.isArray(input) ? input : {};

  if (SHELL_TOOL_NAMES.has(lower)) {
    const dialect = lower === "powershell" || lower === "pwsh" ? "powershell" : lower === "cmd" ? "cmd" : "bash";
    const cmd = String(record.command ?? "").trim();
    if (!cmd) return `${dialect}:<empty>`;
    const astDialect = dialect === "cmd" ? "auto" : dialect;
    const astSig = extractCommandApprovalSignature(cmd, astDialect);
    const body = astSig || normalizeFallbackExecutable(cmd.split(/\s+/)[0] ?? "");
    return redactApprovalText(`${dialect}:${body || "<unknown>"}`, 256, { singleLine: true }) || `${dialect}:<unknown>`;
  }

  const rawPath = record.path ?? record.filePath ?? record.file ?? record.targetPath;
  if (typeof rawPath === "string" && rawPath.trim()) {
    const prefix = normalizeTargetPrefix(rawPath);
    return redactApprovalText(`${lower}:${prefix}`, 256, { singleLine: true }) || `${lower}:*`;
  }

  if (typeof record.url === "string" && record.url.trim()) {
    try {
      const parsed = new URL(record.url.trim());
      return redactApprovalText(`${lower}:${parsed.origin}`, 256, { singleLine: true }) || `${lower}:*`;
    } catch {
      return redactApprovalText(`${lower}:${record.url.trim().slice(0, 64)}`, 256, { singleLine: true }) || `${lower}:*`;
    }
  }

  if (/^mcp(?:__|_|[:/])/i.test(lower)) {
    const repoScope =
      record.owner && record.repo
        ? `${record.owner}/${record.repo}`
        : record.repo ?? record.project ?? record.workspace ?? record.channel ?? "*";
    return redactApprovalText(`${lower}:${String(repoScope)}`, 256, { singleLine: true }) || `${lower}:*`;
  }

  if (lower === "sandbox_escalation") {
    const escKind = String(record.escalationKind ?? "policy").trim().toLowerCase();
    const target = typeof record.blockedTarget === "string" ? record.blockedTarget.trim() : "*";
    return redactApprovalText(`${lower}:${escKind}:${target}`, 256, { singleLine: true }) || `${lower}:*`;
  }

  return `${lower}:*`;
}

function ensureSessionApprovalRules(state) {
  if (!state || typeof state !== "object") return [];
  if (!Array.isArray(state.sessionApprovalRules)) {
    state.sessionApprovalRules = [];
  }
  return state.sessionApprovalRules;
}

/**
 * 匹配当前调用是否已被会话级记忆规则放行。
 * @param {Record<string, any> | undefined | null} state
 * @param {string} toolNameOrSignature
 * @param {unknown} [input]
 * @returns {boolean}
 */
export function matchesSessionApprovalRule(state, toolNameOrSignature, input) {
  const rules = Array.isArray(state?.sessionApprovalRules) ? state.sessionApprovalRules : [];
  if (rules.length === 0) return false;
  const candidateSig =
    input === undefined && typeof toolNameOrSignature === "string" && toolNameOrSignature.includes(":")
      ? toolNameOrSignature.trim()
      : deriveApprovalRuleSignature(toolNameOrSignature, input);
  return rules.some((rule) => rule && rule.signature === candidateSig);
}

/**
 * 记录一条会话级审批允许规则（按签名去重）。
 * @param {Record<string, any>} state
 * @param {string | Record<string, any>} toolNameOrRule
 * @param {unknown} [inputOrMeta]
 * @param {Record<string, any>} [maybeMeta]
 */
export function addSessionApprovalRule(state, toolNameOrRule, inputOrMeta, maybeMeta) {
  const rules = ensureSessionApprovalRules(state);
  let signature = "";
  let toolName = "tool";
  let summary = "";
  let reason = "";

  if (toolNameOrRule && typeof toolNameOrRule === "object") {
    toolName = String(toolNameOrRule.toolName ?? "tool").trim() || "tool";
    signature =
      typeof toolNameOrRule.signature === "string" && toolNameOrRule.signature.trim()
        ? toolNameOrRule.signature.trim()
        : deriveApprovalRuleSignature(toolName, toolNameOrRule.input);
    summary = redactApprovalText(toolNameOrRule.summary ?? "", 256, { singleLine: true });
    reason = redactApprovalText(toolNameOrRule.reason ?? "", 256, { singleLine: true });
  } else {
    const rawStr = String(toolNameOrRule ?? "").trim();
    const looksLikeToolAndInput =
      inputOrMeta !== undefined &&
      inputOrMeta !== null &&
      typeof inputOrMeta === "object" &&
      !Array.isArray(inputOrMeta) &&
      (maybeMeta !== undefined ||
        "command" in inputOrMeta ||
        "path" in inputOrMeta ||
        "filePath" in inputOrMeta ||
        "url" in inputOrMeta ||
        !rawStr.includes(":"));
    if (looksLikeToolAndInput) {
      toolName = rawStr || "tool";
      signature = deriveApprovalRuleSignature(toolName, inputOrMeta);
      summary = redactApprovalText(maybeMeta?.summary ?? formatApprovalSummary(toolName, inputOrMeta), 256, { singleLine: true });
      reason = redactApprovalText(maybeMeta?.reason ?? "", 256, { singleLine: true });
    } else {
      signature = rawStr || "tool:*";
      const meta = inputOrMeta && typeof inputOrMeta === "object" ? inputOrMeta : {};
      toolName = String(meta.toolName ?? (signature.split(":")[0] || "tool")).trim() || "tool";
      summary = redactApprovalText(meta.summary ?? "", 256, { singleLine: true });
      reason = redactApprovalText(meta.reason ?? "", 256, { singleLine: true });
    }
  }

  const existing = rules.find((r) => r && r.signature === signature);
  if (existing) {
    if (summary) existing.summary = summary;
    if (reason) existing.reason = reason;
    return existing;
  }

  const entry = {
    id: `sar-${crypto.randomUUID().slice(0, 8)}`,
    signature,
    toolName,
    ...(summary ? { summary } : {}),
    ...(reason ? { reason } : {}),
    createdAt: new Date().toISOString()
  };
  rules.push(entry);
  return entry;
}

/**
 * 列出当前会话所有已记忆的允许规则。
 * @param {Record<string, any> | undefined | null} state
 */
export function listSessionApprovalRules(state) {
  const rules = Array.isArray(state?.sessionApprovalRules) ? state.sessionApprovalRules : [];
  return rules.map((entry) => ({ ...entry }));
}

/**
 * 撤销一条会话级允许规则（支持按规则 ID、签名或 1-based 序号撤销）。
 * @param {Record<string, any> | undefined | null} state
 * @param {string | number} idOrSignature
 * @returns {boolean}
 */
export function revokeSessionApprovalRule(state, idOrSignature) {
  if (!state || !Array.isArray(state.sessionApprovalRules) || state.sessionApprovalRules.length === 0) {
    return false;
  }
  const target = String(idOrSignature ?? "").trim();
  if (!target) return false;
  let idx = state.sessionApprovalRules.findIndex(
    (entry) => entry && (entry.id === target || entry.signature === target)
  );
  if (idx === -1 && /^\d+$/.test(target)) {
    const oneBased = Number(target);
    if (oneBased >= 1 && oneBased <= state.sessionApprovalRules.length) {
      idx = oneBased - 1;
    }
  }
  if (idx === -1) return false;
  state.sessionApprovalRules.splice(idx, 1);
  return true;
}

/**
 * 清空当前会话全部记忆规则，返回移除条数。
 * @param {Record<string, any> | undefined | null} state
 * @returns {number}
 */
export function clearSessionApprovalRules(state) {
  if (!state || !Array.isArray(state.sessionApprovalRules)) return 0;
  const count = state.sessionApprovalRules.length;
  state.sessionApprovalRules.length = 0;
  return count;
}

function buildRuleMetadata(event, classification, signature) {
  const toolName = String(event?.toolName ?? "tool").toLowerCase();
  const ruleId =
    (typeof classification?.ruleId === "string" && classification.ruleId.trim()) ||
    (classification?.matchedRule ? `connector:${classification.matchedRule}` : "") ||
    (SHELL_TOOL_NAMES.has(toolName)
      ? "policy.high_risk_shell"
      : /outside/i.test(String(classification?.reason ?? ""))
        ? "policy.external_write"
        : /^mcp(?:__|_|[:/])/i.test(toolName)
          ? "connector.ask"
          : "policy.approval_required");

  let allowHint = typeof classification?.allowHint === "string" ? classification.allowHint.trim() : "";
  if (!allowHint) {
    if (SHELL_TOOL_NAMES.has(toolName)) {
      allowHint = `Approve once, allow "${signature}" for this session, or add the command prefix to reliability.commandAllowlist.extraCommands.`;
    } else if (/outside/i.test(String(classification?.reason ?? ""))) {
      allowHint = "Approve once, allow this directory for this session, or add the path to reliability.approval.externalEditRoots.";
    } else if (/^mcp(?:__|_|[:/])/i.test(toolName) || classification?.matchedRule) {
      allowHint = "Approve once, allow for this session, or change this connector policy in Settings -> Connectors.";
    } else {
      allowHint = "Approve once, allow matching calls for this session, or switch to Accept Edits / Auto mode.";
    }
  }
  return { ruleId, allowHint };
}

function isTimeoutError(err) {
  if (!err) return false;
  const name = typeof err === "object" && err !== null && "name" in err ? String(err.name) : "";
  const msg = err instanceof Error ? err.message : String(err);
  return name === "TimeoutError" || /timed?\s*out/i.test(msg);
}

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

/**
 * 单次工具调用 HITL 审批流：支持会话记忆规则、本轮批量审批、TUI/RPC 交互（含真实风险等级与三态结束事件）及 headless Web 队列。
 */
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
