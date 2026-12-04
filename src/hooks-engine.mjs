import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSensitiveValue } from "#observability";
import { SENSITIVE_KEY_RE, containsSecretText, redactSecretText } from "#protocol/secrets";
import { buildSanitizedEnv } from "#sandbox/os-backends";
import { killProcessTree } from "#sandbox/process-tree";

/** Hooks 五大生命周期事件列表 */
export const HOOK_LIFECYCLE_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SessionShutdown"
]);

/** Hook 执行失败处理策略 */
export const HOOK_FAILURE_POLICIES = Object.freeze(["block", "warn", "ignore"]);

export const HOOKS_CONFIG_SCHEMA_VERSION = 1;
export const MIN_HOOK_TIMEOUT_MS = 500;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
export const DEFAULT_HOOK_MAX_LOG_ENTRIES = 200;
export const DEFAULT_HOOK_MAX_OUTPUT_BYTES = 16 * 1024;
export const DEFAULT_HOOKS_LOG_REL_PATH = path.join(".pi", "runtime", "hooks-log.jsonl");

const VALID_EVENTS = new Set(HOOK_LIFECYCLE_EVENTS);
const VALID_POLICIES = new Set(HOOK_FAILURE_POLICIES);
const VALID_SCOPES = new Set(["project", "global"]);
const ALLOWED_ROOT_KEYS = new Set(["version", "schemaVersion", "hooks"]);
const ALLOWED_RULE_KEYS = new Set([
  "id",
  "name",
  "event",
  "enabled",
  "matcher",
  "command",
  "args",
  "timeoutMs",
  "onFailure",
  "description",
  "scope"
]);
const SAFE_RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_SECRET_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|aws_|anthropic|openai|deepseek|gemini|authorization|cookie)/i;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // 禁用 SharedArrayBuffer 时忽略等待
  }
}

function writeFileAtomicSync(filePath, content) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `.hooks-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`);
  try {
    fs.writeFileSync(tmpFile, content, "utf8");
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        fs.renameSync(tmpFile, resolved);
        return;
      } catch (error) {
        if (!WINDOWS_RETRY_CODES.has(error?.code) || attempt === 5) {
          throw error;
        }
        pauseSyncMs(8 * attempt);
      }
    }
  } finally {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        // 清理临时文件失败时静默忽略
      }
    }
  }
}

/**
 * 解析项目级 Hooks 配置文件路径（`.pi/hooks.json`）。
 * @param {string} [cwd]
 */
export function projectHooksConfigPath(cwd = process.cwd()) {
  return path.join(path.resolve(String(cwd || process.cwd())), ".pi", "hooks.json");
}

/**
 * 解析用户全局 Hooks 配置文件路径（`~/.equaxis/hooks.json`）。
 * @param {string} [homeDir]
 */
export function globalHooksConfigPath(homeDir = os.homedir()) {
  return path.join(path.resolve(String(homeDir || os.homedir())), ".equaxis", "hooks.json");
}

/**
 * 解析 Hooks 默认 JSONL 运行日志路径（`.pi/runtime/hooks-log.jsonl`）。
 * @param {string} [cwd]
 */
export function defaultHooksLogPath(cwd = process.cwd()) {
  return path.join(path.resolve(String(cwd || process.cwd())), DEFAULT_HOOKS_LOG_REL_PATH);
}

/**
 * 将 Hook 超时夹紧到 `[500, 60000]` 毫秒区间。
 * @param {unknown} rawTimeoutMs
 * @returns {number}
 */
export function clampHookTimeout(rawTimeoutMs) {
  if (rawTimeoutMs === undefined || rawTimeoutMs === null) {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  const num = Number(rawTimeoutMs);
  if (!Number.isFinite(num)) {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, Math.trunc(num)));
}

/**
 * 校验 matcher 语法：仅允许精确名称、全通配 `*` 或前缀通配 `foo*`。
 * @param {unknown} rawMatcher
 * @returns {boolean}
 */
export function isValidHookMatcher(rawMatcher) {
  if (typeof rawMatcher !== "string") return false;
  if (/[\0\r\n]/.test(rawMatcher)) return false;
  const trimmed = rawMatcher.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed === "*") return true;
  const starIdx = trimmed.indexOf("*");
  if (starIdx === -1) return true;
  // 仅允许尾部单个 `*` 作为前缀通配（例如 `mcp__*`、`bash*`）
  return starIdx === trimmed.length - 1 && starIdx > 0;
}

