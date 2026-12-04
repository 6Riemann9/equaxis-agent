/**
 * Hooks 五大生命周期编排模型与导入导出校验（纯 TypeScript，零 DOM / Node / React 依赖）。
 */

export const HOOK_LIFECYCLE_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SessionShutdown"
] as const;

export type HookLifecycleEvent = (typeof HOOK_LIFECYCLE_EVENTS)[number];

export const HOOK_FAILURE_POLICIES = ["block", "warn", "ignore"] as const;

export type HookFailurePolicy = (typeof HOOK_FAILURE_POLICIES)[number];

export type HookScope = "project" | "global";

export type HookRuleStatus = "ok" | "blocked" | "warn" | "error" | "timeout";

export const HOOKS_CONFIG_SCHEMA_VERSION = 1;
export const MIN_HOOK_TIMEOUT_MS = 500;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

export interface HookRule {
  id: string;
  name: string;
  event: HookLifecycleEvent;
  enabled: boolean;
  matcher: string;
  command: string;
  args: string[];
  timeoutMs: number;
  onFailure: HookFailurePolicy;
  description?: string;
  scope?: HookScope;
}

export interface HooksConfigDocument {
  version: 1;
  hooks: HookRule[];
}

export interface HookExecutionLogEntry {
  runId: string;
  timestamp: string;
  event: HookLifecycleEvent;
  ruleId: string;
  ruleName: string;
  matcher: string;
  onFailure: HookFailurePolicy;
  target?: string;
  ok: boolean;
  status: HookRuleStatus;
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
  blocked: boolean;
  durationMs: number;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  error?: string | null;
  reason?: string | null;
}

export interface HookFormDraft {
  id?: string;
  name: string;
  event: HookLifecycleEvent;
  enabled: boolean;
  matcher: string;
  command: string;
  args?: string[];
  argsText?: string;
  timeoutMs: number | string;
  onFailure: HookFailurePolicy;
  description?: string;
  scope?: HookScope;
}

export interface HookValidationResult {
  ok: boolean;
  errors: string[];
  fieldErrors: Partial<Record<string, string>>;
}

export interface HookLogSummary {
  total: number;
  ok: number;
  blocked: number;
  warn: number;
  error: number;
  timeout: number;
}

export interface HookLifecycleMeta {
  event: HookLifecycleEvent;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  canBlock: boolean;
  matcherHint: string;
}

export const HOOK_LIFECYCLE_META: Record<HookLifecycleEvent, HookLifecycleMeta> = {
  SessionStart: {
    event: "SessionStart",
    labelZh: "会话启动",
    labelEn: "Session Start",
    descZh: "会话创建或恢复时触发，用于环境检查与上下文预热。",
    descEn: "Triggered when a session starts or resumes for preflight checks.",
    canBlock: false,
    matcherHint: "*"
  },
  UserPromptSubmit: {
    event: "UserPromptSubmit",
    labelZh: "提示提交",
    labelEn: "Prompt Submit",
    descZh: "用户提交消息前触发，可进行提示词审计或元数据注入。",
    descEn: "Triggered before prompt dispatch for prompt auditing or telemetry.",
    canBlock: false,
    matcherHint: "*"
  },
  PreToolUse: {
    event: "PreToolUse",
    labelZh: "工具执行前",
    labelEn: "Pre Tool Use",
    descZh: "调用工具前触发；onFailure=block 时非零退出或超时将直接阻断执行。",
    descEn: "Runs before tool execution; non-zero exit or timeout blocks when onFailure=block.",
    canBlock: true,
    matcherHint: "bash / mcp__*"
  },
  PostToolUse: {
    event: "PostToolUse",
    labelZh: "工具执行后",
    labelEn: "Post Tool Use",
    descZh: "工具返回后触发，适用于格式化、构建校验或审计落盘。",
    descEn: "Runs after tool completion for formatting, lint checks, or audit logs.",
    canBlock: false,
    matcherHint: "write / edit / *"
  },
  SessionShutdown: {
    event: "SessionShutdown",
    labelZh: "会话关闭",
    labelEn: "Session Shutdown",
    descZh: "会话结束或退出前触发，用于资源清理与收尾同步。",
    descEn: "Runs when a session shuts down for cleanup and state finalization.",
    canBlock: false,
    matcherHint: "*"
  }
};

