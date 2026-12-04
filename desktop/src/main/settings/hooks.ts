import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  HookExecutionLogRecord,
  HookExecutionStatus,
  HookFailurePolicyId,
  HookLifecycleEventId,
  HookRuleRecord,
  HookRuleScope,
  HooksConfigData
} from "../../shared/protocol.js";
import { atomicWriteJsonFile } from "../desktop-extras.js";
import { importRepoModule, resolveRepoRoot } from "../paths.js";
import { defaultHooksConfigPath, sameNormalizedPath } from "./shared.js";

/* -------------------------------------------------------------------------- */
/* Hooks Schema Protocol Bridge (~/.equaxis/hooks.json) & Execution Logs     */
/* -------------------------------------------------------------------------- */

const HOOKS_SCHEMA_PROTOCOL_REL = ["packages", "protocol", "hooks-schema.mjs"] as const;

interface HooksSchemaProtocolModule {
  HOOKS_CONFIG_SCHEMA_VERSION?: number;
  HOOK_LIFECYCLE_EVENTS?: readonly HookLifecycleEventId[];
  HOOK_FAILURE_POLICIES?: readonly HookFailurePolicyId[];
  HOOK_RULE_SCOPES?: readonly HookRuleScope[];
  HOOK_EXECUTION_STATUSES?: readonly HookExecutionStatus[];
  validateHooksConfig: (
    rawConfig: unknown,
    options?: {
      throwOnError?: boolean;
      source?: string;
      defaultScope?: HookRuleScope;
      locale?: "zh" | "en";
    }
  ) => {
    ok: boolean;
    valid: boolean;
    errors: string[];
    config: { version: number; hooks: HookRuleRecord[] } | null;
  };
  normalizeHookExecutionLogRecord?: (rawRecord: unknown) => HookExecutionLogRecord | null;
}

const hooksSchemaProtocolCache = new Map<string, HooksSchemaProtocolModule>();

function resolveEffectiveHooksRepoRoot(explicitRepoRoot?: string): string | null {
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }
  const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
  if (envRoot) {
    // 显式指定 EQUAXIS_REPO_ROOT 但路径不存在时，禁止回退向上查找源码仓，确保脱离根仓兜底可验证
    const resolved = path.resolve(envRoot);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const resolved = resolveRepoRoot();
  return resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
}