/**
 * 判断目标字符串是否匹配 Hook matcher 规则。
 * @param {string} matcher
 * @param {string} target
 * @returns {boolean}
 */
export function matchHookPattern(matcher, target) {
  const cleanMatcher = typeof matcher === "string" ? matcher.trim() : "";
  if (!cleanMatcher) return false;
  if (cleanMatcher === "*") return true;
  const cleanTarget = typeof target === "string" ? target.trim() : "";
  if (!cleanTarget) return false;
  if (cleanMatcher.endsWith("*")) {
    const prefix = cleanMatcher.slice(0, -1);
    return cleanTarget.startsWith(prefix);
  }
  return cleanTarget === cleanMatcher;
}

function resolveEventTarget(event, context) {
  const ctx = isPlainObject(context) ? context : {};
  if (event === "PreToolUse" || event === "PostToolUse") {
    return typeof ctx.toolName === "string" && ctx.toolName.trim()
      ? ctx.toolName.trim()
      : typeof ctx.target === "string"
        ? ctx.target.trim()
        : "";
  }
  for (const candidate of [ctx.target, ctx.toolName, ctx.command, ctx.source, ctx.mode, event]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return event;
}

/**
 * 校验并规范化 Hooks 配置对象。
 * 默认返回 `{ ok, valid, errors, config }`；传入 `{ throwOnError: true }` 时在校验失败直接抛出异常。
 *
 * @param {unknown} rawConfig
 * @param {{ throwOnError?: boolean; source?: string }} [options]
 */
export function validateHooksConfig(rawConfig, options = {}) {
  const errors = [];
  const sourceLabel = options.source ? ` (${options.source})` : "";

  if (!isPlainObject(rawConfig)) {
    errors.push(`Hooks 配置根节点必须为 JSON 对象${sourceLabel}`);
    if (options.throwOnError) {
      throw new Error(errors[0]);
    }
    return { ok: false, valid: false, errors, config: null };
  }

  for (const key of Object.keys(rawConfig)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      errors.push(`Hooks 配置包含未知根字段 "${key}"${sourceLabel}`);
    }
  }

  if (rawConfig.version !== undefined && rawConfig.version !== HOOKS_CONFIG_SCHEMA_VERSION) {
    errors.push(`Hooks 配置 version 必须为 ${HOOKS_CONFIG_SCHEMA_VERSION}${sourceLabel}`);
  }
  if (rawConfig.schemaVersion !== undefined && rawConfig.schemaVersion !== HOOKS_CONFIG_SCHEMA_VERSION) {
    errors.push(`Hooks 配置 schemaVersion 必须为 ${HOOKS_CONFIG_SCHEMA_VERSION}${sourceLabel}`);
  }

  if (!Array.isArray(rawConfig.hooks)) {
    errors.push(`Hooks 配置缺少有效的 hooks 数组${sourceLabel}`);
    if (options.throwOnError) {
      throw new Error(errors.join("; "));
    }
    return { ok: false, valid: false, errors, config: null };
  }

  const normalizedHooks = [];
  const seenIds = new Set();

  for (let i = 0; i < rawConfig.hooks.length; i += 1) {
    const rawRule = rawConfig.hooks[i];
    const prefix = `hooks[${i}]`;
    if (!isPlainObject(rawRule)) {
      errors.push(`${prefix} 必须为 JSON 对象`);
      continue;
    }

    for (const key of Object.keys(rawRule)) {
      if (!ALLOWED_RULE_KEYS.has(key)) {
        errors.push(`${prefix} 包含非法字段 "${key}"`);
      }
    }

    const rawId = typeof rawRule.id === "string" ? rawRule.id.trim() : "";
    if (!rawId || rawId.includes("..") || !SAFE_RULE_ID_RE.test(rawId)) {
      errors.push(`${prefix}.id 必须为合法标识符（仅字母/数字/._-，禁止空白与 ..）`);
    } else if (seenIds.has(rawId)) {
      errors.push(`${prefix}.id "${rawId}" 存在重复定义`);
    } else {
      seenIds.add(rawId);
    }

    let name = rawId;
    if (rawRule.name !== undefined) {
      if (typeof rawRule.name !== "string" || !rawRule.name.trim() || /[\0\r\n]/.test(rawRule.name) || rawRule.name.trim().length > 200) {
        errors.push(`${prefix}.name 必须为非空单行字符串（<= 200 字符）`);
      } else {
        name = rawRule.name.trim();
      }
    }

    const event = typeof rawRule.event === "string" ? rawRule.event.trim() : "";
    if (!VALID_EVENTS.has(event)) {
      errors.push(`${prefix}.event "${String(rawRule.event ?? "")}" 非法，仅支持: ${HOOK_LIFECYCLE_EVENTS.join(", ")}`);
    }

    let enabled = true;
    if (rawRule.enabled !== undefined) {
      if (typeof rawRule.enabled !== "boolean") {
        errors.push(`${prefix}.enabled 必须为布尔值`);
      } else {
        enabled = rawRule.enabled;
      }
    }

    let matcher = "*";
    if (rawRule.matcher !== undefined) {
      if (!isValidHookMatcher(rawRule.matcher)) {
        errors.push(`${prefix}.matcher 非法（仅支持精确名、* 或前缀 foo*）`);
      } else {
        matcher = rawRule.matcher.trim();
      }
    }

    let command = "";
    if (typeof rawRule.command !== "string" || !rawRule.command.trim() || /[\0\r\n]/.test(rawRule.command)) {
      errors.push(`${prefix}.command 禁止为空，且不得包含 NUL 或换行符`);
    } else {
      command = rawRule.command.trim();
    }

    let args = [];
    if (rawRule.args !== undefined) {
      if (!Array.isArray(rawRule.args) || rawRule.args.some((item) => typeof item !== "string" || item.includes("\0"))) {
        errors.push(`${prefix}.args 必须为不包含 NUL 字节的字符串数组`);
      } else {
        args = rawRule.args.map((item) => String(item));
      }
    }

    let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
    if (rawRule.timeoutMs !== undefined) {
      if (typeof rawRule.timeoutMs !== "number" || !Number.isFinite(rawRule.timeoutMs)) {
        errors.push(`${prefix}.timeoutMs 必须为有限数值（将被夹紧至 ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}ms）`);
      } else {
        timeoutMs = clampHookTimeout(rawRule.timeoutMs);
      }
    }

    let onFailure = "warn";
    if (rawRule.onFailure !== undefined) {
      if (typeof rawRule.onFailure !== "string" || !VALID_POLICIES.has(rawRule.onFailure)) {
        errors.push(`${prefix}.onFailure "${String(rawRule.onFailure ?? "")}" 非法，仅支持: ${HOOK_FAILURE_POLICIES.join(", ")}`);
      } else {
        onFailure = rawRule.onFailure;
      }
    }

    let description = "";
    if (rawRule.description !== undefined) {
      if (typeof rawRule.description !== "string" || rawRule.description.includes("\0")) {
        errors.push(`${prefix}.description 必须为不含 NUL 字节的字符串`);
      } else {
        description = rawRule.description.trim();
      }
    }

    let scope;
    if (rawRule.scope !== undefined) {
      if (typeof rawRule.scope !== "string" || !VALID_SCOPES.has(rawRule.scope)) {
        errors.push(`${prefix}.scope 必须为 project 或 global`);
      } else {
        scope = rawRule.scope;
      }
    }

    if (errors.length === 0) {
      normalizedHooks.push({
        id: rawId,
        name,
        event,
        enabled,
        matcher,
        command,
        args,
        timeoutMs,
        onFailure,
        ...(description ? { description } : {}),
        ...(scope ? { scope } : {})
      });
    }
  }

  if (errors.length > 0) {
    if (options.throwOnError) {
      throw new Error(`Invalid hooks config${sourceLabel}: ${errors.join("; ")}`);
    }
    return { ok: false, valid: false, errors, config: null };
  }

  return {
    ok: true,
    valid: true,
    errors: [],
    config: {
      version: HOOKS_CONFIG_SCHEMA_VERSION,
      hooks: normalizedHooks
    }
  };
}

