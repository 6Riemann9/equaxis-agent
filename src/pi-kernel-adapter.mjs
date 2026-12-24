/**
 * 上游 Pi 内核防腐适配层（Anti-Corruption Layer）。
 *
 * 集中隔离 `@earendil-works/pi-coding-agent` 1.x 的 6 类高危未文档化行为与事件契约：
 * 1. `applySystemPromptOptionsPatch`：安全就地修改 `event.systemPromptOptions`，禁止回写 `forceSystemPrompt` 或返回旧版 `{ systemPrompt }` 击穿 KV Cache；
 * 2. `extractTurnEndAnchors`：安全归一化 `turn_end` 原生 `messageEntryId`、`toolResultEntryIds`、`stopReason`、`errorMessage` 与用量（杜绝 `getLeafId()` Off-by-One）；
 * 3. `extractAgentEndLifecycle`：安全解析 `agent_end` / `agent_settled` 的 `willRetry`、`aborted` 与尾消息状态；
 * 4. `normalizeCompactionFileOps`：统一提取 Pi `fileOps` 的 `read` / `written` / `edited` Set（兼容旧字段 `modified` / `readFiles` / `modifiedFiles`，永不漏 `edited`）；
 * 5. `createBoundedAbortSignal`：为 `agent_before_settle` 等 `ctx.signal` 恒为 `undefined` 的边界钩子提供有界超时信号与联动中止清理；
 * 6. `probePiKernelContract`：检查已安装的 `node_modules/@earendil-works/pi-coding-agent` 版本与关键导出/事件锚点契约。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  beforeAgentStartText,
  beforeAgentStartUserText,
  isBeforeAgentStartUserRun,
  stripEquaxisControlBlocks
} from "./pi-event-utils.mjs";

export {
  beforeAgentStartText,
  beforeAgentStartUserText,
  isBeforeAgentStartUserRun,
  stripEquaxisControlBlocks
};

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PI_CORE_PACKAGE = "@earendil-works/pi-coding-agent";
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
// 与上游 Pi `dist/core/system-prompt.js` 的 `SYSTEM_PROMPT_SECTION_NAME` 保持严格一致
const SYSTEM_PROMPT_SECTION_NAME_RE = /^[a-z][a-z0-9_-]*$/;
const DEFAULT_BOUNDED_ABORT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ERROR_CHARS = 1000;

const REQUIRED_PUBLIC_EXPORTS = Object.freeze([
  "AgentSession",
  "ExtensionRunner",
  "discoverAndLoadExtensions",
  "createAgentSession",
  "SessionManager"
]);

const REQUIRED_AGENT_SESSION_ANCHORS = Object.freeze([
  "messageEntryId",
  "toolResultEntryIds",
  "willRetry",
  "agent_before_settle",
  "agent_settled",
  "systemPromptOptions"
]);

const EXPECTED_EXTENSION_RUNNER_TOKENS = Object.freeze([
  "emitBeforeAgentStart",
  "systemPromptOptions",
  "forceSystemPrompt",
  "emitBoundary"
]);

const EXPECTED_COMPACTION_FILE_OPS_TOKENS = Object.freeze([
  "createFileOps",
  "read",
  "written",
  "edited",
  "computeFileLists"
]);

function isPlainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeNonEmptyString(value, maxChars = 0) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (maxChars > 0 && trimmed.length > maxChars) {
    return trimmed.slice(0, maxChars);
  }
  return trimmed;
}

function collectStringSet(source) {
  const out = new Set();
  if (!(source instanceof Set) && !Array.isArray(source)) {
    return out;
  }
  for (const item of source) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

/**
 * 1) 安全就地修改 `before_agent_start` 的 `event.systemPromptOptions`。
 *
 * 强制守卫：
 * - 永不返回旧版 `{ systemPrompt }`（避免触发 Pi 1.8.0 `forceSystemPrompt` 拍扁增量 `toolsAdded` 击穿 KV Cache）；
 * - 拦截并回滚 `mutateFn` 意外写入的 `forceSystemPrompt`；
 * - 剔除 `sections` 中会导致 Pi `buildSystemPromptSections` 抛错的非法 section 键名（如 `preamble` 或非 `[a-z][a-z0-9_-]*`）。
 *
 * @param {any} event
 * @param {(options: Record<string, any>, event: any) => any} mutateFn
 * @returns {{
 *   applied: boolean;
 *   reason: string | null;
 *   options: Record<string, any> | null;
 *   blockedForceSystemPrompt: boolean;
 *   ignoredLegacyReturn: boolean;
 *   droppedInvalidSections: string[];
 * }}
 */