export const HOOK_STARTER_PRESETS: ReadonlyArray<{
  key: string;
  labelZh: string;
  labelEn: string;
  rule: Omit<HookRule, "id">;
}> = [
  {
    key: "pre-bash-audit",
    labelZh: "PreToolUse · Bash 命令守卫",
    labelEn: "PreToolUse · Bash Guard",
    rule: {
      name: "Bash Command Guard",
      event: "PreToolUse",
      enabled: true,
      matcher: "bash",
      command: "node",
      args: [".pi/hooks/bash-guard.mjs"],
      timeoutMs: 3000,
      onFailure: "block",
      description: "Validate shell tool invocations before execution"
    }
  },
  {
    key: "post-write-lint",
    labelZh: "PostToolUse · 写入后静态校验",
    labelEn: "PostToolUse · Post-Write Check",
    rule: {
      name: "Post-Write Check",
      event: "PostToolUse",
      enabled: true,
      matcher: "write",
      command: "node",
      args: [".pi/hooks/post-write-check.mjs"],
      timeoutMs: 5000,
      onFailure: "warn",
      description: "Run lightweight verification after workspace file writes"
    }
  },
  {
    key: "session-start-env",
    labelZh: "SessionStart · 会话环境体检",
    labelEn: "SessionStart · Env Preflight",
    rule: {
      name: "Session Preflight",
      event: "SessionStart",
      enabled: true,
      matcher: "*",
      command: "node",
      args: [".pi/hooks/session-preflight.mjs"],
      timeoutMs: 2000,
      onFailure: "warn",
      description: "Verify workspace toolchain readiness at session start"
    }
  }
];

const VALID_EVENT_SET = new Set<string>(HOOK_LIFECYCLE_EVENTS);
const VALID_POLICY_SET = new Set<string>(HOOK_FAILURE_POLICIES);
const VALID_SCOPE_SET = new Set<string>(["project", "global"]);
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 将超时期限夹紧至 `[500, 60000]` 毫秒范围内。
 */
export function clampHookTimeout(rawTimeoutMs: unknown): number {
  if (rawTimeoutMs === undefined || rawTimeoutMs === null || rawTimeoutMs === "") {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  const num = Number(rawTimeoutMs);
  if (!Number.isFinite(num)) {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, Math.trunc(num)));
}

/**
 * 校验 matcher 规则语法：精确名称、全通配 `*` 或前缀通配 `foo*`。
 */
export function isValidHookMatcher(rawMatcher: unknown): boolean {
  if (typeof rawMatcher !== "string") return false;
  if (/[\0\r\n]/.test(rawMatcher)) return false;
  const trimmed = rawMatcher.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed === "*") return true;
  const starIdx = trimmed.indexOf("*");
  if (starIdx === -1) return true;
  return starIdx === trimmed.length - 1 && starIdx > 0;
}

/**
 * 判断目标名称是否命中 Hook matcher 模式。
 */
export function matchHookPattern(matcher: string, target: string): boolean {
  const cleanMatcher = typeof matcher === "string" ? matcher.trim() : "";
  if (!cleanMatcher) return false;
  if (cleanMatcher === "*") return true;
  const cleanTarget = typeof target === "string" ? target.trim() : "";
  if (!cleanTarget) return false;
  if (cleanMatcher.endsWith("*")) {
    return cleanTarget.startsWith(cleanMatcher.slice(0, -1));
  }
  return cleanTarget === cleanMatcher;
}

/**
 * 将参数输入框文本安全拆分为参数数组（支持引号与 JSON 数组格式，保留 Windows 反斜杠路径）。
 */