function readAndValidateHooksFile(filePath, scope) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, hooks: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot parse hooks config ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const checked = validateHooksConfig(parsed, { throwOnError: true, source: filePath });
  return {
    exists: true,
    hooks: checked.config.hooks.map((rule) => ({ ...rule, scope }))
  };
}

/**
 * 安全加载并合并用户全局 `~/.equaxis/hooks.json` 与项目级 `.pi/hooks.json`。
 * 相同 `id` 的项目级规则会覆盖全局规则，从而允许项目显式定制或禁用全局 Hook。
 *
 * @param {string} [cwd]
 * @param {{ homeDir?: string; globalConfigPath?: string; projectConfigPath?: string }} [options]
 */
export function loadHooksConfig(cwd = process.cwd(), options = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const globalPath = options.globalConfigPath
    ? path.resolve(options.globalConfigPath)
    : globalHooksConfigPath(options.homeDir);
  const projectPath = options.projectConfigPath
    ? path.resolve(options.projectConfigPath)
    : projectHooksConfigPath(resolvedCwd);

  const globalLayer = readAndValidateHooksFile(globalPath, "global");
  const projectLayer = path.resolve(globalPath) === path.resolve(projectPath)
    ? { exists: false, hooks: [] }
    : readAndValidateHooksFile(projectPath, "project");

  const merged = [];
  const idToIndex = new Map();

  for (const rule of globalLayer.hooks) {
    idToIndex.set(rule.id, merged.length);
    merged.push(rule);
  }
  for (const rule of projectLayer.hooks) {
    if (idToIndex.has(rule.id)) {
      merged[idToIndex.get(rule.id)] = rule;
    } else {
      idToIndex.set(rule.id, merged.length);
      merged.push(rule);
    }
  }

  return {
    version: HOOKS_CONFIG_SCHEMA_VERSION,
    hooks: merged,
    globalPath,
    projectPath,
    globalHooks: globalLayer.hooks,
    projectHooks: projectLayer.hooks,
    sources: {
      globalExists: globalLayer.exists,
      projectExists: projectLayer.exists
    }
  };
}