export function applySystemPromptOptionsPatch(event, mutateFn) {
  if (!isPlainRecord(event)) {
    return {
      applied: false,
      reason: "invalid_event",
      options: null,
      blockedForceSystemPrompt: false,
      ignoredLegacyReturn: false,
      droppedInvalidSections: []
    };
  }

  const options = event.systemPromptOptions;
  if (!isPlainRecord(options)) {
    return {
      applied: false,
      reason: "missing_system_prompt_options",
      options: null,
      blockedForceSystemPrompt: false,
      ignoredLegacyReturn: false,
      droppedInvalidSections: []
    };
  }

  if (Object.isFrozen(options)) {
    return {
      applied: false,
      reason: "frozen_system_prompt_options",
      options,
      blockedForceSystemPrompt: false,
      ignoredLegacyReturn: false,
      droppedInvalidSections: []
    };
  }

  if (typeof mutateFn !== "function") {
    return {
      applied: false,
      reason: "invalid_mutator",
      options,
      blockedForceSystemPrompt: false,
      ignoredLegacyReturn: false,
      droppedInvalidSections: []
    };
  }

  const hadForceKey = Object.hasOwn(options, "forceSystemPrompt");
  const prevForceValue = options.forceSystemPrompt;
  let blockedForceSystemPrompt = false;
  let ignoredLegacyReturn = false;
  /** @type {string[]} */
  const droppedInvalidSections = [];
  let ret;

  try {
    ret = mutateFn(options, event);
  } finally {
    // 禁止通过原地改写 forceSystemPrompt 变相击穿 KV Cache
    const forceChanged =
      options.forceSystemPrompt !== prevForceValue ||
      (!hadForceKey && Object.hasOwn(options, "forceSystemPrompt"));
    if (forceChanged) {
      blockedForceSystemPrompt = true;
      if (hadForceKey) {
        options.forceSystemPrompt = prevForceValue;
      } else {
        delete options.forceSystemPrompt;
      }
    }

    // 守卫 Pi 1.8.0 buildSystemPromptSections 键名约束，避免扩展注入非法 section 名称导致整轮崩溃
    if (isPlainRecord(options.sections) && !Object.isFrozen(options.sections)) {
      for (const key of Object.keys(options.sections)) {
        if (key === "preamble" || !SYSTEM_PROMPT_SECTION_NAME_RE.test(key)) {
          delete options.sections[key];
          droppedInvalidSections.push(key);
        }
      }
    }
  }

  if (isPlainRecord(ret) && Object.hasOwn(ret, "systemPrompt") && ret.systemPrompt !== undefined) {
    ignoredLegacyReturn = true;
  }

  return {
    applied: true,
    reason: null,
    options,
    blockedForceSystemPrompt,
    ignoredLegacyReturn,
    droppedInvalidSections
  };
}

/**
 * 构造 `before_agent_start` 动态隐式消息返回值，确保绝不携带旧版 `systemPrompt` 覆盖字段。
 *
 * @param {string} customType
 * @param {string} content
 * @param {Record<string, unknown>} [details]
 */
export function buildBeforeAgentStartMessageResult(customType, content, details) {
  const normalizedType = normalizeNonEmptyString(customType);
  if (!normalizedType || typeof content !== "string" || !content) {
    return undefined;
  }
  return {
    message: {
      customType: normalizedType,
      content,
      display: false,
      ...(details !== undefined ? { details } : {})
    }
  };
}

/**
 * 统一解析 `before_agent_start` 的真实用户输入（过滤 `messageType === "custom"` 并剥离 `<equaxis_*>` 等控制块）。
 *
 * @param {any} event
 * @param {{ maxChars?: number }} [options]
 * @returns {{ isUserRun: boolean; text: string }}
 */
