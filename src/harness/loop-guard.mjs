import { createHash } from "node:crypto";
import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import { StaleEditGuard } from "#sandbox/workspace-guard";
import { isOutsideWorkspace, resolveConnectorToolPolicy, RISK, validateToolInput } from "../policy.mjs";
import { evaluateResultContract } from "../tool-contract.mjs";
import { registerRepairAttempt, validationFeedback } from "../tool-repair.mjs";

const WRITE_SYNC_TOOLS = new Set(["read", "write", "edit", "multi_edit", "apply_patch", "ast_rename", "checkpoint_undo"]);
const READ_ONLY_LOOP_TOOLS = new Set(["read", "grep", "grep_batch", "find", "ls"]);
const POLLING_LOOP_TOOLS = new Set([
  "subagent_check",
  "subagent_wait",
  "subagent_list",
  "subagent_messages",
  "swarm_wait",
  "read_board",
  "companion_task_status",
  "companion_logs"
]);

export function createLoopGuardState(options = {}) {
  return {
    consecutiveCalls: { signature: "", count: 0 },
    repairAttempts: new Map(),
    consecutiveFailedTurns: 0,
    errorSignatureWindow: [],
    readOnlyStreak: 0,
    readTargetHits: new Map(),
    editFailCounts: new Map(),
    consecutiveTimeouts: 0,
    madeProgressThisTurn: false,
    staleEdit: options?.staleEdit ?? new StaleEditGuard()
  };
}

export function recordFileRead(loopState, filePath, cwd, options = {}) {
  try {
    if (!loopState?.staleEdit || !filePath) return null;
    return loopState.staleEdit.recordRead(filePath, cwd ?? process.cwd(), options);
  } catch {
    // catch-ok: 忽略非工作区或不存在路径的读取快照记录
    return null;
  }
}

export function resetLoopGuardTurn(loopState, { preserveConsecutiveCalls = false } = {}) {
  if (!preserveConsecutiveCalls) {
    loopState.consecutiveCalls = { signature: "", count: 0 };
  }
  loopState.repairAttempts.clear();
  loopState.madeProgressThisTurn = false;
}

/**
 * 每次用户发起新运行（agent_start / session_start / session_tree）重置跨步防循环状态；
 * turn_start 仅重置单步进度标记，保留跨 LLM step 的重复调用、错误震荡与只读空转检测。
 */
export function resetLoopGuardRun(loopState) {
  resetLoopGuardTurn(loopState);
  loopState.consecutiveFailedTurns = 0;
  loopState.errorSignatureWindow = [];
  loopState.readOnlyStreak = 0;
  loopState.readTargetHits?.clear?.();
  loopState.editFailCounts?.clear?.();
  loopState.consecutiveTimeouts = 0;
  loopState.madeProgressThisTurn = false;
}

/**
 * 从工具输入中提取所有可能涉及写盘的目标文件路径（兼容 path、multi_edit.files、ast_rename.expectedHashes、checkpoint_undo.paths）。
 */
export function extractMutationTargetPaths(toolName, input) {
  if (!input || typeof input !== "object") return [];
  const targets = [];
  const push = (val) => {
    if (typeof val === "string" && val.trim()) targets.push(val.trim());
  };
  push(input.path ?? input.file_path ?? input.filePath);
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) push(p);
  }
  if (Array.isArray(input.files)) {
    for (const entry of input.files) {
      if (typeof entry === "string") push(entry);
      else push(entry?.path ?? entry?.file_path ?? entry?.filePath);
    }
  }
  if (Array.isArray(input.edits)) {
    for (const entry of input.edits) {
      if (entry && typeof entry === "object") push(entry.path ?? entry.file_path ?? entry.filePath);
    }
  }
  if (toolName === "ast_rename" && input.expectedHashes && typeof input.expectedHashes === "object") {
    for (const p of Object.keys(input.expectedHashes)) push(p);
  }
  return [...new Set(targets)];
}