/**
 * 校验并将 Hooks 配置原子写入项目 `.pi/hooks.json` 或全局 `~/.equaxis/hooks.json`。
 *
 * @param {string} cwd
 * @param {unknown} config
 * @param {{ scope?: "project" | "global"; filePath?: string; homeDir?: string; projectConfigPath?: string; globalConfigPath?: string }} [options]
 */
export function saveHooksConfig(cwd, config, options = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  let targetPath;
  if (options.filePath) {
    targetPath = path.resolve(options.filePath);
  } else if (options.scope === "global") {
    targetPath = options.globalConfigPath
      ? path.resolve(options.globalConfigPath)
      : globalHooksConfigPath(options.homeDir);
  } else {
    targetPath = options.projectConfigPath
      ? path.resolve(options.projectConfigPath)
      : projectHooksConfigPath(resolvedCwd);
  }

  const checked = validateHooksConfig(config, { throwOnError: true, source: targetPath });
  const persistedHooks = checked.config.hooks.map(({ scope: _scope, ...rest }) => rest);
  const persistedConfig = {
    version: HOOKS_CONFIG_SCHEMA_VERSION,
    hooks: persistedHooks
  };

  writeFileAtomicSync(targetPath, `${JSON.stringify(persistedConfig, null, 2)}\n`);
  return {
    ok: true,
    filePath: targetPath,
    config: persistedConfig
  };
}