export function extractBeforeAgentStartUserPrompt(event, options = {}) {
  if (!isBeforeAgentStartUserRun(event)) {
    return { isUserRun: false, text: "" };
  }
  const clean = stripEquaxisControlBlocks(beforeAgentStartText(event));
  const maxChars = Number(options?.maxChars);
  const text = Number.isInteger(maxChars) && maxChars > 0 ? clean.slice(0, maxChars) : clean;
  return { isUserRun: true, text };
}

/**
 * 为 `context` 临时投影钩子按需尾部补注去重后的隐藏 custom 消息，不修改原始消息数组。
 *
 * @param {any} messages
 * @param {string} customType
 * @param {string} content
 * @returns {any[] | null}
 */
export function appendProjectedCustomMessage(messages, customType, content) {
  const normalizedType = normalizeNonEmptyString(customType);
  if (!normalizedType || typeof content !== "string" || !content) {
    return Array.isArray(messages) ? messages : null;
  }
  const list = Array.isArray(messages) ? messages : [];
  if (list.some((m) => isPlainRecord(m) && m.role === "custom" && m.customType === normalizedType)) {
    return list;
  }
  return [
    ...list,
    {
      role: "custom",
      customType: normalizedType,
      display: false,
      timestamp: Date.now(),
      content
    }
  ];
}

/**
 * 在会话当前分支上逆序查找最新一条指定 `customType` 的自定义条目，避免原地 `.reverse()` 污染调用方数组。
 *
 * @template T
 * @param {any} ctx
 * @param {string} customType
 * @returns {{ type: "custom"; customType: string; data?: T } | undefined}
 */
export function findLatestBranchCustomEntry(ctx, customType) {
  const normalizedType = normalizeNonEmptyString(customType);
  if (!normalizedType) return undefined;
  const branch = ctx?.sessionManager?.getBranch?.();
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (isPlainRecord(entry) && entry.type === "custom" && entry.customType === normalizedType) {
      return /** @type {{ type: "custom"; customType: string; data?: T }} */ (entry);
    }
  }
  return undefined;
}

/**
 * 2) 安全归一化 Pi `turn_end` 原生事件锚点与用量。
 *
 * 严格仅读取 `event.messageEntryId` 与 `event.toolResultEntryIds`，绝不回退读取
 * `sessionManager.getLeafId()`（Pi `message_end` 派发早于落盘，存在 Off-by-One 错位）。
 *
 * @param {any} event
 * @param {{ maxErrorChars?: number }} [options]
 * @returns {{
 *   turnIndex: number | null;
 *   messageEntryId: string | null;
 *   toolResultEntryIds: string[];
 *   stopReason: string | null;
 *   errorMessage: string | null;
 *   outcome: "completed" | "aborted" | "error" | null;
 *   toolResultsCount: number;
 *   hasToolResults: boolean;
 *   hasAnchors: boolean;
 *   usage: {
 *     input: number;
 *     output: number;
 *     totalTokens: number | null;
 *     turnTokens: number;
 *   };
 * }}
 */