/**
 * 在 read / write / edit / multi_edit / apply_patch / ast_rename / checkpoint_undo 成功后统一刷新共享 StaleEditGuard 快照，
 * 根治同一文件连续二次编辑误报 STALE_EDIT 的自锁问题。
 */
export function syncStaleEditAfterToolResult(loopState, event, cwd, allowedRoots = []) {
  if (!loopState?.staleEdit || !event || event.isError) return 0;
  const toolName = String(event.toolName ?? "");
  if (!WRITE_SYNC_TOOLS.has(toolName)) return 0;
  const input = event.input;
  const detailPaths = Array.isArray(event.details?.files)
    ? event.details.files.map((f) => (typeof f === "string" ? f : f?.path)).filter(Boolean)
    : [];
  const targets = [...new Set([...extractMutationTargetPaths(toolName, input), ...detailPaths])];
  let synced = 0;
  for (const target of targets) {
    if (recordFileRead(loopState, target, cwd, { allowedRoots })) {
      synced += 1;
    }
  }
  return synced;
}

function canonicalizeForSignature(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeForSignature(item, seen));
    }
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const next = value[key];
      if (next === undefined) continue;
      sorted[key] = canonicalizeForSignature(next, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

export function computeCallSignature(toolName, input) {
  const canonical = JSON.stringify(canonicalizeForSignature(input ?? {}));
  return `${toolName}:${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}

function normalizeRepairTargetPath(targetPath, cwd) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return "";
  const resolved = path.resolve(cwd ?? process.cwd(), targetPath.trim()).replaceAll("\\", "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveValidationTargetPath(validation, input, fallbackPaths = []) {
  const field = typeof validation?.field === "string" ? validation.field : "";
  const indexed = /^(files|edits)\[(\d+)\]\.(?:path|file_path|filePath)$/.exec(field);
  if (indexed && input && Array.isArray(input[indexed[1]])) {
    const entry = input[indexed[1]][Number(indexed[2])];
    const p = typeof entry === "string" ? entry : (entry?.path ?? entry?.file_path ?? entry?.filePath);
    if (typeof p === "string" && p.trim()) return p.trim();
  }
  if (typeof input?.path === "string" && input.path.trim()) return input.path.trim();
  if (typeof input?.file_path === "string" && input.file_path.trim()) return input.file_path.trim();
  if (typeof input?.filePath === "string" && input.filePath.trim()) return input.filePath.trim();
  return fallbackPaths[0] ?? "";
}

function trackRepairValidation(loopState, toolName, validation, maxRepairAttemptsPerError, targetPath = "", cwd) {
  const normPath = normalizeRepairTargetPath(targetPath, cwd);
  const keyValidation = normPath
    ? { ...validation, field: `${validation.field ?? "_"}:${normPath}` }
    : validation;
  const repair = registerRepairAttempt(
    loopState.repairAttempts,
    toolName,
    keyValidation,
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
  const resolvedCwd = cwd ?? process.cwd();
  const validation =
    validateToolInput(toolName, input) ??
    (!skipStaleGuard
      ? loopState?.staleEdit?.validateBeforeEdit(toolName, input, {
          cwd: resolvedCwd,
          allowedRoots
        })
      : null) ??
    null;
  if (!validation) return { ok: true };
  const targetPath = resolveValidationTargetPath(validation, input, extractMutationTargetPaths(toolName, input));
  return trackRepairValidation(loopState, toolName, validation, maxRepairAttemptsPerError, targetPath, resolvedCwd);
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
  if (desktopMode === "zen") return [...cfgRoots, path.dirname(path.resolve(cwd, targetPath))];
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
  if (desktopMode === "zen") return { ok: true };
  if (classification?.risk === RISK.BLOCKED) return { ok: true };
  const targetPaths = extractMutationTargetPaths(toolName, input);
  if (targetPaths.length === 0) return { ok: true };
  const resolvedCwd = cwd ?? process.cwd();
  const allowedRootsSet = new Set();
  for (const rawTargetPath of targetPaths) {
    for (const root of resolveExternalAllowedRoots({
      targetPath: rawTargetPath,
      cwd: resolvedCwd,
      config,
      classification,
      desktopMode
    })) {
      allowedRootsSet.add(root);
    }
  }
  // 合并所有目标的受控允许根并单次调用 validateBeforeEdit，避免 multi_edit 的 O(N^2) 重复校验与跨根误拒
  const validation =
    loopState?.staleEdit?.validateBeforeEdit(toolName, input, {
      cwd: resolvedCwd,
      allowedRoots: [...allowedRootsSet]
    }) ?? null;
  if (validation) {
    const failedPath = resolveValidationTargetPath(validation, input, targetPaths);
    return trackRepairValidation(loopState, toolName, validation, maxRepairAttemptsPerError, failedPath, resolvedCwd);
  }
  return { ok: true };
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
  const baseLimit = Number(maxRepeatedCalls ?? 3);
  const lowerTool = String(toolName ?? "").trim().toLowerCase();
  const limit = baseLimit > 0 && POLLING_LOOP_TOOLS.has(lowerTool) ? Math.max(baseLimit * 5, 15) : baseLimit;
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
 * 轮次级别无进展检测（连续多轮仅失败且无净进展时给出停止信号）。
 */
export function updateTurnProgress(loopState, { failedCallsThisTurn, hadProgress = false, maxConsecutiveFailedTurns = 0 }) {
  if (hadProgress) {
    loopState.consecutiveFailedTurns = 0;
  } else if (failedCallsThisTurn > 0) {
    loopState.consecutiveFailedTurns += 1;
  } else {
    loopState.consecutiveFailedTurns = 0;
  }
  loopState.madeProgressThisTurn = false;
  const limit = Number(maxConsecutiveFailedTurns ?? 0);
  return {
    consecutiveFailedTurns: loopState.consecutiveFailedTurns,
    noProgress: limit > 0 && loopState.consecutiveFailedTurns >= limit
  };
}

function extractResultText(event) {
  if (!Array.isArray(event?.content)) return "";
  return event.content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

export function normalizeErrorSignature(toolName, text) {
  const firstMeaningful =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /(?:error|fail|exception|panic|not found|multiple matches|stale_edit|timed out|enoent|eperm)/i.test(line)) ??
    text.trim().split(/\r?\n/)[0] ??
    "error";
  const redacted = redactSecretText(firstMeaningful, { mode: "full" });
  const normalized = redacted
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/:\d+:\d+\b/g, ":<line>:<col>")
    .replace(/\bline \d+\b/gi, "line <n>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<dur>")
    .slice(0, 140);
  return `${toolName}:${normalized}`;
}

/**
 * 纯函数提取工具失败事件的短脱敏错误签名（Metadata-Only，长度有界），供遥测与跨会话摩擦聚类使用。
 */
export function extractToolErrorSignature(event) {
  if (!event || !event.isError) return null;
  const toolName = String(event.toolName ?? "unknown").trim() || "unknown";
  const text = extractResultText(event);
  return normalizeErrorSignature(toolName, text);
}

/**
 * 观测单次工具执行结果，执行四维防死循环检测并返回结构化干预详情与纠偏尾注。
 * @param {any} loopState
 * @param {{ event?: any; execDurationMs?: number | null; aborted?: boolean }} [options]
 * @returns {{ guidance: string | null; interventions: Array<{ kind: string; detail: string; signature?: string }>; errorSignature: string | null }}
 */
export function observeToolResultForLoopGuardDetailed(loopState, { event, execDurationMs = 0, aborted = false } = {}) {
  if (!loopState || !event || aborted) {
    return { guidance: null, interventions: [], errorSignature: null };
  }
  const toolName = String(event.toolName ?? "");
  const isError = Boolean(event.isError);
  const text = extractResultText(event);
  const isMutation =
    toolName === "write" ||
    toolName === "edit" ||
    toolName === "multi_edit" ||
    toolName === "apply_patch" ||
    toolName === "ast_rename" ||
    toolName === "checkpoint_undo";
  const guidance = [];
  const interventions = [];

  if (!isError) {
    loopState.consecutiveTimeouts = 0;
    if (isMutation) {
      loopState.madeProgressThisTurn = true;
      loopState.readOnlyStreak = 0;
      loopState.readTargetHits?.clear?.();
      for (const p of extractMutationTargetPaths(toolName, event.input)) {
        loopState.editFailCounts?.delete?.(p);
      }
    } else if (READ_ONLY_LOOP_TOOLS.has(toolName)) {
      loopState.readOnlyStreak = (loopState.readOnlyStreak ?? 0) + 1;
      const targetKey = `${toolName}:${String(event.input?.path ?? event.input?.pattern ?? event.input?.glob ?? "").trim()}`;
      const hits = (loopState.readTargetHits?.get?.(targetKey) ?? 0) + 1;
      loopState.readTargetHits?.set?.(targetKey, hits);
      if (hits === 3) {
        guidance.push(
          `[equaxis:loop-guard] Repeated read-only query (${targetKey}, ${hits}x). Reuse prior observations or switch to code_graph_query / ast_inspect / concrete implementation.`
        );
        interventions.push({ kind: "repeated_read_query", detail: targetKey.slice(0, 120) });
      } else if (loopState.readOnlyStreak === 10 || loopState.readOnlyStreak === 16) {
        guidance.push(
          `[equaxis:loop-guard] ${loopState.readOnlyStreak} consecutive read-only calls without edits or verification. Synthesize findings, update tasks, or apply a minimal scoped change.`
        );
        interventions.push({ kind: "read_only_streak", detail: `${loopState.readOnlyStreak} consecutive read-only calls` });
      }
    } else if (toolName === "bash" || toolName === "powershell") {
      loopState.madeProgressThisTurn = true;
      loopState.readOnlyStreak = 0;
    }
    return {
      guidance: guidance.length > 0 ? guidance.join("\n") : null,
      interventions,
      errorSignature: null
    };
  }

  // 1) 超时连环检测
  const timedOut =
    Boolean(event.details?.timedOut) ||
    Boolean(event.details?.equaxisExecution?.timedOut) ||
    /\b(?:timed?\s*out|ETIMEDOUT|timeout:\d+)\b/i.test(text);
  if (timedOut) {
    loopState.consecutiveTimeouts = (loopState.consecutiveTimeouts ?? 0) + 1;
    if (loopState.consecutiveTimeouts >= 2) {
      guidance.push(
        `[equaxis:loop-guard] ${loopState.consecutiveTimeouts} consecutive command timeouts (${Math.round(execDurationMs / 1000)}s). Narrow test scope (single file/filter), disable watch/interactive mode, or inspect hanging child processes.`
      );
      interventions.push({ kind: "consecutive_timeouts", detail: `${loopState.consecutiveTimeouts}x timeout` });
    }
  } else {
    loopState.consecutiveTimeouts = 0;
  }

  // 2) edit / multi_edit 匹配失败专项自愈引导
  if (
    (toolName === "edit" || toolName === "multi_edit") &&
    /(?:oldText|not found|multiple matches|could not find|STALE_EDIT|ambiguous)/i.test(text)
  ) {
    const targetPath = extractMutationTargetPaths(toolName, event.input)[0] || toolName;
    const fails = (loopState.editFailCounts?.get?.(targetPath) ?? 0) + 1;
    loopState.editFailCounts?.set?.(targetPath, fails);
    if (fails === 1) {
      guidance.push(
        `[equaxis:loop-guard] Edit match failed on ${targetPath}. Read the exact surrounding line window with read(offset, limit) before retrying.`
      );
      interventions.push({ kind: "edit_match_drift", detail: String(targetPath).slice(0, 120) });
    } else if (fails >= 2) {
      guidance.push(
        `[equaxis:loop-guard] ${fails} consecutive edit match failures on ${targetPath}. Re-read the target region and include larger unique anchor context or switch to multi_edit / ast_rename.`
      );
      interventions.push({ kind: "edit_match_drift_repeated", detail: `${fails}x @ ${String(targetPath).slice(0, 100)}` });
    }
  }

  // 3) 错误签名滑动窗口与 A-B-A-B 震荡检测
  const sig = normalizeErrorSignature(toolName, text);
  const win = Array.isArray(loopState.errorSignatureWindow) ? loopState.errorSignatureWindow : [];
  win.push(sig);
  if (win.length > 12) win.shift();
  loopState.errorSignatureWindow = win;
  const occurrences = win.filter((entry) => entry === sig).length;
  const oscillating =
    win.length >= 4 &&
    win[win.length - 1] === win[win.length - 3] &&
    win[win.length - 2] === win[win.length - 4] &&
    win[win.length - 1] !== win[win.length - 2];
  if (oscillating || occurrences >= 3) {
    guidance.push(
      `[equaxis:loop-guard] ${oscillating ? "Error oscillation (A-B-A-B)" : `Persistent error loop (${occurrences}x)`} detected: "${sig}". Stop repeating this hypothesis—record it in ruledOut, isolate a minimal reproduction, or roll back via checkpoint_undo.`
    );
    interventions.push({
      kind: oscillating ? "error_oscillation" : "persistent_error_loop",
      detail: `${occurrences}x`,
      signature: sig
    });
  } else if (occurrences === 2) {
    guidance.push(
      `[equaxis:loop-guard] Same error signature repeated (2x): "${sig}". Re-evaluate root cause before retrying the same approach.`
    );
    interventions.push({
      kind: "repeated_error_signature",
      detail: "2x",
      signature: sig
    });
  }

  return {
    guidance: guidance.length > 0 ? guidance.join("\n") : null,
    interventions,
    errorSignature: sig
  };
}

/**
 * 观测单次工具执行结果，执行四维防死循环检测（错误签名震荡、只读空转、edit 漂移失败、连环超时），
 * 返回建设性纠偏尾注供模型主动跳出僵局（绝不污染静态 systemPrompt）。
 * @param {any} loopState
 * @param {{ event?: any; execDurationMs?: number | null; aborted?: boolean }} [options]
 * @returns {string | null}
 */
export function observeToolResultForLoopGuard(loopState, options = {}) {
  return observeToolResultForLoopGuardDetailed(loopState, options).guidance;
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
 * 基于连接器策略映射评估工具调用策略（复用 src/policy.mjs 优先级：
 * 精确工具级规则 > Server 级规则 > Server 通配符规则 > 原有类别映射兜底）。
 *
 * @param {string} toolName
 * @param {string | undefined} [rawPoliciesJson]
 * @returns {{
 *   matched: boolean;
 *   connector?: string;
 *   policy?: "allow" | "ask" | "block";
 *   scope?: "tool" | "server" | "wildcard" | "category";
 *   matchedRule?: string;
 * }}
 */
export function evaluateConnectorPolicy(
  toolName,
  rawPoliciesJson = process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES
) {
  const policies = parseConnectorPolicies(rawPoliciesJson);
  const rawName = typeof toolName === "string" ? toolName.trim() : "";
  if (!rawName || policies.size === 0) return { matched: false };

  const resolved = resolveConnectorToolPolicy(rawName, policies);
  if (!resolved.matched || !resolved.connector || !resolved.policy) {
    return { matched: false };
  }

  /** @type {{ matched: boolean; connector?: string; policy?: "allow" | "ask" | "block"; scope?: "tool" | "server" | "wildcard" | "category"; matchedRule?: string }} */
  const result = {
    matched: true,
    connector: resolved.connector,
    policy: resolved.policy
  };
  // 以不可枚举属性附加 scope 与 matchedRule，兼顾既有 assert.deepEqual 契约与扩展调用方读取
  Object.defineProperties(result, {
    scope: { value: resolved.scope, enumerable: false, configurable: true },
    matchedRule: { value: resolved.matchedRule, enumerable: false, configurable: true }
  });
  return result;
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
      // catch-ok: ignore non-JSON text blocks starting with '{'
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