function buildHookChildEnv({ baseEnv, envAllowlist, cwd, event, rule, runId, context }) {
  const safeAllowlist = (Array.isArray(envAllowlist) ? envAllowlist : []).filter((key) => {
    if (typeof key !== "string" || !key.trim()) return false;
    return !SENSITIVE_KEY_RE.test(key) && !ENV_SECRET_KEY_RE.test(key);
  });

  const extra = {
    EQUAXIS_HOOK_EVENT: event,
    EQUAXIS_HOOK_ID: rule.id,
    EQUAXIS_HOOK_NAME: rule.name,
    EQUAXIS_HOOK_MATCHER: rule.matcher,
    EQUAXIS_HOOK_ON_FAILURE: rule.onFailure,
    EQUAXIS_HOOK_RUN_ID: runId,
    EQUAXIS_HOOK_CWD: cwd
  };
  if (typeof context?.sessionId === "string" && context.sessionId.trim()) {
    extra.EQUAXIS_HOOK_SESSION_ID = redactSecretText(context.sessionId.trim());
  }
  if (typeof context?.toolName === "string" && context.toolName.trim()) {
    extra.EQUAXIS_HOOK_TOOL_NAME = redactSecretText(context.toolName.trim());
  }
  if (typeof context?.traceId === "string" && context.traceId.trim()) {
    extra.EQUAXIS_HOOK_TRACE_ID = redactSecretText(context.traceId.trim());
  }

  const sanitized = buildSanitizedEnv(baseEnv, {
    scrub: true,
    allowlist: safeAllowlist,
    extra
  });

  // 二次防御：剔除任何匹配凭据键名或包含高置信明文密钥的环境变量（路径变量除外）
  for (const [key, val] of Object.entries(sanitized)) {
    if (key.toUpperCase() === "PATH" || key.toUpperCase() === "PATHEXT") continue;
    if (SENSITIVE_KEY_RE.test(key) || ENV_SECRET_KEY_RE.test(key) || containsSecretText(val)) {
      delete sanitized[key];
    }
  }
  return sanitized;
}

function createStreamCollector(maxBytes) {
  const chunks = [];
  let collectedBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (collectedBytes >= maxBytes) {
        if (buf.length > 0) truncated = true;
        return;
      }
      const remaining = maxBytes - collectedBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        collectedBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        collectedBytes = maxBytes;
        truncated = true;
      }
    },
    result() {
      const text = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
      return {
        text: redactSecretText(text),
        truncated
      };
    }
  };
}

function determineFailureStatus(event, rule, timedOut) {
  if (timedOut) {
    return {
      status: "timeout",
      blocked: event === "PreToolUse" && rule.onFailure === "block"
    };
  }
  if (event === "PreToolUse" && rule.onFailure === "block") {
    return { status: "blocked", blocked: true };
  }
  if (rule.onFailure === "warn") {
    return { status: "warn", blocked: false };
  }
  return { status: "error", blocked: false };
}

function formatFailureReason(rule, { timedOut, exitCode, spawnError, stderr }) {
  if (timedOut) {
    return `Hook "${rule.name}" (${rule.id}) timed out after ${rule.timeoutMs}ms`;
  }
  if (spawnError) {
    return `Hook "${rule.name}" (${rule.id}) failed to spawn: ${spawnError}`;
  }
  const stderrTail = stderr ? `: ${stderr.trim().slice(0, 240)}` : "";
  return `Hook "${rule.name}" (${rule.id}) exited with code ${exitCode ?? "unknown"}${stderrTail}`;
}

/**
 * 创建 Hooks 受控执行引擎实例。
 *
 * @param {{
 *   cwd?: string;
 *   config?: unknown;
 *   homeDir?: string;
 *   globalConfigPath?: string;
 *   projectConfigPath?: string;
 *   maxLogEntries?: number;
 *   maxOutputBytes?: number;
 *   persistLog?: boolean;
 *   logFile?: string;
 *   env?: Record<string, string | undefined>;
 *   envAllowlist?: string[];
 *   spawnImpl?: typeof spawn;
 *   killProcessTreeImpl?: typeof killProcessTree;
 *   onLog?: (entry: any) => void;
 * }} [options]
 */