function resolveHooksSchemaProtocolFilePath(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  const repoRoot = resolveEffectiveHooksRepoRoot(explicitRepoRoot);
  if (!repoRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(repoRoot, ...HOOKS_SCHEMA_PROTOCOL_REL);
  if (!fs.existsSync(modulePath)) {
    return { repoRoot, modulePath: null };
  }
  return { repoRoot, modulePath };
}

function isValidHooksSchemaProtocolModule(
  mod: Partial<HooksSchemaProtocolModule> | null | undefined
): mod is HooksSchemaProtocolModule {
  return Boolean(mod && typeof mod.validateHooksConfig === "function");
}

function tryLoadHooksSchemaProtocolSync(
  explicitRepoRoot?: string
): HooksSchemaProtocolModule | null {
  const { repoRoot, modulePath } = resolveHooksSchemaProtocolFilePath(explicitRepoRoot);
  if (!repoRoot || !modulePath) {
    return null;
  }
  const cached = hooksSchemaProtocolCache.get(repoRoot);
  if (cached) {
    return cached;
  }
  try {
    const baseUrl =
      typeof import.meta?.url === "string" && import.meta.url
        ? import.meta.url
        : pathToFileURL(process.argv[1] || process.cwd()).href;
    const req = createRequire(baseUrl);
    const loaded = req(modulePath) as Partial<HooksSchemaProtocolModule> | null;
    if (isValidHooksSchemaProtocolModule(loaded)) {
      hooksSchemaProtocolCache.set(repoRoot, loaded);
      return loaded;
    }
  } catch {
    // 脱离根仓或运行环境不支持同步加载 ESM 时安全回退本地兜底校验
  }
  return null;
}

/**
 * 异步预热 `packages/protocol/hooks-schema.mjs` 单一事实源并写入同步校验缓存。
 * 脱离根仓打包态无法加载时返回 `false`，由本地兜底逻辑无缝接管。
 */
export async function preloadHooksSchemaProtocol(repoRoot?: string): Promise<boolean> {
  const { repoRoot: effectiveRoot, modulePath } = resolveHooksSchemaProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  if (hooksSchemaProtocolCache.has(effectiveRoot)) {
    return true;
  }
  try {
    const loaded = await importRepoModule<Partial<HooksSchemaProtocolModule>>(
      "packages/protocol/hooks-schema.mjs",
      effectiveRoot
    );
    if (isValidHooksSchemaProtocolModule(loaded)) {
      hooksSchemaProtocolCache.set(effectiveRoot, loaded);
      return true;
    }
  } catch {
    // 脱离根仓时忽略异常，回退本地兜底实现
  }
  return false;
}

/**
 * 只读检查当前有效工作区是否已命中并缓存 `packages/protocol/hooks-schema.mjs`。
 */
export function isHooksSchemaProtocolLoaded(repoRoot?: string): boolean {
  const { repoRoot: effectiveRoot, modulePath } = resolveHooksSchemaProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  return hooksSchemaProtocolCache.has(effectiveRoot);
}

/**
 * 返回当前 Hooks Schema 校验命中的来源标识（`"packages/protocol/hooks-schema.mjs"` 或 `"fallback"`）。
 */
export function getHooksSchemaProtocolSource(
  repoRoot?: string
): "packages/protocol/hooks-schema.mjs" | "fallback" {
  return isHooksSchemaProtocolLoaded(repoRoot)
    ? "packages/protocol/hooks-schema.mjs"
    : "fallback";
}

/**
 * 返回 Hooks Schema 单一事实源诊断详情，便于互操作与脱离根仓兜底测试校验。
 */
export function getHooksSchemaProtocolDiagnostics(repoRoot?: string): {
  loaded: boolean;
  source: "packages/protocol/hooks-schema.mjs" | "fallback";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveHooksSchemaProtocolFilePath(repoRoot);
  const loaded = Boolean(
    effectiveRoot && modulePath && hooksSchemaProtocolCache.has(effectiveRoot)
  );
  return {
    loaded,
    source: loaded ? "packages/protocol/hooks-schema.mjs" : "fallback",
    repoRoot: effectiveRoot,
    modulePath
  };
}

const HOOK_EVENTS_SET = new Set<HookLifecycleEventId>([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SessionShutdown"
]);
const HOOK_POLICIES_SET = new Set<HookFailurePolicyId>(["block", "warn", "ignore"]);
const HOOK_SCOPES_SET = new Set<HookRuleScope>(["project", "global"]);
const HOOK_LOG_STATUS_SET = new Set<HookExecutionStatus>([
  "ok",
  "blocked",
  "warn",
  "error",
  "timeout"
]);
const HOOK_ALLOWED_ROOT_KEYS = new Set(["version", "schemaVersion", "hooks"]);
const HOOK_ALLOWED_RULE_KEYS = new Set([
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
const HOOK_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isValidHookMatcherLocal(rawMatcher: unknown): boolean {
  if (typeof rawMatcher !== "string") return false;
  if (/[\0\r\n]/.test(rawMatcher)) return false;
  const trimmed = rawMatcher.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed === "*") return true;
  const starIdx = trimmed.indexOf("*");
  if (starIdx === -1) return true;
  return starIdx === trimmed.length - 1 && starIdx > 0;
}

function clampHookTimeoutLocal(rawTimeoutMs: unknown): number {
  if (rawTimeoutMs === undefined || rawTimeoutMs === null) return 5000;
  const num = Number(rawTimeoutMs);
  if (!Number.isFinite(num)) return 5000;
  return Math.min(60_000, Math.max(500, Math.trunc(num)));
}

/**
 * 打包态脱离根仓时的 Hooks 配置本地安全兜底校验（与 `#protocol/hooks-schema` 保持同等规则）。
 */
function validateHooksConfigDocumentFallback(
  rawConfig: unknown,
  options: { throwOnError?: boolean; source?: string; defaultScope?: HookRuleScope } = {}
): { ok: boolean; errors: string[]; hooks: HookRuleRecord[] } {
  const errors: string[] = [];
  const sourceLabel = options.source ? ` (${options.source})` : "";

  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    const msg = `Hooks config root must be a JSON object${sourceLabel}`;
    if (options.throwOnError) throw new Error(msg);
    return { ok: false, errors: [msg], hooks: [] };
  }

  const root = rawConfig as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    if (!HOOK_ALLOWED_ROOT_KEYS.has(key)) {
      errors.push(`Hooks config contains unknown root key "${key}"${sourceLabel}`);
    }
  }
  if (root.version !== undefined && root.version !== 1) {
    errors.push(`Hooks config version must be 1${sourceLabel}`);
  }
  if (root.schemaVersion !== undefined && root.schemaVersion !== 1) {
    errors.push(`Hooks config schemaVersion must be 1${sourceLabel}`);
  }
  if (!Array.isArray(root.hooks)) {
    errors.push(`Hooks config missing valid hooks array${sourceLabel}`);
    if (options.throwOnError) throw new Error(errors.join("; "));
    return { ok: false, errors, hooks: [] };
  }
  if (root.hooks.length > 200) {
    errors.push(`Hooks config exceeds maximum 200 rules${sourceLabel}`);
  }

  const normalized: HookRuleRecord[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < root.hooks.length; i += 1) {
    const item = root.hooks[i];
    const prefix = `hooks[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${prefix} must be a JSON object`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!HOOK_ALLOWED_RULE_KEYS.has(key)) {
        errors.push(`${prefix} contains unsupported field "${key}"`);
      }
    }

    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id.includes("..") || !HOOK_SAFE_ID_RE.test(id)) {
      errors.push(`${prefix}.id must be a valid identifier (alphanumeric/._- without '..')`);
    } else if (seenIds.has(id)) {
      errors.push(`${prefix}.id "${id}" is duplicated`);
    } else {
      seenIds.add(id);
    }

    let name = id;
    if (rec.name !== undefined) {
      if (
        typeof rec.name !== "string" ||
        !rec.name.trim() ||
        /[\0\r\n]/.test(rec.name) ||
        rec.name.trim().length > 200
      ) {
        errors.push(`${prefix}.name must be a non-empty single-line string (<= 200 chars)`);
      } else {
        name = rec.name.trim();
      }
    }

    const event = typeof rec.event === "string" ? rec.event.trim() : "";
    if (!HOOK_EVENTS_SET.has(event as HookLifecycleEventId)) {
      errors.push(`${prefix}.event "${String(rec.event ?? "")}" is invalid`);
    }

    let enabled = true;
    if (rec.enabled !== undefined) {
      if (typeof rec.enabled !== "boolean") {
        errors.push(`${prefix}.enabled must be a boolean`);
      } else {
        enabled = rec.enabled;
      }
    }

    let matcher = "*";
    if (rec.matcher !== undefined) {
      if (!isValidHookMatcherLocal(rec.matcher)) {
        errors.push(`${prefix}.matcher is invalid (use exact name, '*', or prefix 'foo*')`);
      } else {
        matcher = (rec.matcher as string).trim();
      }
    }

    let command = "";
    if (typeof rec.command !== "string" || !rec.command.trim() || /[\0\r\n]/.test(rec.command)) {
      errors.push(`${prefix}.command cannot be empty or contain control characters`);
    } else {
      command = rec.command.trim();
    }

    let args: string[] = [];
    if (rec.args !== undefined) {
      if (
        !Array.isArray(rec.args) ||
        rec.args.some((a) => typeof a !== "string" || a.includes("\0"))
      ) {
        errors.push(`${prefix}.args must be a string array without NUL bytes`);
      } else {
        args = rec.args.map(String);
      }
    }

    let timeoutMs = 5000;
    if (rec.timeoutMs !== undefined) {
      if (typeof rec.timeoutMs !== "number" || !Number.isFinite(rec.timeoutMs)) {
        errors.push(`${prefix}.timeoutMs must be a finite number`);
      } else {
        timeoutMs = clampHookTimeoutLocal(rec.timeoutMs);
      }
    }

    let onFailure: HookFailurePolicyId = "warn";
    if (rec.onFailure !== undefined) {
      if (
        typeof rec.onFailure !== "string" ||
        !HOOK_POLICIES_SET.has(rec.onFailure as HookFailurePolicyId)
      ) {
        errors.push(`${prefix}.onFailure must be block, warn, or ignore`);
      } else {
        onFailure = rec.onFailure as HookFailurePolicyId;
      }
    }

    let description = "";
    if (rec.description !== undefined) {
      if (typeof rec.description !== "string" || rec.description.includes("\0")) {
        errors.push(`${prefix}.description must be a string without NUL bytes`);
      } else {
        description = rec.description.trim();
      }
    }

    let scope: HookRuleScope | undefined = options.defaultScope;
    if (rec.scope !== undefined) {
      if (typeof rec.scope !== "string" || !HOOK_SCOPES_SET.has(rec.scope as HookRuleScope)) {
        errors.push(`${prefix}.scope must be 'project' or 'global'`);
      } else {
        scope = rec.scope as HookRuleScope;
      }
    }

    if (errors.length === 0) {
      normalized.push({
        id,
        name: name || id,
        event: event as HookLifecycleEventId,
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
    return { ok: false, errors, hooks: [] };
  }

  return { ok: true, errors: [], hooks: normalized };
}

/**
 * 校验并规范化 Hooks 配置文档（优先命中 `packages/protocol/hooks-schema.mjs` 单一事实源，
 * 并在脱离根仓打包态无法加载时自动启用本地安全兜底；保持同步签名完全兼容）。
 */
export function validateHooksConfigDocument(
  rawConfig: unknown,
  options: { throwOnError?: boolean; source?: string; defaultScope?: HookRuleScope } = {}
): { ok: boolean; errors: string[]; hooks: HookRuleRecord[] } {
  const proto = tryLoadHooksSchemaProtocolSync();
  if (proto) {
    const res = proto.validateHooksConfig(rawConfig, {
      throwOnError: options.throwOnError,
      source: options.source,
      defaultScope: options.defaultScope,
      locale: "en"
    });
    return {
      ok: Boolean(res.ok),
      errors: Array.isArray(res.errors) ? res.errors : [],
      hooks: res.config?.hooks ?? []
    };
  }
  return validateHooksConfigDocumentFallback(rawConfig, options);
}

function readHooksFileSafe(
  filePath: string,
  defaultScope: HookRuleScope
): { hooks: HookRuleRecord[]; error?: string } {
  if (!fs.existsSync(filePath)) {
    return { hooks: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const checked = validateHooksConfigDocument(parsed, {
      source: filePath,
      defaultScope
    });
    if (!checked.ok) {
      return { hooks: [], error: checked.errors.join("; ") };
    }
    return { hooks: checked.hooks };
  } catch (err) {
    return {
      hooks: [],
      error: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function readRecentHooksLogSafe(logPath: string, limit: number = 200): HookExecutionLogRecord[] {
  if (!logPath || !fs.existsSync(logPath)) return [];
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size === 0) return [];
    const maxBytes = 2 * 1024 * 1024;
    let rawText = "";
    if (stat.size <= maxBytes) {
      rawText = fs.readFileSync(logPath, "utf8");
    } else {
      const fd = fs.openSync(logPath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        const raw = buf.toString("utf8");
        const firstNewline = raw.indexOf("\n");
        rawText = firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw;
      } finally {
        fs.closeSync(fd);
      }
    }

    const proto = tryLoadHooksSchemaProtocolSync();
    const lines = rawText.split(/\r?\n/);
    const entries: HookExecutionLogRecord[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as Record<string, unknown>;
        if (!rec || typeof rec !== "object") continue;
        if (proto && typeof proto.normalizeHookExecutionLogRecord === "function") {
          const normalized = proto.normalizeHookExecutionLogRecord(rec);
          if (normalized) {
            entries.push(normalized);
          }
          continue;
        }
        const event = typeof rec.event === "string" ? rec.event : "";
        const status = typeof rec.status === "string" ? rec.status : "";
        if (
          !HOOK_EVENTS_SET.has(event as HookLifecycleEventId) ||
          !HOOK_LOG_STATUS_SET.has(status as HookExecutionStatus) ||
          typeof rec.runId !== "string" ||
          typeof rec.ruleId !== "string"
        ) {
          continue;
        }
        entries.push({
          runId: rec.runId,
          timestamp: typeof rec.timestamp === "string" ? rec.timestamp : "",
          event: event as HookLifecycleEventId,
          ruleId: rec.ruleId,
          ruleName: typeof rec.ruleName === "string" ? rec.ruleName : rec.ruleId,
          matcher: typeof rec.matcher === "string" ? rec.matcher : "*",
          onFailure: HOOK_POLICIES_SET.has(rec.onFailure as HookFailurePolicyId)
            ? (rec.onFailure as HookFailurePolicyId)
            : "warn",
          ...(typeof rec.target === "string" ? { target: rec.target } : {}),
          ok: Boolean(rec.ok),
          status: status as HookExecutionStatus,
          exitCode: typeof rec.exitCode === "number" ? rec.exitCode : null,
          ...(rec.signal !== undefined ? { signal: rec.signal ? String(rec.signal) : null } : {}),
          timedOut: Boolean(rec.timedOut),
          blocked: Boolean(rec.blocked),
          durationMs:
            typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs)
              ? Math.max(0, Math.round(rec.durationMs))
              : 0,
          ...(typeof rec.stdout === "string" ? { stdout: rec.stdout } : {}),
          ...(typeof rec.stderr === "string" ? { stderr: rec.stderr } : {}),
          ...(typeof rec.stdoutTruncated === "boolean"
            ? { stdoutTruncated: rec.stdoutTruncated }
            : {}),
          ...(typeof rec.stderrTruncated === "boolean"
            ? { stderrTruncated: rec.stderrTruncated }
            : {}),
          ...(rec.error !== undefined ? { error: rec.error ? String(rec.error) : null } : {}),
          ...(rec.reason !== undefined ? { reason: rec.reason ? String(rec.reason) : null } : {})
        });
      } catch {
        // 忽略单条损坏的日志行
      }
    }
    return entries.slice(-limit);
  } catch {
    return [];
  }
}

/** 读取全局与项目级 Hooks 配置规则及近期执行审计日志。 */
export function readDesktopHooksConfig(
  cwd: string,
  options: {
    globalHooksFile?: string;
    projectHooksFile?: string;
    logFile?: string;
  } = {}
): HooksConfigData {
  const resolvedCwd = path.resolve(cwd);
  const globalConfigPath = path.resolve(options.globalHooksFile ?? defaultHooksConfigPath());
  const projectConfigPath = path.resolve(
    options.projectHooksFile ?? path.join(resolvedCwd, ".pi", "hooks.json")
  );
  const logPath = path.resolve(
    options.logFile ?? path.join(resolvedCwd, ".pi", "runtime", "hooks-log.jsonl")
  );

  const globalRes = readHooksFileSafe(globalConfigPath, "global");
  const projectRes = sameNormalizedPath(globalConfigPath, projectConfigPath)
    ? { hooks: [] }
    : readHooksFileSafe(projectConfigPath, "project");

  const errors = [globalRes.error, projectRes.error].filter(Boolean);
  const logs = readRecentHooksLogSafe(logPath);

  return {
    version: 1,
    globalConfigPath,
    projectConfigPath,
    logPath,
    hooks: globalRes.hooks,
    projectHooks: projectRes.hooks,
    logs,
    ...(errors.length > 0 ? { validationError: errors.join(" | ") } : {})
  };
}

/** 校验并原子保存指定作用域（`global` 或 `project`）的 Hooks 规则配置。 */
export function saveDesktopHooksConfig(
  cwd: string,
  hooks: HookRuleRecord[],
  options: {
    scope?: HookRuleScope;
    globalHooksFile?: string;
    projectHooksFile?: string;
    logFile?: string;
  } = {}
): HooksConfigData {
  const resolvedCwd = path.resolve(cwd);
  const scope: HookRuleScope = options.scope === "project" ? "project" : "global";
  const globalConfigPath = path.resolve(options.globalHooksFile ?? defaultHooksConfigPath());
  const projectConfigPath = path.resolve(
    options.projectHooksFile ?? path.join(resolvedCwd, ".pi", "hooks.json")
  );
  const targetPath = scope === "project" ? projectConfigPath : globalConfigPath;

  const checked = validateHooksConfigDocument(
    { version: 1, hooks },
    { throwOnError: true, source: targetPath, defaultScope: scope }
  );

  const persistedHooks = checked.hooks.map(({ scope: _scope, ...rest }) => rest);
  atomicWriteJsonFile(targetPath, {
    version: 1,
    hooks: persistedHooks
  });

  return readDesktopHooksConfig(resolvedCwd, {
    globalHooksFile: globalConfigPath,
    projectHooksFile: projectConfigPath,
    logFile: options.logFile
  });
}