export function extractTurnEndAnchors(event, options = {}) {
  const maxErrorChars =
    Number.isInteger(options?.maxErrorChars) && options.maxErrorChars > 0
      ? options.maxErrorChars
      : DEFAULT_MAX_ERROR_CHARS;

  if (!isPlainRecord(event)) {
    return {
      turnIndex: null,
      messageEntryId: null,
      toolResultEntryIds: [],
      stopReason: null,
      errorMessage: null,
      outcome: null,
      toolResultsCount: 0,
      hasToolResults: false,
      hasAnchors: false,
      usage: { input: 0, output: 0, totalTokens: null, turnTokens: 0 }
    };
  }

  const turnIndex =
    typeof event.turnIndex === "number" && Number.isInteger(event.turnIndex) && event.turnIndex >= 0
      ? event.turnIndex
      : null;

  const messageEntryId = normalizeNonEmptyString(event.messageEntryId);

  const seenToolIds = new Set();
  /** @type {string[]} */
  const toolResultEntryIds = [];
  if (Array.isArray(event.toolResultEntryIds)) {
    for (const rawId of event.toolResultEntryIds) {
      const cleanId = normalizeNonEmptyString(rawId);
      if (cleanId && !seenToolIds.has(cleanId)) {
        seenToolIds.add(cleanId);
        toolResultEntryIds.push(cleanId);
      }
    }
  }

  const message = isPlainRecord(event.message) ? event.message : null;
  const stopReason = normalizeNonEmptyString(message?.stopReason);
  const errorMessage =
    normalizeNonEmptyString(message?.errorMessage, maxErrorChars) ??
    normalizeNonEmptyString(event.errorMessage, maxErrorChars);

  const rawOutcome = normalizeNonEmptyString(event.outcome);
  /** @type {"completed" | "aborted" | "error" | null} */
  let outcome = null;
  if (rawOutcome === "completed" || rawOutcome === "aborted" || rawOutcome === "error") {
    outcome = rawOutcome;
  } else if (stopReason === "aborted") {
    outcome = "aborted";
  } else if (stopReason === "error") {
    outcome = "error";
  } else if (stopReason) {
    outcome = "completed";
  }

  const toolResultsCount = Array.isArray(event.toolResults)
    ? event.toolResults.length
    : toolResultEntryIds.length;

  const rawUsage = isPlainRecord(message?.usage) ? message.usage : null;
  const rawInput = rawUsage?.input !== undefined && rawUsage?.input !== null ? Number(rawUsage.input) : NaN;
  const rawOutput = rawUsage?.output !== undefined && rawUsage?.output !== null ? Number(rawUsage.output) : NaN;
  const rawTotal =
    rawUsage?.totalTokens !== undefined && rawUsage?.totalTokens !== null ? Number(rawUsage.totalTokens) : NaN;
  const input = Number.isFinite(rawInput) && rawInput > 0 ? rawInput : 0;
  const output = Number.isFinite(rawOutput) && rawOutput > 0 ? rawOutput : 0;
  const totalTokens = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : null;
  const computedTurnTokens = totalTokens !== null ? totalTokens : input + output;
  const turnTokens =
    Number.isFinite(computedTurnTokens) && computedTurnTokens > 0 ? Math.round(computedTurnTokens) : 0;

  return {
    turnIndex,
    messageEntryId,
    toolResultEntryIds,
    stopReason,
    errorMessage,
    outcome,
    toolResultsCount,
    hasToolResults: toolResultsCount > 0,
    hasAnchors: Boolean(messageEntryId || toolResultEntryIds.length > 0),
    usage: {
      input,
      output,
      totalTokens,
      turnTokens
    }
  };
}

/**
 * 3) 安全解析 `agent_end` 与 `agent_settled` 的重试、中止及尾消息终态。
 *
 * 严格遵循红线：`willRetry === true` 时 `isTerminal` 恒为 `false`，调用方严禁将运行态判为空闲或出队下条消息。
 *
 * @param {any} event
 * @param {{ maxErrorChars?: number }} [options]
 * @returns {{
 *   willRetry: boolean;
 *   aborted: boolean;
 *   isError: boolean;
 *   isTerminal: boolean;
 *   outcome: "retrying" | "aborted" | "error" | "completed" | "unknown";
 *   stopReason: string | null;
 *   errorMessage: string | null;
 *   messageCount: number;
 *   tailMessage: {
 *     role: string | null;
 *     stopReason: string | null;
 *     errorMessage: string | null;
 *   } | null;
 * }}
 */
