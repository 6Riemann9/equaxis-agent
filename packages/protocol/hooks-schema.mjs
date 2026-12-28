import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Hooks 五大生命周期 Schema、字段白名单、matcher 匹配语义与日志规范化单一事实源。
 * 零内部依赖（仅使用 node:* 内建模块），同时服务 CLI Hooks 引擎与 Desktop 设置中心。
 */

const WINDOWS_EXTENDED_PREFIX_RE = /^\\\\\?\\/;

function resolveHooksUserHomeDir(homeDir, env = process.env, platform = process.platform) {
  const raw = typeof homeDir === "string" ? homeDir.trim() : "";
  if (raw) {
    const resolved = path.resolve(raw);
    const base = path.basename(resolved).toLowerCase();
    const parent = path.basename(path.dirname(resolved)).toLowerCase();
    if (base === "agent" && (parent === ".pi" || parent === ".equaxis")) {
      return path.dirname(path.dirname(resolved));
    }
    return resolved;
  }
  const eqHome =
    (typeof env?.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env?.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  if (eqHome) return path.resolve(eqHome);
  const home = typeof env?.HOME === "string" ? env.HOME.trim() : "";
  const userProfile = typeof env?.USERPROFILE === "string" ? env.USERPROFILE.trim() : "";
  if (platform === "win32") {
    if (home && !home.startsWith("/")) return path.resolve(home);
    if (userProfile) return path.resolve(userProfile);
    return os.homedir();
  }
  if (home) return path.resolve(home);
  if (userProfile) return path.resolve(userProfile);
  return os.homedir();
}

function resolveHooksGitCommonRoot(startPath) {
  let cursor = path.resolve(String(startPath || process.cwd()));
  while (true) {
    if (path.basename(cursor).toLowerCase() === "node_modules") break;
    const dotGit = path.join(cursor, ".git");
    try {
      const st = fs.lstatSync(dotGit);
      let gitDir = "";
      if (st.isDirectory() || st.isSymbolicLink()) {
        const target = st.isSymbolicLink() ? fs.realpathSync.native(dotGit) : dotGit;
        if (fs.existsSync(path.join(target, "HEAD"))) gitDir = target;
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const m = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (m?.[1]) {
          const cand = path.resolve(cursor, m[1]);
          if (fs.existsSync(path.join(cand, "HEAD"))) gitDir = cand;
        }
      }
      if (gitDir) {
        let commonDir = gitDir;
        const commonFile = path.join(gitDir, "commondir");
        if (fs.existsSync(commonFile)) {
          const rel = fs.readFileSync(commonFile, "utf8").trim();
          if (rel) commonDir = path.resolve(gitDir, rel);
        }
        const root =
          path.basename(commonDir).toLowerCase() === ".git" ? path.dirname(commonDir) : commonDir;
        try {
          return fs.realpathSync.native(root).replace(WINDOWS_EXTENDED_PREFIX_RE, "");
        } catch {
          // catch-ok: realpath 解析失败时回退词法路径
          return root;
        }
      }
    } catch {
      // catch-ok: 无权访问或无 .git 时继续向父目录探测
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const fallback = path.resolve(String(startPath || process.cwd()));
  try {
    return fs.realpathSync.native(fallback).replace(WINDOWS_EXTENDED_PREFIX_RE, "");
  } catch {
    // catch-ok: 目标目录尚不存在时返回词法绝对路径
    return fallback;
  }
}

function resolveHooksProjectRuntimeDirPure(cwd, options = {}) {
  const canonical = resolveHooksGitCommonRoot(cwd);
  let normalized = path.resolve(canonical).replace(/\\/g, "/");
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  if (process.platform === "win32") normalized = normalized.toLowerCase();
  const rawBase = path.posix.basename(normalized);
  const cleanedBase = /^[A-Za-z]:$/.test(rawBase) ? "drive" : rawBase;
  const slug =
    cleanedBase
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "workspace";
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  const baseHome = resolveHooksUserHomeDir(options.homeDir, options.env ?? process.env);
  return path.join(baseHome, ".equaxis", "projects", `${slug}-${hash}`, "runtime");
}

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

/** Hook 规则作用域枚举 */
export const HOOK_RULE_SCOPES = Object.freeze(["project", "global"]);

/** Hook 单次执行状态枚举 */
export const HOOK_EXECUTION_STATUSES = Object.freeze(["ok", "blocked", "warn", "error", "timeout"]);

export const HOOKS_CONFIG_SCHEMA_VERSION = 1;
export const MIN_HOOK_TIMEOUT_MS = 500;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
export const MAX_HOOK_RULES = 200;
export const DEFAULT_HOOK_MAX_LOG_ENTRIES = 200;
export const DEFAULT_HOOK_MAX_OUTPUT_BYTES = 16 * 1024;
export const DEFAULT_HOOKS_LOG_REL_PATH = path.join(".equaxis", "runtime", "hooks-log.jsonl");

export const HOOK_ALLOWED_ROOT_KEYS = Object.freeze(["version", "schemaVersion", "hooks"]);
export const HOOK_ALLOWED_RULE_KEYS = Object.freeze([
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
export const SAFE_HOOK_RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const VALID_EVENTS = new Set(HOOK_LIFECYCLE_EVENTS);
const VALID_POLICIES = new Set(HOOK_FAILURE_POLICIES);
const VALID_SCOPES = new Set(HOOK_RULE_SCOPES);
const VALID_LOG_STATUSES = new Set(HOOK_EXECUTION_STATUSES);
const ALLOWED_ROOT_KEYS_SET = new Set(HOOK_ALLOWED_ROOT_KEYS);
const ALLOWED_RULE_KEYS_SET = new Set(HOOK_ALLOWED_RULE_KEYS);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 解析项目级 Hooks 配置文件读路径（优先 `.equaxis/hooks.json`，兼容已有 `.pi/hooks.json`）。
 * @param {string} [cwd]
 */
export function projectHooksConfigPath(cwd = process.cwd()) {
  const resolved = path.resolve(String(cwd || process.cwd()));
  const primary = path.join(resolved, ".equaxis", "hooks.json");
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(resolved, ".pi", "hooks.json");
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

/**
 * 解析项目级 Hooks 配置文件写路径（固定写入 `.equaxis/hooks.json`）。
 * @param {string} [cwd]
 */
export function projectHooksWritePath(cwd = process.cwd()) {
  return path.join(path.resolve(String(cwd || process.cwd())), ".equaxis", "hooks.json");
}

/**
 * 解析用户全局 Hooks 配置文件路径（`~/.equaxis/hooks.json`）。
 * @param {string} [homeDir]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function globalHooksConfigPath(homeDir, env = process.env) {
  return path.join(resolveHooksUserHomeDir(homeDir, env), ".equaxis", "hooks.json");
}

/**
 * 解析 Hooks 默认 JSONL 运行日志路径（隔离至 `~/.equaxis/projects/<slug>-<hash12>/runtime/hooks-log.jsonl`）。
 * @param {string} [cwd]
 * @param {{ homeDir?: string; env?: NodeJS.ProcessEnv }} [options]
 */
export function defaultHooksLogPath(cwd = process.cwd(), options = {}) {
  return path.join(resolveHooksProjectRuntimeDirPure(cwd, options), "hooks-log.jsonl");
}

/**
 * 判断事件名称是否属于 Hooks 五大生命周期枚举。
 * @param {unknown} event
 * @returns {boolean}
 */
export function isValidHookLifecycleEvent(event) {
  return typeof event === "string" && VALID_EVENTS.has(event);
}

/**
 * 判断失败策略是否合法（block | warn | ignore）。
 * @param {unknown} policy
 * @returns {boolean}
 */
export function isValidHookFailurePolicy(policy) {
  return typeof policy === "string" && VALID_POLICIES.has(policy);
}

/**
 * 判断规则作用域是否合法（project | global）。
 * @param {unknown} scope
 * @returns {boolean}
 */
export function isValidHookRuleScope(scope) {
  return typeof scope === "string" && VALID_SCOPES.has(scope);
}

/**
 * 判断执行日志状态是否合法。
 * @param {unknown} status
 * @returns {boolean}
 */
export function isValidHookExecutionStatus(status) {
  return typeof status === "string" && VALID_LOG_STATUSES.has(status);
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

/**
 * 从生命周期事件与上下文中解析用于 matcher 匹配的目标标识。
 * @param {string} event
 * @param {Record<string, unknown>} [context]
 * @returns {string}
 */
export function resolveHookEventTarget(event, context) {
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
 * 校验并规范化 Hooks 配置对象（白名单字段校验、ID 去重、五大生命周期与策略校验、超时夹紧）。
 * 默认返回 `{ ok, valid, errors, config }`；传入 `{ throwOnError: true }` 时在校验失败直接抛出异常。
 *
 * @param {unknown} rawConfig
 * @param {{ throwOnError?: boolean; source?: string; defaultScope?: "project" | "global"; locale?: "zh" | "en" }} [options]
 */
export function validateHooksConfig(rawConfig, options = {}) {
  const errors = [];
  const sourceLabel = options.source ? ` (${options.source})` : "";
  const isEn = options.locale === "en";

  if (!isPlainObject(rawConfig)) {
    errors.push(
      isEn
        ? `Hooks config root must be a JSON object${sourceLabel}`
        : `Hooks 配置根节点必须为 JSON 对象${sourceLabel}`
    );
    if (options.throwOnError) {
      throw new Error(errors[0]);
    }
    return { ok: false, valid: false, errors, config: null };
  }

  for (const key of Object.keys(rawConfig)) {
    if (!ALLOWED_ROOT_KEYS_SET.has(key)) {
      errors.push(
        isEn
          ? `Hooks config contains unknown root key "${key}"${sourceLabel}`
          : `Hooks 配置包含未知根字段 "${key}"${sourceLabel}`
      );
    }
  }

  if (rawConfig.version !== undefined && rawConfig.version !== HOOKS_CONFIG_SCHEMA_VERSION) {
    errors.push(
      isEn
        ? `Hooks config version must be ${HOOKS_CONFIG_SCHEMA_VERSION}${sourceLabel}`
        : `Hooks 配置 version 必须为 ${HOOKS_CONFIG_SCHEMA_VERSION}${sourceLabel}`
    );
  }
  if (
    rawConfig.schemaVersion !== undefined &&
    rawConfig.schemaVersion !== HOOKS_CONFIG_SCHEMA_VERSION
  ) {
    errors.push(
      isEn
        ? `Hooks config schemaVersion must be ${HOOKS_CONFIG_SCHEMA_VERSION}${sourceLabel}`
        : `Hooks 配置 schemaVersion 必须为 ${HOOKS_CONFIG_SCHEMA_VERSION}${sourceLabel}`
    );
  }

  if (!Array.isArray(rawConfig.hooks)) {
    errors.push(
      isEn
        ? `Hooks config missing valid hooks array${sourceLabel}`
        : `Hooks 配置缺少有效的 hooks 数组${sourceLabel}`
    );
    if (options.throwOnError) {
      throw new Error(errors.join("; "));
    }
    return { ok: false, valid: false, errors, config: null };
  }

  if (rawConfig.hooks.length > MAX_HOOK_RULES) {
    errors.push(
      isEn
        ? `Hooks config exceeds maximum ${MAX_HOOK_RULES} rules${sourceLabel}`
        : `Hooks 配置规则数量超出上限（最多 ${MAX_HOOK_RULES} 条）${sourceLabel}`
    );
  }

  const normalizedHooks = [];
  const seenIds = new Set();

  for (let i = 0; i < rawConfig.hooks.length; i += 1) {
    const rawRule = rawConfig.hooks[i];
    const prefix = `hooks[${i}]`;
    if (!isPlainObject(rawRule)) {
      errors.push(isEn ? `${prefix} must be a JSON object` : `${prefix} 必须为 JSON 对象`);
      continue;
    }

    for (const key of Object.keys(rawRule)) {
      if (!ALLOWED_RULE_KEYS_SET.has(key)) {
        errors.push(
          isEn
            ? `${prefix} contains unsupported field "${key}"`
            : `${prefix} 包含非法字段 "${key}"`
        );
      }
    }

    const rawId = typeof rawRule.id === "string" ? rawRule.id.trim() : "";
    if (!rawId || rawId.includes("..") || !SAFE_HOOK_RULE_ID_RE.test(rawId)) {
      errors.push(
        isEn
          ? `${prefix}.id must be a valid identifier (alphanumeric/._- without '..')`
          : `${prefix}.id 必须为合法标识符（仅字母/数字/._-，禁止空白与 ..）`
      );
    } else if (seenIds.has(rawId)) {
      errors.push(
        isEn
          ? `${prefix}.id "${rawId}" is duplicated`
          : `${prefix}.id "${rawId}" 存在重复定义`
      );
    } else {
      seenIds.add(rawId);
    }

    let name = rawId;
    if (rawRule.name !== undefined) {
      if (
        typeof rawRule.name !== "string" ||
        !rawRule.name.trim() ||
        /[\0\r\n]/.test(rawRule.name) ||
        rawRule.name.trim().length > 200
      ) {
        errors.push(
          isEn
            ? `${prefix}.name must be a non-empty single-line string (<= 200 chars)`
            : `${prefix}.name 必须为非空单行字符串（<= 200 字符）`
        );
      } else {
        name = rawRule.name.trim();
      }
    }

    const event = typeof rawRule.event === "string" ? rawRule.event.trim() : "";
    if (!VALID_EVENTS.has(event)) {
      errors.push(
        isEn
          ? `${prefix}.event "${String(rawRule.event ?? "")}" is invalid (expected: ${HOOK_LIFECYCLE_EVENTS.join(", ")})`
          : `${prefix}.event "${String(rawRule.event ?? "")}" 非法，仅支持: ${HOOK_LIFECYCLE_EVENTS.join(", ")}`
      );
    }

    let enabled = true;
    if (rawRule.enabled !== undefined) {
      if (typeof rawRule.enabled !== "boolean") {
        errors.push(isEn ? `${prefix}.enabled must be a boolean` : `${prefix}.enabled 必须为布尔值`);
      } else {
        enabled = rawRule.enabled;
      }
    }

    let matcher = "*";
    if (rawRule.matcher !== undefined) {
      if (!isValidHookMatcher(rawRule.matcher)) {
        errors.push(
          isEn
            ? `${prefix}.matcher is invalid (use exact name, '*', or prefix 'foo*')`
            : `${prefix}.matcher 非法（仅支持精确名、* 或前缀 foo*）`
        );
      } else {
        matcher = rawRule.matcher.trim();
      }
    }

    let command = "";
    if (typeof rawRule.command !== "string" || !rawRule.command.trim() || /[\0\r\n]/.test(rawRule.command)) {
      errors.push(
        isEn
          ? `${prefix}.command cannot be empty or contain control characters`
          : `${prefix}.command 禁止为空，且不得包含 NUL 或换行符`
      );
    } else {
      command = rawRule.command.trim();
    }

    let args = [];
    if (rawRule.args !== undefined) {
      if (!Array.isArray(rawRule.args) || rawRule.args.some((item) => typeof item !== "string" || item.includes("\0"))) {
        errors.push(
          isEn
            ? `${prefix}.args must be a string array without NUL bytes`
            : `${prefix}.args 必须为不包含 NUL 字节的字符串数组`
        );
      } else {
        args = rawRule.args.map((item) => String(item));
      }
    }

    let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
    if (rawRule.timeoutMs !== undefined) {
      if (typeof rawRule.timeoutMs !== "number" || !Number.isFinite(rawRule.timeoutMs)) {
        errors.push(
          isEn
            ? `${prefix}.timeoutMs must be a finite number`
            : `${prefix}.timeoutMs 必须为有限数值（将被夹紧至 ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}ms）`
        );
      } else {
        timeoutMs = clampHookTimeout(rawRule.timeoutMs);
      }
    }

    let onFailure = "warn";
    if (rawRule.onFailure !== undefined) {
      if (typeof rawRule.onFailure !== "string" || !VALID_POLICIES.has(rawRule.onFailure)) {
        errors.push(
          isEn
            ? `${prefix}.onFailure must be ${HOOK_FAILURE_POLICIES.join(", ")}`
            : `${prefix}.onFailure "${String(rawRule.onFailure ?? "")}" 非法，仅支持: ${HOOK_FAILURE_POLICIES.join(", ")}`
        );
      } else {
        onFailure = rawRule.onFailure;
      }
    }

    let description = "";
    if (rawRule.description !== undefined) {
      if (typeof rawRule.description !== "string" || rawRule.description.includes("\0")) {
        errors.push(
          isEn
            ? `${prefix}.description must be a string without NUL bytes`
            : `${prefix}.description 必须为不含 NUL 字节的字符串`
        );
      } else {
        description = rawRule.description.trim();
      }
    }

    let scope = isValidHookRuleScope(options.defaultScope) ? options.defaultScope : undefined;
    if (rawRule.scope !== undefined) {
      if (typeof rawRule.scope !== "string" || !VALID_SCOPES.has(rawRule.scope)) {
        errors.push(
          isEn ? `${prefix}.scope must be 'project' or 'global'` : `${prefix}.scope 必须为 project 或 global`
        );
      } else {
        scope = rawRule.scope;
      }
    }

    if (errors.length === 0) {
      normalizedHooks.push({
        id: rawId,
        name: name || rawId,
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

/**
 * 校验并规范化单条 Hooks JSONL 执行日志记录，供桌面端与分析工具共享。
 * @param {unknown} rawRecord
 */
export function normalizeHookExecutionLogRecord(rawRecord) {
  if (!isPlainObject(rawRecord)) return null;
  const event = typeof rawRecord.event === "string" ? rawRecord.event : "";
  const status = typeof rawRecord.status === "string" ? rawRecord.status : "";
  if (
    !VALID_EVENTS.has(event) ||
    !VALID_LOG_STATUSES.has(status) ||
    typeof rawRecord.runId !== "string" ||
    typeof rawRecord.ruleId !== "string"
  ) {
    return null;
  }

  return {
    runId: rawRecord.runId,
    timestamp: typeof rawRecord.timestamp === "string" ? rawRecord.timestamp : "",
    event,
    ruleId: rawRecord.ruleId,
    ruleName: typeof rawRecord.ruleName === "string" ? rawRecord.ruleName : rawRecord.ruleId,
    matcher: typeof rawRecord.matcher === "string" ? rawRecord.matcher : "*",
    onFailure: VALID_POLICIES.has(rawRecord.onFailure) ? rawRecord.onFailure : "warn",
    ...(typeof rawRecord.target === "string" ? { target: rawRecord.target } : {}),
    ok: Boolean(rawRecord.ok),
    status,
    exitCode: typeof rawRecord.exitCode === "number" ? rawRecord.exitCode : null,
    ...(rawRecord.signal !== undefined
      ? { signal: rawRecord.signal ? String(rawRecord.signal) : null }
      : {}),
    timedOut: Boolean(rawRecord.timedOut),
    blocked: Boolean(rawRecord.blocked),
    durationMs:
      typeof rawRecord.durationMs === "number" && Number.isFinite(rawRecord.durationMs)
        ? Math.max(0, Math.round(rawRecord.durationMs))
        : 0,
    ...(typeof rawRecord.stdout === "string" ? { stdout: rawRecord.stdout } : {}),
    ...(typeof rawRecord.stderr === "string" ? { stderr: rawRecord.stderr } : {}),
    ...(typeof rawRecord.stdoutTruncated === "boolean"
      ? { stdoutTruncated: rawRecord.stdoutTruncated }
      : {}),
    ...(typeof rawRecord.stderrTruncated === "boolean"
      ? { stderrTruncated: rawRecord.stderrTruncated }
      : {}),
    ...(rawRecord.error !== undefined ? { error: rawRecord.error ? String(rawRecord.error) : null } : {}),
    ...(rawRecord.reason !== undefined ? { reason: rawRecord.reason ? String(rawRecord.reason) : null } : {})
  };
}
