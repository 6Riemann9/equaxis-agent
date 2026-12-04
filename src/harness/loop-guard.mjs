import { createHash } from "node:crypto";
import path from "node:path";
import { StaleEditGuard } from "#sandbox/workspace-guard";
import { isOutsideWorkspace, RISK, validateToolInput } from "../policy.mjs";
import { evaluateResultContract } from "../tool-contract.mjs";
import { registerRepairAttempt, validationFeedback } from "../tool-repair.mjs";

export function createLoopGuardState() {
  return {
    consecutiveCalls: { signature: "", count: 0 },
    repairAttempts: new Map(),
    consecutiveFailedTurns: 0,
    staleEdit: new StaleEditGuard()
  };
}

export function recordFileRead(loopState, filePath, cwd, options = {}) {
  try {
    if (!loopState?.staleEdit || !filePath) return null;
    return loopState.staleEdit.recordRead(filePath, cwd ?? process.cwd(), options);
  } catch {
    return null;
  }
}

export function resetLoopGuardTurn(loopState) {
  loopState.consecutiveCalls = { signature: "", count: 0 };
  loopState.repairAttempts.clear();
}

export function computeCallSignature(toolName, input) {
  return `${toolName}:${createHash("sha256").update(JSON.stringify(input ?? {})).digest("hex").slice(0, 16)}`;
}

function trackRepairValidation(loopState, toolName, validation, maxRepairAttemptsPerError) {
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
 * 输入校验与修复次数上限控制：
 * 不修改模型参数，仅依据唯一 repairAttempts 账本决定是否允许继续提示重试。
 * @param {any} loopState
 * @param {{ toolName: string; input: any; cwd?: string; allowedRoots?: string[]; maxRepairAttemptsPerError?: number; skipStaleGuard?: boolean }} options
 * @returns {{ ok: true } | { ok: false; validation: any; repair: any; feedback: any; reason: string }}
 */
export function validateAndTrackRepair(
  loopState,
  { toolName, input, cwd, allowedRoots = [], maxRepairAttemptsPerError, skipStaleGuard = false }
) {
  const validation =
    validateToolInput(toolName, input) ??
    (!skipStaleGuard
      ? loopState?.staleEdit?.validateBeforeEdit(toolName, input, {
          cwd: cwd ?? process.cwd(),
          allowedRoots
        })
      : null) ??
    null;
  if (!validation) return { ok: true };
  return trackRepairValidation(loopState, toolName, validation, maxRepairAttemptsPerError);
}

/**
 * 依据策略判定结果（externalEditPolicy / externalEditRoots / 审批状态）计算受控允许写入根列表，
 * 避免 StaleEditGuard 在 policy 之前错误拦截合法或待审批的外部编辑。
 */
export function resolveExternalAllowedRoots({ targetPath, cwd, config, classification, desktopMode }) {
  const cfgRoots = Array.isArray(config?.approval?.externalEditRoots)
    ? config.approval.externalEditRoots
    : [];
  if (!targetPath) return cfgRoots;
  const outside = isOutsideWorkspace(targetPath, cwd);
  if (!outside) return cfgRoots;
  const extPolicy = config?.approval?.externalEditPolicy ?? "prompt";
  if (extPolicy === "deny") return [];
  if (extPolicy === "auto") return cfgRoots;
  if (
    extPolicy === "prompt" &&
    classification?.risk !== RISK.BLOCKED &&
    (classification?.approval || desktopMode === "acceptEdits" || desktopMode === "auto" || desktopMode === "bypass")
  ) {
    return [...cfgRoots, path.dirname(path.resolve(cwd, targetPath))];
  }
  return cfgRoots;
}

/**
 * 在策略判定（含 externalEditPolicy / externalEditRoots 计算）之后再执行写前陈旧编辑与路径校验。
 * @param {any} loopState
 * @param {{ toolName: string; input: any; cwd?: string; config?: any; classification?: any; desktopMode?: string | null; maxRepairAttemptsPerError?: number }} options
 * @returns {{ ok: true } | { ok: false; validation: any; repair: any; feedback: any; reason: string }}
 */
export function validateStaleEditAfterPolicy(
  loopState,
  { toolName, input, cwd, config, classification, desktopMode, maxRepairAttemptsPerError }
) {
  const rawTargetPath = typeof input?.path === "string" ? input.path : "";
  if (!rawTargetPath || classification?.risk === RISK.BLOCKED) return { ok: true };
  const allowedRoots = resolveExternalAllowedRoots({
    targetPath: rawTargetPath,
    cwd: cwd ?? process.cwd(),
    config,
    classification,
    desktopMode
  });
  const validation =
    loopState?.staleEdit?.validateBeforeEdit(toolName, input, {
      cwd: cwd ?? process.cwd(),
      allowedRoots
    }) ?? null;
  if (!validation) return { ok: true };
  return trackRepairValidation(loopState, toolName, validation, maxRepairAttemptsPerError);
}

export function formatValidationFailureTrace(check, toolName, redactedInput) {
  return {
    toolName,
    field: check?.validation?.field ?? null,
    errorCode: check?.validation?.code ?? "VALIDATION_FAILED",
    retryable: check?.validation?.retryable ?? true,
    repairAttempt: check?.repair?.attempt ?? 0,
    maxRepairAttempts: check?.repair?.maxAttempts ?? 0,
    repairAllowed: check?.repair?.allowed ?? false,
    input: redactedInput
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

const VALID_CONNECTOR_POLICIES = new Set(["allow", "ask", "block"]);

/**
 * 解析 EQUAXIS_DESKTOP_CONNECTOR_POLICIES（支持 Record<string, policy> 与 Array<{ id, policy }>）。
 * 非法 JSON 或未知策略值安全降级为空映射，不抛异常。
 * @param {string | undefined | null} rawPoliciesJson
 * @returns {Map<string, { connector: string; policy: "allow" | "ask" | "block" }>}
 */
function parseConnectorPolicies(rawPoliciesJson) {
  const map = new Map();
  if (typeof rawPoliciesJson !== "string" || !rawPoliciesJson.trim()) return map;
  let parsed;
  try {
    parsed = JSON.parse(rawPoliciesJson);
  } catch {
    return map;
  }
  const addEntry = (rawKey, rawPolicy) => {
    const connector = typeof rawKey === "string" ? rawKey.trim() : "";
    const policy = typeof rawPolicy === "string" ? rawPolicy.trim().toLowerCase() : "";
    if (!connector || !VALID_CONNECTOR_POLICIES.has(policy)) return;
    map.set(connector.toLowerCase(), {
      connector,
      policy: /** @type {"allow" | "ask" | "block"} */ (policy)
    });
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === "object") {
        addEntry(item.id ?? item.connector, item.policy);
      }
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [key, val] of Object.entries(parsed)) {
      addEntry(key, val);
    }
  }
  return map;
}

/**
 * 基于连接器策略映射评估工具调用策略（精确名 > 类别映射 > MCP 前缀）。
 * @param {string} toolName
 * @param {string | undefined} [rawPoliciesJson]
 * @returns {{ matched: boolean; connector?: string; policy?: "allow" | "ask" | "block" }}
 */
export function evaluateConnectorPolicy(
  toolName,
  rawPoliciesJson = process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES
) {
  const policies = parseConnectorPolicies(rawPoliciesJson);
  const rawName = typeof toolName === "string" ? toolName.trim() : "";
  if (!rawName || policies.size === 0) return { matched: false };

  const lower = rawName.toLowerCase();
  const exact = policies.get(lower);
  if (exact) return { matched: true, connector: exact.connector, policy: exact.policy };

  const candidates = [];
  if (lower.startsWith("web_search")) {
    candidates.push("search", "firecrawl", "browser");
  } else if (lower === "web_crawl" || lower === "web_fetch") {
    candidates.push("web-crawler", "browser", "search", "firecrawl");
  } else if (lower.startsWith("web_")) {
    candidates.push("browser", "search", "firecrawl");
  } else if (lower === "browser" || lower.startsWith("browser_") || lower.startsWith("playwright_")) {
    candidates.push("browser");
  } else if (lower.startsWith("firecrawl")) {
    candidates.push("firecrawl", "search");
  } else if (lower.startsWith("fetch")) {
    candidates.push("search", "firecrawl");
  } else if (lower === "read" || lower === "write" || lower === "edit") {
    candidates.push("filesystem");
  } else if (lower === "bash" || lower === "powershell") {
    candidates.push("shell");
  } else if (lower.startsWith("github") || lower.startsWith("gh_")) {
    candidates.push("github");
  } else if (lower.startsWith("lsp")) {
    candidates.push("lsp-adapter", "mcp-bridge", "lsp");
  } else if (lower.startsWith("dap")) {
    candidates.push("dap-adapter", "mcp-bridge", "dap");
  } else if (lower.startsWith("advisor")) {
    candidates.push("mcp-bridge", "advisor");
  } else if (lower === "memory" || lower.startsWith("memory_")) {
    candidates.push("memory-mcp", "memory");
  } else if (lower.startsWith("companion_")) {
    candidates.push("companion");
  }

  // MCP 工具名：<connector>_* / mcp_<connector>_* / mcp__<connector>__*
  if (lower.startsWith("mcp__")) {
    const rest = lower.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) candidates.push(rest.slice(0, sep));
  } else if (lower.startsWith("mcp_")) {
    const rest = lower.slice(4);
    for (let idx = rest.lastIndexOf("_"); idx > 0; idx = rest.lastIndexOf("_", idx - 1)) {
      candidates.push(rest.slice(0, idx));
    }
  } else {
    for (let idx = lower.lastIndexOf("_"); idx > 0; idx = lower.lastIndexOf("_", idx - 1)) {
      candidates.push(lower.slice(0, idx));
    }
  }

  for (const cand of candidates) {
    const entry = policies.get(cand);
    if (entry) return { matched: true, connector: entry.connector, policy: entry.policy };
  }
  return { matched: false };
}