export function extractAgentEndLifecycle(event, options = {}) {
  const maxErrorChars =
    Number.isInteger(options?.maxErrorChars) && options.maxErrorChars > 0
      ? options.maxErrorChars
      : DEFAULT_MAX_ERROR_CHARS;

  if (!isPlainRecord(event)) {
    return {
      willRetry: false,
      aborted: false,
      isError: false,
      isTerminal: true,
      outcome: "unknown",
      stopReason: null,
      errorMessage: null,
      messageCount: 0,
      tailMessage: null
    };
  }

  const willRetry = event.willRetry === true;
  const messages = Array.isArray(event.messages) ? event.messages : [];

  let lastMessage = null;
  let lastAssistantMessage = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (!isPlainRecord(item)) continue;
    if (!lastMessage) lastMessage = item;
    if (item.role === "assistant") {
      lastAssistantMessage = item;
      break;
    }
    // 越过最新一轮用户消息之前不再向前追溯旧轮次的 assistant 终态，避免跨轮错判
    if (item.role === "user") {
      break;
    }
  }

  const lastRole = normalizeNonEmptyString(lastMessage?.role);
  const lastStopReason = normalizeNonEmptyString(lastMessage?.stopReason);
  const lastErrorMessage = normalizeNonEmptyString(lastMessage?.errorMessage, maxErrorChars);
  const lastAssistantStopReason = normalizeNonEmptyString(lastAssistantMessage?.stopReason);
  const lastAssistantErrorMessage = normalizeNonEmptyString(lastAssistantMessage?.errorMessage, maxErrorChars);

  const stopReason = lastStopReason ?? lastAssistantStopReason ?? null;
  const errorMessage =
    lastErrorMessage ??
    lastAssistantErrorMessage ??
    normalizeNonEmptyString(event.errorMessage, maxErrorChars);

  const rawOutcome = normalizeNonEmptyString(event.outcome);
  const aborted =
    event.aborted === true ||
    rawOutcome === "aborted" ||
    lastStopReason === "aborted" ||
    lastAssistantStopReason === "aborted";

  const isError = !aborted && (stopReason === "error" || rawOutcome === "error");

  /** @type {"retrying" | "aborted" | "error" | "completed" | "unknown"} */
  let outcome = "completed";
  if (willRetry) {
    outcome = "retrying";
  } else if (aborted) {
    outcome = "aborted";
  } else if (isError) {
    outcome = "error";
  }

  const tailMessage = lastMessage
    ? {
        role: lastRole,
        stopReason: lastStopReason,
        errorMessage: lastErrorMessage
      }
    : null;

  return {
    willRetry,
    aborted,
    isError,
    isTerminal: !willRetry,
    outcome,
    stopReason,
    errorMessage,
    messageCount: messages.length,
    tailMessage
  };
}

/**
 * 4) 统一提取上游 Pi 压缩准备对象的 `fileOps`（`{ read, written, edited }` Set）。
 *
 * 兼容旧版或测试桩字段（`modified`、`readFiles`、`modifiedFiles` 及数组形态），
 * 始终返回全新 `Set<string>` 实例，保证 `edited` 永不遗漏且与 Pi `computeFileLists` 语义对齐。
 *
 * @param {any} fileOps
 * @returns {{
 *   read: Set<string>;
 *   written: Set<string>;
 *   edited: Set<string>;
 *   modified: Set<string>;
 *   readOnly: Set<string>;
 * }}
 */
export function normalizeCompactionFileOps(fileOps) {
  if (!isPlainRecord(fileOps)) {
    return {
      read: new Set(),
      written: new Set(),
      edited: new Set(),
      modified: new Set(),
      readOnly: new Set()
    };
  }

  const read = collectStringSet(fileOps.read);
  for (const legacyRead of collectStringSet(fileOps.readFiles)) {
    read.add(legacyRead);
  }

  const written = collectStringSet(fileOps.written);
  const edited = collectStringSet(fileOps.edited);

  // 兼容旧字段 modified / modifiedFiles：除已单独归类于 written 的新写文件外，一律收编进 edited，确保永不漏记
  for (const legacyMod of collectStringSet(fileOps.modified)) {
    if (!written.has(legacyMod)) {
      edited.add(legacyMod);
    }
  }
  for (const legacyMod of collectStringSet(fileOps.modifiedFiles)) {
    if (!written.has(legacyMod)) {
      edited.add(legacyMod);
    }
  }

  // 与上游 Pi compaction/utils.js computeFileLists 保持一致：modified = edited ∪ written，readOnly = read \ modified
  const modified = new Set([...edited, ...written]);
  const readOnly = new Set([...read].filter((filePath) => !modified.has(filePath)));

  return {
    read,
    written,
    edited,
    modified,
    readOnly
  };
}

/**
 * 5) 为 `agent_before_settle` 等 `ctx.signal` 恒为 `undefined` 的边界钩子构造有界超时 AbortSignal。
 *
 * 特性：
 * - 同时联动上游 `ctxSignal`（若已中止则立即同步中止，不创建悬空定时器与监听器）；
 * - 强制保证有限正超时上限（非法/非正数超时回退默认有界时长），防止后台异步 LLM/IO 永挂；
 * - 提供幂等 `cleanup()` 释放定时器与监听器，以及 `abort(reason)` 供外部事件（如 `input` / `agent_settled`）立即打断；
 * - `isTimedOut()` 为函数形态，支持解构后动态读取超时状态。
 *
 * @param {AbortSignal | null | undefined} ctxSignal
 * @param {number} [timeoutMs]
 * @returns {{
 *   signal: AbortSignal;
 *   cleanup: () => void;
 *   isTimedOut: () => boolean;
 *   abort: (reason?: unknown) => void;
 *   timeoutMs: number;
 * }}
 */