export function parseArgsText(
  argsText: string,
  locale: "zh" | "en" = "zh"
): { ok: true; args: string[] } | { ok: false; error: string } {
  const raw = typeof argsText === "string" ? argsText : "";
  if (raw.includes("\0")) {
    return {
      ok: false,
      error: locale === "zh" ? "参数不得包含 NUL 空字节" : "Arguments must not contain NUL bytes"
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, args: [] };
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string" && !item.includes("\0"))) {
        return { ok: true, args: parsed };
      }
    } catch {
      // 非 JSON 数组时继续按命令行参数语法分词
    }
  }

  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && i + 1 < raw.length && (raw[i + 1] === quote || raw[i + 1] === "\\")) {
        current += raw[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return {
      ok: false,
      error: locale === "zh" ? "参数存在未闭合的引号" : "Unclosed quote in arguments"
    };
  }
  if (inToken) {
    args.push(current);
  }
  return { ok: true, args };
}

/**
 * 将参数数组格式化为可编辑的命令行参数文本。
 */
export function formatArgsText(args: readonly string[]): string {
  if (!Array.isArray(args) || args.length === 0) return "";
  return args
    .map((arg) => {
      const str = String(arg);
      if (str === "" || /[\s"']/.test(str)) {
        return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return str;
    })
    .join(" ");
}

/**
 * 根据规则名称生成唯一的合法 Hook ID。
 */
export function slugifyHookId(name: string, existingIds: readonly string[] = []): string {
  const existing = new Set(existingIds);
  const rawBase = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-.]+$/g, "")
    .slice(0, 64);
  const base = rawBase && SAFE_RULE_ID_RE.test(rawBase) ? rawBase : "hook-rule";
  if (!existing.has(base)) return base;
  let seq = 2;
  while (existing.has(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

/**
 * 创建空白 Hook 表单草稿。
 */
export function createEmptyHookDraft(event: HookLifecycleEvent = "PreToolUse"): HookFormDraft {
  return {
    id: "",
    name: "",
    event,
    enabled: true,
    matcher: event === "PreToolUse" || event === "PostToolUse" ? "bash" : "*",
    command: "node",
    argsText: "",
    timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
    onFailure: event === "PreToolUse" ? "block" : "warn",
    description: ""
  };
}

/**
 * 将已有 HookRule 转换为表单草稿对象。
 */
export function ruleToHookDraft(rule: HookRule): HookFormDraft {
  return {
    id: rule.id,
    name: rule.name,
    event: rule.event,
    enabled: rule.enabled,
    matcher: rule.matcher,
    command: rule.command,
    argsText: formatArgsText(rule.args),
    timeoutMs: rule.timeoutMs,
    onFailure: rule.onFailure,
    description: rule.description ?? "",
    scope: rule.scope
  };
}

export type HookRuleInput = HookFormDraft | (Partial<HookRule> & { argsText?: string });

/**
 * 校验单条 Hook 规则表单或配置输入。
 */
export function validateHookRuleInput(
  input: HookRuleInput,
  options: {
    existingIds?: readonly string[];
    editingId?: string;
    locale?: "zh" | "en";
    requireId?: boolean;
  } = {}
): HookValidationResult {
  const locale = options.locale ?? "zh";
  const isZh = locale === "zh";
  const errors: string[] = [];
  const fieldErrors: Partial<Record<string, string>> = {};

  const existingSet = new Set(
    (options.existingIds ?? []).filter((id) => id !== options.editingId)
  );

  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (rawId) {
    if (rawId.includes("..") || !SAFE_RULE_ID_RE.test(rawId)) {
      const msg = isZh
        ? "规则 ID 仅允许字母、数字、._-，且禁止 .. 与空白"
        : "Rule ID may only contain letters, digits, ._- without '..' or spaces";
      fieldErrors.id = msg;
      errors.push(msg);
    } else if (existingSet.has(rawId)) {
      const msg = isZh ? `规则 ID "${rawId}" 已存在` : `Rule ID "${rawId}" already exists`;
      fieldErrors.id = msg;
      errors.push(msg);
    }
  } else if (options.requireId) {
    const msg = isZh ? "规则 ID 不能为空" : "Rule ID is required";
    fieldErrors.id = msg;
    errors.push(msg);
  }

  const rawName = typeof input.name === "string" ? input.name.trim() : "";
  if (!rawName || /[\0\r\n]/.test(String(input.name ?? "")) || rawName.length > 200) {
    const msg = isZh ? "请填写规则名称（1-200 字符，单行）" : "Rule name is required (1-200 single-line chars)";
    fieldErrors.name = msg;
    errors.push(msg);
  }

  const event = typeof input.event === "string" ? input.event.trim() : "";
  if (!VALID_EVENT_SET.has(event)) {
    const msg = isZh ? "请选择有效的生命周期事件" : "Invalid hook lifecycle event";
    fieldErrors.event = msg;
    errors.push(msg);
  }

  const matcher = typeof input.matcher === "string" ? input.matcher.trim() : "";
  if (!isValidHookMatcher(matcher)) {
    const msg = isZh
      ? "Matcher 仅支持精确名、通配符 * 或前缀 foo*"
      : "Matcher must be an exact name, '*', or prefix 'foo*'";
    fieldErrors.matcher = msg;
    errors.push(msg);
  }

  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command || /[\0\r\n]/.test(String(input.command ?? ""))) {
    const msg = isZh ? "执行命令禁止为空，且不得含控制换行" : "Command cannot be empty or contain newlines";
    fieldErrors.command = msg;
    errors.push(msg);
  }

  if (input.args !== undefined) {
    if (!Array.isArray(input.args) || input.args.some((a) => typeof a !== "string" || a.includes("\0"))) {
      const msg = isZh ? "args 必须为不含 NUL 字节的字符串数组" : "args must be a string array without NUL bytes";
      fieldErrors.argsText = msg;
      errors.push(msg);
    }
  } else if (input.argsText !== undefined) {
    const parsedArgs = parseArgsText(input.argsText, locale);
    if (!parsedArgs.ok) {
      fieldErrors.argsText = parsedArgs.error;
      errors.push(parsedArgs.error);
    }
  }

  const rawTimeout = input.timeoutMs;
  if (rawTimeout !== undefined && rawTimeout !== "") {
    const num = typeof rawTimeout === "number" ? rawTimeout : Number(String(rawTimeout).trim());
    if (!Number.isFinite(num)) {
      const msg = isZh
        ? `超时时间必须为数字（系统将夹紧至 ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}ms）`
        : `Timeout must be a finite number (clamped to ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}ms)`;
      fieldErrors.timeoutMs = msg;
      errors.push(msg);
    }
  }

  if (!VALID_POLICY_SET.has(String(input.onFailure ?? ""))) {
    const msg = isZh ? "失败策略仅支持 block / warn / ignore" : "onFailure must be block, warn, or ignore";
    fieldErrors.onFailure = msg;
    errors.push(msg);
  }

  if (typeof input.enabled !== "boolean") {
    const msg = isZh ? "enabled 必须为布尔值" : "enabled must be a boolean";
    fieldErrors.enabled = msg;
    errors.push(msg);
  }

  if (input.description !== undefined && (typeof input.description !== "string" || input.description.includes("\0"))) {
    const msg = isZh ? "描述文本不得包含 NUL 字节" : "Description must not contain NUL bytes";
    fieldErrors.description = msg;
    errors.push(msg);
  }

  return {
    ok: errors.length === 0,
    errors,
    fieldErrors
  };
}

function buildNormalizedRuleFromDraft(
  draft: HookRuleInput,
  existingIds: readonly string[],
  locale: "zh" | "en",
  fallbackId?: string
): HookRule {
  const name = String(draft.name ?? "").trim();
  const rawId = typeof draft.id === "string" && draft.id.trim()
    ? draft.id.trim()
    : fallbackId || slugifyHookId(name, existingIds);

  let args: string[] = [];
  if (Array.isArray(draft.args)) {
    args = draft.args.map((a) => String(a));
  } else if (typeof draft.argsText === "string") {
    const parsed = parseArgsText(draft.argsText, locale);
    args = parsed.ok ? parsed.args : [];
  }

  const desc = typeof draft.description === "string" ? draft.description.trim() : "";
  const scope = draft.scope && VALID_SCOPE_SET.has(draft.scope) ? draft.scope : undefined;

  return {
    id: rawId,
    name: name || rawId,
    event: draft.event as HookLifecycleEvent,
    enabled: Boolean(draft.enabled),
    matcher: String(draft.matcher ?? "*").trim() || "*",
    command: String(draft.command ?? "").trim(),
    args,
    timeoutMs: clampHookTimeout(draft.timeoutMs),
    onFailure: draft.onFailure as HookFailurePolicy,
    ...(desc ? { description: desc } : {}),
    ...(scope ? { scope } : {})
  };
}

/**
 * 按五大生命周期将 Hook 规则分桶排序。
 */
export function groupHooksByLifecycle(
  rules: readonly HookRule[]
): Record<HookLifecycleEvent, HookRule[]> {
  const grouped: Record<HookLifecycleEvent, HookRule[]> = {
    SessionStart: [],
    UserPromptSubmit: [],
    PreToolUse: [],
    PostToolUse: [],
    SessionShutdown: []
  };
  for (const rule of rules) {
    if (VALID_EVENT_SET.has(rule.event)) {
      grouped[rule.event].push(rule);
    }
  }
  return grouped;
}

/**
 * 统计各生命周期及全局规则数量。
 */
export function countHooksByLifecycle(
  rules: readonly HookRule[]
): Record<HookLifecycleEvent | "all", number> {
  const counts: Record<HookLifecycleEvent | "all", number> = {
    all: rules.length,
    SessionStart: 0,
    UserPromptSubmit: 0,
    PreToolUse: 0,
    PostToolUse: 0,
    SessionShutdown: 0
  };
  for (const rule of rules) {
    if (VALID_EVENT_SET.has(rule.event)) {
      counts[rule.event] += 1;
    }
  }
  return counts;
}

/**
 * 按生命周期标签、关键词与启用状态过滤规则列表。
 */
export function filterHooks(
  rules: readonly HookRule[],
  filter: {
    event?: HookLifecycleEvent | "all";
    query?: string;
    enabledOnly?: boolean;
  } = {}
): HookRule[] {
  const event = filter.event ?? "all";
  const q = (filter.query ?? "").trim().toLowerCase();
  const enabledOnly = Boolean(filter.enabledOnly);

  return rules.filter((rule) => {
    if (event !== "all" && rule.event !== event) return false;
    if (enabledOnly && !rule.enabled) return false;
    if (!q) return true;
    const argsStr = rule.args.join(" ").toLowerCase();
    return (
      rule.id.toLowerCase().includes(q) ||
      rule.name.toLowerCase().includes(q) ||
      rule.matcher.toLowerCase().includes(q) ||
      rule.command.toLowerCase().includes(q) ||
      argsStr.includes(q) ||
      (rule.description ?? "").toLowerCase().includes(q)
    );
  });
}

/**
 * 新增一条 Hook 规则并返回更新后的不可变列表。
 */
export function createHookRule(
  rules: readonly HookRule[],
  draft: HookFormDraft,
  locale: "zh" | "en" = "zh"
):
  | { ok: true; rules: HookRule[]; rule: HookRule }
  | { ok: false; errors: string[]; fieldErrors: Partial<Record<string, string>> } {
  const existingIds = rules.map((r) => r.id);
  const validation = validateHookRuleInput(draft, { existingIds, locale });
  if (!validation.ok) {
    return { ok: false, errors: validation.errors, fieldErrors: validation.fieldErrors };
  }
  const rule = buildNormalizedRuleFromDraft(draft, existingIds, locale);
  return {
    ok: true,
    rules: [...rules, rule],
    rule
  };
}

/**
 * 更新指定 ID 的 Hook 规则（支持局部补丁或完整表单草稿）。
 */
export function updateHookRule(
  rules: readonly HookRule[],
  id: string,
  patch: HookRuleInput,
  locale: "zh" | "en" = "zh"
):
  | { ok: true; rules: HookRule[]; rule: HookRule }
  | { ok: false; errors: string[]; fieldErrors: Partial<Record<string, string>> } {
  const targetIdx = rules.findIndex((r) => r.id === id);
  if (targetIdx === -1) {
    const msg = locale === "zh" ? `未找到规则 "${id}"` : `Hook rule "${id}" not found`;
    return { ok: false, errors: [msg], fieldErrors: { id: msg } };
  }
  const existing = rules[targetIdx];
  const mergedDraft: HookFormDraft = {
    id: patch.id ?? existing.id,
    name: patch.name ?? existing.name,
    event: patch.event ?? existing.event,
    enabled: patch.enabled ?? existing.enabled,
    matcher: patch.matcher ?? existing.matcher,
    command: patch.command ?? existing.command,
    ...(patch.args !== undefined
      ? { args: patch.args }
      : patch.argsText !== undefined
        ? { argsText: patch.argsText }
        : { args: existing.args }),
    timeoutMs: patch.timeoutMs ?? existing.timeoutMs,
    onFailure: patch.onFailure ?? existing.onFailure,
    description: patch.description ?? existing.description,
    scope: patch.scope ?? existing.scope
  };

  const existingIds = rules.map((r) => r.id);
  const validation = validateHookRuleInput(mergedDraft, {
    existingIds,
    editingId: id,
    locale,
    requireId: true
  });
  if (!validation.ok) {
    return { ok: false, errors: validation.errors, fieldErrors: validation.fieldErrors };
  }

  const nextRule = buildNormalizedRuleFromDraft(mergedDraft, existingIds, locale, existing.id);
  const nextRules = rules.map((item, idx) => (idx === targetIdx ? nextRule : item));
  return {
    ok: true,
    rules: nextRules,
    rule: nextRule
  };
}

/**
 * 启停单条 Hook 规则。
 */
export function toggleHookRule(
  rules: readonly HookRule[],
  id: string,
  enabled?: boolean
): HookRule[] {
  return rules.map((rule) =>
    rule.id === id
      ? { ...rule, enabled: enabled !== undefined ? enabled : !rule.enabled }
      : rule
  );
}

/**
 * 删除指定 ID 的 Hook 规则。
 */
export function deleteHookRule(rules: readonly HookRule[], id: string): HookRule[] {
  return rules.filter((rule) => rule.id !== id);
}

/**
 * 上下移动规则顺序，控制同一生命周期的顺序执行优先级。
 */
export function reorderHookRule(
  rules: readonly HookRule[],
  id: string,
  direction: "up" | "down"
): HookRule[] {
  const idx = rules.findIndex((r) => r.id === id);
  if (idx === -1) return [...rules];
  const targetIdx = direction === "up" ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= rules.length) return [...rules];
  const next = [...rules];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved);
  return next;
}