export function createHooksEngine(options = {}) {
  const cwd = path.resolve(String(options.cwd ?? process.cwd()));
  const maxLogEntries = Number.isInteger(options.maxLogEntries) && options.maxLogEntries > 0
    ? options.maxLogEntries
    : DEFAULT_HOOK_MAX_LOG_ENTRIES;
  const maxOutputBytes = Number.isInteger(options.maxOutputBytes) && options.maxOutputBytes > 0
    ? options.maxOutputBytes
    : DEFAULT_HOOK_MAX_OUTPUT_BYTES;
  const logFile = typeof options.logFile === "string" && options.logFile.trim()
    ? path.resolve(cwd, options.logFile.trim())
    : options.persistLog === true
      ? defaultHooksLogPath(cwd)
      : null;
  const baseEnv = options.env ?? process.env;
  const envAllowlist = Array.isArray(options.envAllowlist) ? options.envAllowlist : [];
  const spawnImpl = options.spawnImpl ?? spawn;
  const killProcessTreeImpl = options.killProcessTreeImpl ?? killProcessTree;
  const onLog = typeof options.onLog === "function" ? options.onLog : null;

  let currentConfig = options.config !== undefined
    ? validateHooksConfig(options.config, { throwOnError: true }).config
    : loadHooksConfig(cwd, {
        homeDir: options.homeDir,
        globalConfigPath: options.globalConfigPath,
        projectConfigPath: options.projectConfigPath
      });

  const ringLogs = [];

  function recordLog(entry) {
    const cleanEntry = redactSensitiveValue(entry);
    if (ringLogs.length >= maxLogEntries) {
      ringLogs.splice(0, ringLogs.length - maxLogEntries + 1);
    }
    ringLogs.push(cleanEntry);

    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.appendFileSync(logFile, `${JSON.stringify(cleanEntry)}\n`, "utf8");
      } catch {
        // 日志落盘失败不应阻塞主执行链路
      }
    }

    if (onLog) {
      try {
        onLog(cleanEntry);
      } catch {
        // 观察者异常隔离
      }
    }
    return cleanEntry;
  }

  async function executeSingleHook(rule, event, target, context) {
    const runId = `hook-${crypto.randomUUID().slice(0, 12)}`;
    const startedAtMs = Date.now();
    const timestamp = new Date(startedAtMs).toISOString();
    const timeoutMs = clampHookTimeout(rule.timeoutMs);

    const sanitizedPayload = redactSensitiveValue({
      event,
      runId,
      timestamp,
      cwd,
      target,
      hook: {
        id: rule.id,
        name: rule.name,
        matcher: rule.matcher,
        onFailure: rule.onFailure
      },
      context: isPlainObject(context) ? context : {}
    });
    const stdinText = `${JSON.stringify(sanitizedPayload)}\n`;
    const childEnv = buildHookChildEnv({
      baseEnv,
      envAllowlist,
      cwd,
      event,
      rule,
      runId,
      context
    });

    const stdoutCollector = createStreamCollector(maxOutputBytes);
    const stderrCollector = createStreamCollector(maxOutputBytes);

    let child;
    try {
      child = spawnImpl(rule.command, rule.args, {
        cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        // POSIX 下将子进程置于独立进程组，便于 killProcessTree(-pid) 清理整棵进程树
        detached: process.platform !== "win32"
      });
    } catch (error) {
      const spawnError = error instanceof Error ? error.message : String(error);
      const { status, blocked } = determineFailureStatus(event, rule, false);
      const reason = formatFailureReason(rule, { timedOut: false, exitCode: null, spawnError, stderr: "" });
      const result = {
        runId,
        timestamp,
        event,
        ruleId: rule.id,
        ruleName: rule.name,
        matcher: rule.matcher,
        onFailure: rule.onFailure,
        target,
        ok: false,
        status,
        exitCode: null,
        signal: null,
        timedOut: false,
        blocked,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        error: spawnError,
        reason
      };
      recordLog(result);
      return result;
    }

    return await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let timer = null;
      let closeGraceTimer = null;
      let killPromise = null;

      const finalize = async ({ exitCode, signal, spawnError }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (closeGraceTimer) clearTimeout(closeGraceTimer);
        if (killPromise) {
          await killPromise;
        }

        const out = stdoutCollector.result();
        const errOut = stderrCollector.result();
        const durationMs = Math.max(0, Date.now() - startedAtMs);
        const succeeded = !timedOut && !spawnError && exitCode === 0;

        let status = "ok";
        let blocked = false;
        let reason = null;
        if (!succeeded) {
          const outcome = determineFailureStatus(event, rule, timedOut);
          status = outcome.status;
          blocked = outcome.blocked;
          reason = formatFailureReason(rule, {
            timedOut,
            exitCode,
            spawnError,
            stderr: errOut.text
          });
        }

        const result = {
          runId,
          timestamp,
          event,
          ruleId: rule.id,
          ruleName: rule.name,
          matcher: rule.matcher,
          onFailure: rule.onFailure,
          target,
          ok: succeeded,
          status,
          exitCode: exitCode ?? null,
          signal: signal ?? null,
          timedOut,
          blocked,
          durationMs,
          stdout: out.text,
          stderr: errOut.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: errOut.truncated,
          error: spawnError ?? null,
          reason
        };
        recordLog(result);
        resolve(result);
      };

      child.stdout?.on("data", (chunk) => stdoutCollector.push(chunk));
      child.stderr?.on("data", (chunk) => stderrCollector.push(chunk));

      if (child.stdin) {
        child.stdin.on("error", () => {
          // 子进程提前关闭管道时忽略 EPIPE
        });
        try {
          child.stdin.end(stdinText, "utf8");
        } catch {
          // 忽略同步写入异常
        }
      }

      child.once("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        void finalize({ exitCode: null, signal: null, spawnError: msg });
      });

      child.once("close", (code, signal) => {
        void finalize({ exitCode: code, signal, spawnError: null });
      });

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        const pid = child.pid;
        killPromise = (
          pid
            ? Promise.resolve(killProcessTreeImpl(pid, { signal: "SIGKILL" })).catch(() => null)
            : Promise.resolve(null)
        ).finally(() => {
          if (settled) return;
          closeGraceTimer = setTimeout(() => {
            try {
              child.stdout?.destroy?.();
            } catch {
              // ignore
            }
            try {
              child.stderr?.destroy?.();
            } catch {
              // ignore
            }
            try {
              child.stdin?.destroy?.();
            } catch {
              // ignore
            }
            void finalize({ exitCode: null, signal: "SIGKILL", spawnError: null });
          }, 250);
          closeGraceTimer.unref?.();
        });
      }, timeoutMs);
      timer.unref?.();
    });
  }

  /**
   * 按序执行匹配指定生命周期事件的启用 Hook 规则。
   * 当 `event === "PreToolUse"` 且匹配规则非零退出或超时且 `onFailure === "block"` 时立即阻断返回。
   *
   * @param {string} event
   * @param {Record<string, any>} [context]
   */
  async function runEvent(event, context = {}) {
    if (!VALID_EVENTS.has(event)) {
      throw new Error(`Invalid hook lifecycle event "${String(event)}" (expected: ${HOOK_LIFECYCLE_EVENTS.join(", ")})`);
    }
    const target = resolveEventTarget(event, context);
    const matchingRules = (currentConfig.hooks ?? []).filter(
      (rule) => rule.enabled && rule.event === event && matchHookPattern(rule.matcher, target)
    );

    const results = [];
    for (const rule of matchingRules) {
      const outcome = await executeSingleHook(rule, event, target, context);
      results.push(outcome);
      if (event === "PreToolUse" && outcome.blocked) {
        return {
          event,
          blocked: true,
          reason: outcome.reason ?? `Blocked by PreToolUse hook "${rule.name}" (${rule.id})`,
          matchedCount: matchingRules.length,
          results
        };
      }
    }

    return {
      event,
      blocked: false,
      reason: null,
      matchedCount: matchingRules.length,
      results
    };
  }

  function getLogs(filter = {}) {
    let items = ringLogs.slice();
    if (filter.event) {
      items = items.filter((entry) => entry.event === filter.event);
    }
    if (filter.ruleId) {
      items = items.filter((entry) => entry.ruleId === filter.ruleId);
    }
    if (filter.status) {
      items = items.filter((entry) => entry.status === filter.status);
    }
    if (Number.isInteger(filter.limit) && filter.limit > 0) {
      items = items.slice(-filter.limit);
    }
    return items;
  }

  function clearLogs() {
    ringLogs.length = 0;
  }

  function getConfig() {
    return structuredClone(currentConfig);
  }

  function setConfig(nextConfig) {
    const checked = validateHooksConfig(nextConfig, { throwOnError: true });
    currentConfig = checked.config;
    return getConfig();
  }

  function reloadConfig() {
    currentConfig = loadHooksConfig(cwd, {
      homeDir: options.homeDir,
      globalConfigPath: options.globalConfigPath,
      projectConfigPath: options.projectConfigPath
    });
    return getConfig();
  }

  return {
    cwd,
    logFile,
    maxLogEntries,
    maxOutputBytes,
    runEvent,
    getLogs,
    clearLogs,
    getConfig,
    setConfig,
    reloadConfig
  };
}