export function createBoundedAbortSignal(ctxSignal, timeoutMs = DEFAULT_BOUNDED_ABORT_TIMEOUT_MS) {
  const numericTimeout = Number(timeoutMs);
  const effectiveTimeoutMs =
    Number.isFinite(numericTimeout) && numericTimeout > 0
      ? Math.max(1, Math.floor(numericTimeout))
      : DEFAULT_BOUNDED_ABORT_TIMEOUT_MS;

  const controller = new AbortController();
  const hasValidCtxSignal =
    Boolean(ctxSignal) &&
    typeof ctxSignal === "object" &&
    typeof ctxSignal.aborted === "boolean" &&
    typeof ctxSignal.addEventListener === "function";

  let timedOut = false;
  let cleaned = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  const detachTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const onParentAbort = () => {
    if (cleaned) return;
    detachTimer();
    if (!controller.signal.aborted) {
      controller.abort(ctxSignal?.reason);
    }
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    detachTimer();
    if (hasValidCtxSignal && typeof ctxSignal.removeEventListener === "function") {
      try {
        ctxSignal.removeEventListener("abort", onParentAbort);
      } catch {
        // catch-ok: 自定义 AbortSignal 桩对象若移除监听器异常不应影响收尾清理
      }
    }
  };

  const abort = (reason) => {
    cleanup();
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  };

  if (hasValidCtxSignal && ctxSignal.aborted) {
    cleaned = true;
    controller.abort(ctxSignal.reason);
  } else {
    if (hasValidCtxSignal) {
      ctxSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (cleaned || controller.signal.aborted) return;
      timedOut = true;
      controller.abort(new Error(`Pi lifecycle hook timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup,
    isTimedOut: () => timedOut,
    abort,
    timeoutMs: effectiveTimeoutMs
  };
}

function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    // catch-ok: 探针文件缺失或 JSON 损坏时返回 null，由契约检查项显式报告 fail
    return null;
  }
}

function readTextFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    // catch-ok: 目标产物文件不可读时返回 null，由契约检查项显式标记缺失
    return null;
  }
}

function findMissingIdentifierTokens(content, tokens) {
  /** @type {string[]} */
  const missing = [];
  for (const token of tokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`);
    if (!re.test(content)) {
      missing.push(token);
    }
  }
  return missing;
}

function readDeclaredExpectedPiVersion(repoRoot) {
  const pkg = readJsonFileSafe(path.join(repoRoot, "package.json"));
  if (!isPlainRecord(pkg)) return null;
  const spec =
    pkg.dependencies?.[PI_CORE_PACKAGE] ??
    pkg.devDependencies?.[PI_CORE_PACKAGE] ??
    pkg.peerDependencies?.[PI_CORE_PACKAGE] ??
    null;
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  return SEMVER_RE.test(trimmed) ? trimmed : null;
}

/**
 * 6) 探测已安装的 `node_modules/@earendil-works/pi-coding-agent` 版本与关键导出/事件锚点契约。
 *
 * 检查项覆盖：
 * - `package-json`：包名、合法语义版本及与宿主 `package.json` 期望版本的一致性；
 * - `public-exports`：`dist/index.js` 核心公开导出符号存在性；
 * - `agent-session-anchors`：`dist/core/agent-session.js` 关键事件与锚点字段存在性；
 * - `extension-runner-contract`：`dist/core/extensions/runner.js` 生命周期分发契约；
 * - `compaction-file-ops`：`dist/core/compaction/utils.js` 的 `read/written/edited` 契约。
 *
 * @param {{ repoRoot?: string; packageDir?: string; expectedVersion?: string }} [options]
 * @returns {{
 *   ok: boolean;
 *   status: "pass" | "warn" | "fail";
 *   version: string | null;
 *   expectedVersion: string | null;
 *   packageDir: string;
 *   checks: Array<{
 *     id: string;
 *     ok: boolean;
 *     status: "pass" | "warn" | "fail";
 *     detail: string;
 *     missing?: string[];
 *   }>;
 *   summary: string;
 * }}
 */
export function probePiKernelContract(options = {}) {
  const resolvedRepoRoot =
    typeof options?.repoRoot === "string" && options.repoRoot.trim()
      ? path.resolve(options.repoRoot.trim())
      : DEFAULT_REPO_ROOT;
  const resolvedPackageDir =
    typeof options?.packageDir === "string" && options.packageDir.trim()
      ? path.resolve(options.packageDir.trim())
      : path.join(resolvedRepoRoot, "node_modules", "@earendil-works", "pi-coding-agent");

  const expectedVersion =
    typeof options?.expectedVersion === "string" && SEMVER_RE.test(options.expectedVersion.trim())
      ? options.expectedVersion.trim()
      : readDeclaredExpectedPiVersion(resolvedRepoRoot);

  /** @type {Array<{ id: string; ok: boolean; status: "pass" | "warn" | "fail"; detail: string; missing?: string[] }>} */
  const checks = [];

  // 1) package.json 基础元数据与版本核对
  const pkgJsonPath = path.join(resolvedPackageDir, "package.json");
  const pkgJson = readJsonFileSafe(pkgJsonPath);
  if (!isPlainRecord(pkgJson)) {
    checks.push({
      id: "package-json",
      ok: false,
      status: "fail",
      detail: `missing or unreadable ${PI_CORE_PACKAGE}/package.json`,
      missing: ["package.json"]
    });
    return {
      ok: false,
      status: "fail",
      version: null,
      expectedVersion,
      packageDir: resolvedPackageDir,
      checks,
      summary: `${PI_CORE_PACKAGE} missing or unreadable (package.json not found)`
    };
  }

  const installedName = normalizeNonEmptyString(pkgJson.name);
  const installedVersion = normalizeNonEmptyString(pkgJson.version);
  if (installedName && installedName !== PI_CORE_PACKAGE) {
    checks.push({
      id: "package-json",
      ok: false,
      status: "fail",
      detail: `unexpected package name "${installedName}" (expected "${PI_CORE_PACKAGE}")`
    });
    return {
      ok: false,
      status: "fail",
      version: installedVersion,
      expectedVersion,
      packageDir: resolvedPackageDir,
      checks,
      summary: `unexpected Pi kernel package "${installedName}"`
    };
  }

  if (!installedVersion || !SEMVER_RE.test(installedVersion)) {
    checks.push({
      id: "package-json",
      ok: false,
      status: "fail",
      detail: `invalid ${PI_CORE_PACKAGE} version: ${String(pkgJson.version ?? "missing")}`
    });
  } else if (expectedVersion && installedVersion !== expectedVersion) {
    checks.push({
      id: "package-json",
      ok: true,
      status: "warn",
      detail: `version drift: installed ${installedVersion}, expected ${expectedVersion}`
    });
  } else {
    checks.push({
      id: "package-json",
      ok: true,
      status: "pass",
      detail: `${PI_CORE_PACKAGE}@${installedVersion}`
    });
  }

  // 2) dist/index.js 公共导出契约
  const indexRel = path.join("dist", "index.js");
  const indexContent = readTextFileSafe(path.join(resolvedPackageDir, indexRel));
  if (indexContent === null) {
    checks.push({
      id: "public-exports",
      ok: false,
      status: "fail",
      detail: `missing ${indexRel.replace(/\\/g, "/")}`,
      missing: [indexRel.replace(/\\/g, "/")]
    });
  } else {
    const missingExports = findMissingIdentifierTokens(indexContent, REQUIRED_PUBLIC_EXPORTS);
    checks.push(
      missingExports.length === 0
        ? {
            id: "public-exports",
            ok: true,
            status: "pass",
            detail: `verified ${REQUIRED_PUBLIC_EXPORTS.length} public exports in dist/index.js`
          }
        : {
            id: "public-exports",
            ok: false,
            status: "fail",
            detail: `missing public exports in dist/index.js: ${missingExports.join(", ")}`,
            missing: missingExports
          }
    );
  }

  // 3) dist/core/agent-session.js 关键事件与锚点字段存在性
  const agentSessionRel = path.join("dist", "core", "agent-session.js");
  const agentSessionContent = readTextFileSafe(path.join(resolvedPackageDir, agentSessionRel));
  if (agentSessionContent === null) {
    checks.push({
      id: "agent-session-anchors",
      ok: false,
      status: "fail",
      detail: `missing ${agentSessionRel.replace(/\\/g, "/")}`,
      missing: [agentSessionRel.replace(/\\/g, "/")]
    });
  } else {
    const missingAnchors = findMissingIdentifierTokens(agentSessionContent, REQUIRED_AGENT_SESSION_ANCHORS);
    checks.push(
      missingAnchors.length === 0
        ? {
            id: "agent-session-anchors",
            ok: true,
            status: "pass",
            detail: `verified ${REQUIRED_AGENT_SESSION_ANCHORS.length} agent-session event anchors`
          }
        : {
            id: "agent-session-anchors",
            ok: false,
            status: "fail",
            detail: `missing agent-session anchors: ${missingAnchors.join(", ")}`,
            missing: missingAnchors
          }
    );
  }

  // 4) dist/core/extensions/runner.js 钩子分发契约（内部布局漂移时发 warn）
  const runnerRel = path.join("dist", "core", "extensions", "runner.js");
  const runnerContent = readTextFileSafe(path.join(resolvedPackageDir, runnerRel));
  if (runnerContent === null) {
    checks.push({
      id: "extension-runner-contract",
      ok: true,
      status: "warn",
      detail: `internal runner file drifted or absent: ${runnerRel.replace(/\\/g, "/")}`,
      missing: [runnerRel.replace(/\\/g, "/")]
    });
  } else {
    const missingRunner = findMissingIdentifierTokens(runnerContent, EXPECTED_EXTENSION_RUNNER_TOKENS);
    checks.push(
      missingRunner.length === 0
        ? {
            id: "extension-runner-contract",
            ok: true,
            status: "pass",
            detail: `verified ${EXPECTED_EXTENSION_RUNNER_TOKENS.length} extension-runner contracts`
          }
        : {
            id: "extension-runner-contract",
            ok: true,
            status: "warn",
            detail: `extension-runner drift, missing: ${missingRunner.join(", ")}`,
            missing: missingRunner
          }
    );
  }

  // 5) dist/core/compaction/utils.js fileOps 契约（read / written / edited）
  const compactionRel = path.join("dist", "core", "compaction", "utils.js");
  const compactionContent = readTextFileSafe(path.join(resolvedPackageDir, compactionRel));
  if (compactionContent === null) {
    checks.push({
      id: "compaction-file-ops",
      ok: true,
      status: "warn",
      detail: `compaction utils drifted or absent: ${compactionRel.replace(/\\/g, "/")}`,
      missing: [compactionRel.replace(/\\/g, "/")]
    });
  } else {
    const missingCompaction = findMissingIdentifierTokens(compactionContent, EXPECTED_COMPACTION_FILE_OPS_TOKENS);
    checks.push(
      missingCompaction.length === 0
        ? {
            id: "compaction-file-ops",
            ok: true,
            status: "pass",
            detail: "verified compaction fileOps (read/written/edited) contract"
          }
        : {
            id: "compaction-file-ops",
            ok: true,
            status: "warn",
            detail: `compaction fileOps drift, missing: ${missingCompaction.join(", ")}`,
            missing: missingCompaction
          }
    );
  }

  const failedChecks = checks.filter((c) => c.status === "fail");
  const warnedChecks = checks.filter((c) => c.status === "warn");
  const versionTag = installedVersion ? `pi@${installedVersion}` : PI_CORE_PACKAGE;

  /** @type {"pass" | "warn" | "fail"} */
  let status = "pass";
  let ok = true;
  let summary = `${versionTag} contract verified (${checks.length}/${checks.length} checks passed)`;

  if (failedChecks.length > 0) {
    status = "fail";
    ok = false;
    summary = `${versionTag} contract mismatch (${failedChecks.map((c) => `${c.id}: ${c.detail}`).join("; ")})`;
  } else if (warnedChecks.length > 0) {
    status = "warn";
    ok = true;
    summary = `${versionTag} contract drift (${warnedChecks.map((c) => `${c.id}: ${c.detail}`).join("; ")})`;
  }

  return {
    ok,
    status,
    version: installedVersion,
    expectedVersion,
    packageDir: resolvedPackageDir,
    checks,
    summary
  };
}