/**
 * 将规则列表序列化为标准的 `.pi/hooks.json` 格式 JSON 字符串。
 */
export function serializeHooksConfig(
  rules: readonly HookRule[],
  pretty = true
): string {
  const cleanHooks: HookRule[] = rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    event: rule.event,
    enabled: Boolean(rule.enabled),
    matcher: rule.matcher,
    command: rule.command,
    args: Array.isArray(rule.args) ? rule.args.map(String) : [],
    timeoutMs: clampHookTimeout(rule.timeoutMs),
    onFailure: rule.onFailure,
    ...(rule.description ? { description: rule.description } : {})
  }));
  const doc: HooksConfigDocument = {
    version: HOOKS_CONFIG_SCHEMA_VERSION,
    hooks: cleanHooks
  };
  return pretty ? `${JSON.stringify(doc, null, 2)}\n` : JSON.stringify(doc);
}

/**
 * 解析并严格校验导入的 Hooks JSON 配置文本。
 */
export function parseAndValidateHooksConfigJson(
  rawJson: string,
  locale: "zh" | "en" = "zh"
): { ok: true; config: HooksConfigDocument; hooks: HookRule[] } | { ok: false; errors: string[] } {
  const isZh = locale === "zh";
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    return {
      ok: false,
      errors: [isZh ? "导入内容不能为空" : "Imported JSON cannot be empty"]
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    return {
      ok: false,
      errors: [
        isZh
          ? `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`
          : `JSON parse failed: ${error instanceof Error ? error.message : String(error)}`
      ]
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      errors: [isZh ? "根节点必须为 JSON 对象" : "Root configuration must be a JSON object"]
    };
  }

  const errors: string[] = [];
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      errors.push(
        isZh ? `包含未知根字段 "${key}"` : `Unknown root key "${key}"`
      );
    }
  }
  if (parsed.version !== undefined && parsed.version !== HOOKS_CONFIG_SCHEMA_VERSION) {
    errors.push(
      isZh
        ? `version 必须为 ${HOOKS_CONFIG_SCHEMA_VERSION}`
        : `version must be ${HOOKS_CONFIG_SCHEMA_VERSION}`
    );
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== HOOKS_CONFIG_SCHEMA_VERSION) {
    errors.push(
      isZh
        ? `schemaVersion 必须为 ${HOOKS_CONFIG_SCHEMA_VERSION}`
        : `schemaVersion must be ${HOOKS_CONFIG_SCHEMA_VERSION}`
    );
  }
  if (!Array.isArray(parsed.hooks)) {
    errors.push(isZh ? "缺少有效的 hooks 数组" : "Missing valid 'hooks' array");
    return { ok: false, errors };
  }

  const seenIds = new Set<string>();
  const normalizedHooks: HookRule[] = [];

  for (let i = 0; i < parsed.hooks.length; i += 1) {
    const rawRule = parsed.hooks[i];
    const prefix = `hooks[${i}]`;
    if (!isPlainObject(rawRule)) {
      errors.push(isZh ? `${prefix} 必须为 JSON 对象` : `${prefix} must be an object`);
      continue;
    }

    for (const key of Object.keys(rawRule)) {
      if (!ALLOWED_RULE_KEYS.has(key)) {
        errors.push(isZh ? `${prefix} 包含非法字段 "${key}"` : `${prefix} has unknown field "${key}"`);
      }
    }

    if (rawRule.id !== undefined && typeof rawRule.id !== "string") {
      errors.push(isZh ? `${prefix}.id 必须为字符串` : `${prefix}.id must be a string`);
    }
    if (rawRule.name !== undefined && typeof rawRule.name !== "string") {
      errors.push(isZh ? `${prefix}.name 必须为字符串` : `${prefix}.name must be a string`);
    }
    if (rawRule.matcher !== undefined && typeof rawRule.matcher !== "string") {
      errors.push(isZh ? `${prefix}.matcher 必须为字符串` : `${prefix}.matcher must be a string`);
    }
    if (rawRule.description !== undefined && typeof rawRule.description !== "string") {
      errors.push(isZh ? `${prefix}.description 必须为字符串` : `${prefix}.description must be a string`);
    }
    if (rawRule.enabled !== undefined && typeof rawRule.enabled !== "boolean") {
      errors.push(isZh ? `${prefix}.enabled 必须为布尔值` : `${prefix}.enabled must be boolean`);
    }
    if (rawRule.args !== undefined && (!Array.isArray(rawRule.args) || rawRule.args.some((a) => typeof a !== "string" || a.includes("\0")))) {
      errors.push(isZh ? `${prefix}.args 必须为合法字符串数组` : `${prefix}.args must be an array of strings`);
    }
    if (rawRule.timeoutMs !== undefined && (typeof rawRule.timeoutMs !== "number" || !Number.isFinite(rawRule.timeoutMs))) {
      errors.push(isZh ? `${prefix}.timeoutMs 必须为有限数字` : `${prefix}.timeoutMs must be a finite number`);
    }
    if (rawRule.scope !== undefined && (typeof rawRule.scope !== "string" || !VALID_SCOPE_SET.has(rawRule.scope))) {
      errors.push(isZh ? `${prefix}.scope 必须为 project 或 global` : `${prefix}.scope must be 'project' or 'global'`);
    }

    const ruleId = typeof rawRule.id === "string" ? rawRule.id.trim() : "";
    const ruleName = rawRule.name !== undefined
      ? typeof rawRule.name === "string"
        ? rawRule.name
        : ""
      : ruleId;

    const candidate: HookFormDraft = {
      id: ruleId,
      name: ruleName,
      event: (typeof rawRule.event === "string" ? rawRule.event : "") as HookLifecycleEvent,
      enabled: rawRule.enabled === undefined ? true : Boolean(rawRule.enabled),
      matcher: rawRule.matcher === undefined
        ? "*"
        : typeof rawRule.matcher === "string"
          ? rawRule.matcher
          : "",
      command: typeof rawRule.command === "string" ? rawRule.command : "",
      args: Array.isArray(rawRule.args) ? (rawRule.args as string[]) : [],
      timeoutMs: rawRule.timeoutMs === undefined ? DEFAULT_HOOK_TIMEOUT_MS : Number(rawRule.timeoutMs),
      onFailure: (rawRule.onFailure === undefined
        ? "warn"
        : typeof rawRule.onFailure === "string"
          ? rawRule.onFailure
          : "") as HookFailurePolicy,
      description: typeof rawRule.description === "string" ? rawRule.description : undefined,
      scope: rawRule.scope as HookScope | undefined
    };

    const check = validateHookRuleInput(candidate, {
      existingIds: [...seenIds],
      locale,
      requireId: true
    });
    for (const err of check.errors) {
      errors.push(`${prefix}: ${err}`);
    }
    if (ruleId) seenIds.add(ruleId);

    if (check.ok) {
      normalizedHooks.push(buildNormalizedRuleFromDraft(candidate, [...seenIds], locale, ruleId));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    config: {
      version: HOOKS_CONFIG_SCHEMA_VERSION,
      hooks: normalizedHooks
    },
    hooks: normalizedHooks
  };
}

