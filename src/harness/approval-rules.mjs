import crypto from "node:crypto";
import path from "node:path";
import { redactApprovalText } from "#protocol/approval-events";
import { RISK, isOutsideWorkspace, isWithinConfiguredRoot } from "../policy.mjs";
import { extractCommandApprovalSignature } from "../shell-ast.mjs";

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_DENY_REPHRASE_PER_TURN = 3;

export const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "pwsh", "cmd", "shell", "sh", "zsh"]);
const SENSITIVE_ARG_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|auth(?:orization)?|cookie|credential|private[-_]?key|bearer)/i;
const PATH_SCOPED_MUTATION_TOOLS = new Set(["write", "write_file", "edit", "edit_file", "multi_edit", "apply_patch"]);

/**
 * 解析单轮 denyRephrase 最大重审次数上限，防止拒绝重述引发无限弹窗循环。
 * @param {Record<string, any> | undefined | null} config
 * @returns {number}
 */
export function resolveMaxDenyRephrasePerTurn(config) {
  const raw = config?.approval?.maxDenyRephrasePerTurn;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  return DEFAULT_MAX_DENY_REPHRASE_PER_TURN;
}

/**
 * 解析审批超时配置（毫秒）：显式传入 `0` 表示永不超时；走 Web 队列且配置了 `webQueue.timeoutMs` 时优先采用；默认 `DEFAULT_APPROVAL_TIMEOUT_MS` (120s)。
 * @param {Record<string, any> | undefined | null} config
 * @param {{ preferWebQueue?: boolean }} [options]
 * @returns {number}
 */
export function resolveApprovalTimeoutMs(config, options = {}) {
  if (options.preferWebQueue) {
    const webTimeout = config?.approval?.webQueue?.timeoutMs;
    if (typeof webTimeout === "number" && Number.isFinite(webTimeout) && webTimeout >= 0) {
      return webTimeout === 0 ? 0 : Math.max(100, Math.trunc(webTimeout));
    }
  }
  const rawTimeout = config?.approval?.timeoutMs;
  if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 0) {
    return Math.trunc(rawTimeout);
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
  if (toolName === "schedule_manage") {
    const { action, id, name, schedule, maxBudgetUsd, maxTotalBudgetUsd, isolatedWorktree, enforceIsolatedWorktree, prompt } = input;
    return redactApprovalText(["schedule_manage",action,id || name,schedule,
      "USD per run " + (maxBudgetUsd ?? "-") + " / total " + (maxTotalBudgetUsd ?? "-"),
      "worktree " + (enforceIsolatedWorktree ? "required" : isolatedWorktree ? "isolated" : "shared"),prompt].filter(Boolean).join(" · "),1100);
  }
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
  const raw = String(rawPath ?? "").trim().replace(/\\/g, "/");
  if (!raw) return "";
  const normalized = path.posix
    .normalize(raw)
    .replace(/^([A-Z]):\//, (_, drive) => `${drive.toLowerCase()}:/`)
    .replace(/\/+$/, "");
  if (!normalized || normalized === ".") return "";
  if (normalized.includes("/")) {
    const dir = path.posix.dirname(normalized);
    return dir && dir !== "." ? dir : normalized;
  }
  return normalized;
}

function collectNormalizedMultiTargets(lower, record) {
  const out = [];
  const push = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    const prefix = normalizeTargetPrefix(candidate);
    if (prefix) out.push(prefix);
  };
  if (Array.isArray(record.files)) {
    for (const entry of record.files) {
      if (typeof entry === "string") push(entry);
      else if (entry && typeof entry === "object") {
        push(entry.path ?? entry.filePath ?? entry.file_path ?? entry.file ?? entry.targetPath);
      }
    }
  }
  if (Array.isArray(record.paths)) {
    for (const item of record.paths) push(item);
  }
  if (lower === "ast_rename" && record.expectedHashes && typeof record.expectedHashes === "object") {
    for (const item of Object.keys(record.expectedHashes)) push(item);
  }
  return [...new Set(out)].sort();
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

  const rawPath = record.path ?? record.filePath ?? record.file_path ?? record.file ?? record.targetPath;
  if (typeof rawPath === "string" && rawPath.trim()) {
    const prefix = normalizeTargetPrefix(rawPath);
    if (prefix) {
      return redactApprovalText(`${lower}:${prefix}`, 256, { singleLine: true }) || `${lower}:<path>`;
    }
  }

  const multiTargets = collectNormalizedMultiTargets(lower, record);
  if (multiTargets.length > 0) {
    const joined = multiTargets.join(",");
    const scope =
      joined.length <= 200
        ? joined
        : `${multiTargets.slice(0, 3).join(",")}+${multiTargets.length - 3}#${crypto.createHash("sha256").update(joined).digest("hex").slice(0, 12)}`;
    return redactApprovalText(`${lower}:${scope}`, 256, { singleLine: true }) || `${lower}:<multi>`;
  }

  if (PATH_SCOPED_MUTATION_TOOLS.has(lower)) {
    return `${lower}:<empty>`;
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
        "file_path" in inputOrMeta ||
        "files" in inputOrMeta ||
        "paths" in inputOrMeta ||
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
  if (target === "*") {
    state.sessionApprovalRules.length = 0;
    return true;
  }
  let removed = 0;
  for (let i = state.sessionApprovalRules.length - 1; i >= 0; i -= 1) {
    const entry = state.sessionApprovalRules[i];
    if (entry && (entry.id === target || entry.signature === target)) {
      state.sessionApprovalRules.splice(i, 1);
      removed += 1;
    }
  }
  if (removed > 0) return true;
  if (/^\d+$/.test(target)) {
    const oneBased = Number(target);
    if (oneBased >= 1 && oneBased <= state.sessionApprovalRules.length) {
      state.sessionApprovalRules.splice(oneBased - 1, 1);
      return true;
    }
  }
  return false;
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

export function buildRuleMetadata(event, classification, signature) {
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

  if (toolName === "schedule_manage") return {ruleId,allowHint:""};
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