function extractContentJsonObject(content) {
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content.trim());
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== undefined && block.type !== "text") continue;
    if (typeof block.text !== "string") continue;
    const trimmed = block.text.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // ignore non-JSON text blocks
    }
  }
  return null;
}

/**
 * 从 tool_result 事件提取结构化结果契约与载荷，并委托 evaluateResultContract 执行单次语义校验。
 * @param {any} event
 * @param {Record<string, any>} [contractMap]
 */
export function evaluateToolResultContractFromEvent(event, contractMap) {
  if (!event || typeof event !== "object" || event.isError) return null;
  const toolName = typeof event.toolName === "string" ? event.toolName.trim() : "";
  if (!toolName) return null;

  const detailsObj =
    event.details && typeof event.details === "object" && !Array.isArray(event.details)
      ? event.details
      : null;
  const mapContract =
    contractMap && typeof contractMap === "object" && !Array.isArray(contractMap)
      ? contractMap[toolName]
      : null;
  const contract = detailsObj?.resultContract ?? mapContract ?? null;
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) return null;

  const hasDataKeys = detailsObj ? Object.keys(detailsObj).some((k) => k !== "resultContract") : false;
  const payload = hasDataKeys
    ? detailsObj
    : (extractContentJsonObject(event.content) ?? detailsObj);

  return evaluateResultContract(toolName, payload, contract);
}