/**
 * 过滤执行日志时间线条目（按生命周期、状态、规则 ID 或关键字）。
 */
export function filterHookLogs(
  logs: readonly HookExecutionLogEntry[],
  filter: {
    event?: HookLifecycleEvent | "all";
    status?: HookRuleStatus | "all";
    ruleId?: string;
    query?: string;
  } = {}
): HookExecutionLogEntry[] {
  const event = filter.event ?? "all";
  const status = filter.status ?? "all";
  const ruleId = filter.ruleId?.trim() ?? "";
  const q = (filter.query ?? "").trim().toLowerCase();

  return logs.filter((entry) => {
    if (event !== "all" && entry.event !== event) return false;
    if (status !== "all" && entry.status !== status) return false;
    if (ruleId && entry.ruleId !== ruleId) return false;
    if (!q) return true;
    return (
      entry.ruleId.toLowerCase().includes(q) ||
      entry.ruleName.toLowerCase().includes(q) ||
      (entry.target ?? "").toLowerCase().includes(q) ||
      (entry.reason ?? "").toLowerCase().includes(q) ||
      (entry.stdout ?? "").toLowerCase().includes(q) ||
      (entry.stderr ?? "").toLowerCase().includes(q)
    );
  });
}

/**
 * 汇总执行日志统计指标。
 */
export function summarizeHookLogs(logs: readonly HookExecutionLogEntry[]): HookLogSummary {
  const summary: HookLogSummary = {
    total: logs.length,
    ok: 0,
    blocked: 0,
    warn: 0,
    error: 0,
    timeout: 0
  };
  for (const entry of logs) {
    if (entry.status === "ok") summary.ok += 1;
    else if (entry.status === "blocked") summary.blocked += 1;
    else if (entry.status === "warn") summary.warn += 1;
    else if (entry.status === "timeout") summary.timeout += 1;
    else summary.error += 1;
  }
  return summary;
}
