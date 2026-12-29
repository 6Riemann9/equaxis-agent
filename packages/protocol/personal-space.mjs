import crypto from "node:crypto";

/**
 * Equaxis PA（Personal Assistant）个人空间与治理协议单一事实源。
 * 归属 `#protocol` 微内核，保持零内部包依赖。
 */

export const PERSONAL_PROFILE_SCHEMA_VERSION = 1;

/** 多设备节点在个人状态拓扑中的角色闭集（首版仅允许 1 台 primary 持有权威写权）。 */
export const PA_NODE_ROLES = Object.freeze(["primary", "executor"]);

/** 非主节点（如办公电脑）对私人记忆的可见性闭集（默认 none，防止私人信息越界泄露）。 */
export const PA_MEMORY_VISIBILITY_MODES = Object.freeze(["none", "preferences_only", "full"]);

/** 主动性分级（Attention Budget）投递模式闭集。 */
export const PA_DELIVERY_MODES = Object.freeze(["interrupt_now", "digest_later", "silent_log"]);

/** 跨会话个人待办的持续生命周期闭集。 */
export const PERSONAL_TODO_LIFECYCLES = Object.freeze([
  "open",
  "waiting_for_user",
  "waiting_for_condition",
  "done",
  "cancelled"
]);

/** 个人待办优先级闭集。 */
export const PERSONAL_TODO_PRIORITIES = Object.freeze(["low", "normal", "high", "urgent"]);

/** 独立零 LLM 提醒的状态机闭集。 */
export const REMINDER_STATUSES = Object.freeze(["pending", "fired", "snoozed", "acked", "cancelled"]);

/** 个人记忆来源性质闭集（附着于既有 `#memory` `provenance` 结构内，不替代同名字段）。 */
export const MEMORY_ASSERTION_KINDS = Object.freeze(["user_explicit", "model_inferred"]);

/** PA 统一收件箱条目类型闭集。 */
export const PA_INBOX_KINDS = Object.freeze(["reminder", "digest", "approval", "watcher", "capture", "system"]);

/** 三轨独立调度通道闭集（共享时钟与表达式，执行队列相互独立）。 */
export const SCHEDULE_LANES = Object.freeze(["reminder", "watcher", "agent_task"]);

/** 个人调度作用域闭集。 */
export const SCHEDULE_SCOPES = Object.freeze(["project", "personal"]);

/** 首期 Standing Grants 允许绑定的任务类型（严禁泛化为全局免审规则）。 */
export const STANDING_GRANT_SCOPES = Object.freeze(["scheduled_task", "watcher"]);

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function normalizeEnum(value, allowed, fallback) {
  const clean = typeof value === "string" ? value.trim().toLowerCase() : "";
  return allowed.includes(clean) ? clean : fallback;
}

function normalizeTrimmedString(value, fallback = "", maxLen = 256) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

/** 规范化主动性投递模式。 */
export function normalizeDeliveryMode(value, fallback = "interrupt_now") {
  return normalizeEnum(value, PA_DELIVERY_MODES, fallback);
}

/** 规范化节点角色（`primary` / `executor`）。 */
export function normalizePaNodeRole(value, fallback = "primary") {
  return normalizeEnum(value, PA_NODE_ROLES, fallback);
}

/** 规范化节点私人记忆可见性（默认 `none` 保护工作机隔离）。 */
export function normalizeMemoryVisibility(value, fallback = "none") {
  return normalizeEnum(value, PA_MEMORY_VISIBILITY_MODES, fallback);
}

/** 规范化个人待办生命周期状态。 */
export function normalizeTodoLifecycle(value, fallback = "open") {
  return normalizeEnum(value, PERSONAL_TODO_LIFECYCLES, fallback);
}

/** 规范化个人待办优先级。 */
export function normalizeTodoPriority(value, fallback = "normal") {
  return normalizeEnum(value, PERSONAL_TODO_PRIORITIES, fallback);
}

/** 规范化记忆断言性质（区分用户明确告知与模型推断）。 */
export function normalizeMemoryAssertionKind(value, fallback = "model_inferred") {
  return normalizeEnum(value, MEMORY_ASSERTION_KINDS, fallback);
}

/**
 * 构建默认个人空间配置档案（遵循主节点唯一权威与保守隐私边界）。
 * @param {object} [overrides]
 */
export function createDefaultPersonalProfile(overrides = {}) {
  let defaultTz = "UTC";
  try {
    defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    // catch-ok: 运行环境缺少 Intl 时区表时回退 UTC
  }
  return normalizePersonalProfile({
    schemaVersion: PERSONAL_PROFILE_SCHEMA_VERSION,
    displayName: "",
    preferredAddress: "",
    locale: "zh-CN",
    timezone: defaultTz,
    nodeRole: "primary",
    primaryNodeId: "",
    memoryVisibility: "none",
    quietHours: { enabled: false, start: "23:00", end: "07:30" },
    digestSchedule: { morning: "08:30", evening: "21:30" },
    preferredChannels: { im: "feishu", mail: "qq_mail" },
    ...overrides
  });
}

/**
 * 规范化并清洗个人空间档案（容忍畸形字段并回退安全默认值）。
 * @param {unknown} raw
 */
export function normalizePersonalProfile(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const qh = input.quietHours && typeof input.quietHours === "object" ? input.quietHours : {};
  const ds = input.digestSchedule && typeof input.digestSchedule === "object" ? input.digestSchedule : {};
  const pc = input.preferredChannels && typeof input.preferredChannels === "object" ? input.preferredChannels : {};
  const nodeRole = normalizePaNodeRole(input.nodeRole, "primary");
  const defaultVisibility = nodeRole === "primary" ? "full" : "none";
  return {
    schemaVersion: PERSONAL_PROFILE_SCHEMA_VERSION,
    displayName: normalizeTrimmedString(input.displayName, "", 80),
    preferredAddress: normalizeTrimmedString(input.preferredAddress, "", 40),
    locale: normalizeTrimmedString(input.locale, "zh-CN", 32),
    timezone: normalizeTrimmedString(input.timezone, "UTC", 64),
    nodeRole,
    primaryNodeId: normalizeTrimmedString(input.primaryNodeId, "", 64),
    memoryVisibility:
      nodeRole === "primary"
        ? "full"
        : normalizeMemoryVisibility(input.memoryVisibility, defaultVisibility),
    quietHours: {
      enabled: Boolean(qh.enabled),
      start: typeof qh.start === "string" && HHMM_RE.test(qh.start.trim()) ? qh.start.trim() : "23:00",
      end: typeof qh.end === "string" && HHMM_RE.test(qh.end.trim()) ? qh.end.trim() : "07:30"
    },
    digestSchedule: {
      morning: typeof ds.morning === "string" && HHMM_RE.test(ds.morning.trim()) ? ds.morning.trim() : "08:30",
      evening: typeof ds.evening === "string" && HHMM_RE.test(ds.evening.trim()) ? ds.evening.trim() : "21:30"
    },
    preferredChannels: {
      im: normalizeTrimmedString(pc.im, "feishu", 32),
      mail: normalizeTrimmedString(pc.mail, "qq_mail", 32)
    },
    updatedAt:
      typeof input.updatedAt === "string" && Number.isFinite(Date.parse(input.updatedAt))
        ? new Date(Date.parse(input.updatedAt)).toISOString()
        : null
  };
}

/**
 * 计算 Standing Grant 的确定性绑定指纹：
 * 任务提示词、允许工具集、数据源或工作目录任一发生变化，指纹即失配，强制失效重审。
 * @param {{ taskId: string; scope?: string; cwd?: string; prompt?: string; allowedTools?: string[]; dataSources?: string[] }} spec
 */
export function computeStandingGrantFingerprint(spec) {
  const input = spec && typeof spec === "object" ? spec : {};
  const canonical = {
    taskId: String(input.taskId ?? "").trim(),
    scope: normalizeEnum(input.scope, STANDING_GRANT_SCOPES, "scheduled_task"),
    cwd: String(input.cwd ?? "").trim().replace(/\\/g, "/"),
    prompt: String(input.prompt ?? "").trim(),
    allowedTools: Array.from(
      new Set(
        (Array.isArray(input.allowedTools) ? input.allowedTools : [])
          .map((t) => String(t ?? "").trim().toLowerCase())
          .filter(Boolean)
      )
    ).sort(),
    dataSources: Array.from(
      new Set(
        (Array.isArray(input.dataSources) ? input.dataSources : [])
          .map((s) => String(s ?? "").trim())
          .filter(Boolean)
      )
    ).sort()
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

/**
 * 校验 Standing Grant 申请规范（首期严格收敛至单条显式批准任务 + 有界正预算 + 明确有效期 + 工具白名单）。
 * @param {unknown} raw
 */
export function validateStandingGrantSpec(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const taskId = normalizeTrimmedString(input.taskId, "", 128);
  if (!taskId) {
    return { ok: false, error: "Standing grant requires a concrete taskId" };
  }
  const scope = typeof input.scope === "string" ? input.scope.trim().toLowerCase() : "scheduled_task";
  if (!STANDING_GRANT_SCOPES.includes(scope)) {
    return { ok: false, error: `Invalid standing grant scope "${scope}"` };
  }
  const allowedTools = Array.from(
    new Set(
      (Array.isArray(input.allowedTools) ? input.allowedTools : [])
        .map((t) => String(t ?? "").trim())
        .filter(Boolean)
    )
  );
  if (allowedTools.length === 0) {
    return { ok: false, error: "Standing grant requires an explicit non-empty allowedTools whitelist" };
  }
  if (allowedTools.includes("*")) {
    return { ok: false, error: "Standing grant cannot use wildcard '*'" };
  }
  const maxRunBudgetUsd = Number(input.maxRunBudgetUsd);
  const maxTotalBudgetUsd = Number(input.maxTotalBudgetUsd);
  if (
    !Number.isFinite(maxRunBudgetUsd) ||
    maxRunBudgetUsd <= 0 ||
    !Number.isFinite(maxTotalBudgetUsd) ||
    maxTotalBudgetUsd < maxRunBudgetUsd
  ) {
    return { ok: false, error: "Standing grant requires positive maxRunBudgetUsd and maxTotalBudgetUsd >= maxRunBudgetUsd" };
  }
  const expiresAtMs = typeof input.expiresAt === "string" ? Date.parse(input.expiresAt) : NaN;
  if (!Number.isFinite(expiresAtMs)) {
    return { ok: false, error: "Standing grant requires a valid ISO-8601 expiresAt timestamp" };
  }
  const fingerprint = normalizeTrimmedString(input.fingerprint, "", 128);
  if (!/^[0-9a-f]{64}$/i.test(fingerprint)) {
    return { ok: false, error: "Standing grant requires a valid 64-char SHA-256 fingerprint" };
  }
  return {
    ok: true,
    value: {
      taskId,
      scope,
      allowedTools,
      dataSources: Array.isArray(input.dataSources)
        ? Array.from(new Set(input.dataSources.map((s) => String(s ?? "").trim()).filter(Boolean)))
        : [],
      maxRunBudgetUsd,
      maxTotalBudgetUsd,
      expiresAt: new Date(expiresAtMs).toISOString(),
      fingerprint: fingerprint.toLowerCase(),
      approvedBy: normalizeTrimmedString(input.approvedBy, "human", 64)
    }
  };
}

/**
 * 判定一条 Standing Grant 在给定时刻与当前任务指纹下是否仍然有效。
 * 任一变更（撤销、过期、预算耗尽、任务指纹变更）立即失效，要求人工重新授权。
 */
export function evaluateStandingGrantStatus(grant, { expectedFingerprint, spentTotalUsd = 0, now = new Date() } = {}) {
  if (!grant || typeof grant !== "object") {
    return { active: false, reason: "missing_grant" };
  }
  if (grant.revokedAt) {
    return { active: false, reason: "revoked" };
  }
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const expMs = Date.parse(String(grant.expiresAt ?? ""));
  if (!Number.isFinite(expMs) || !Number.isFinite(nowMs) || nowMs >= expMs) {
    return { active: false, reason: "expired" };
  }
  if (
    typeof expectedFingerprint === "string" &&
    expectedFingerprint.trim() &&
    String(grant.fingerprint ?? "").toLowerCase() !== expectedFingerprint.trim().toLowerCase()
  ) {
    return { active: false, reason: "fingerprint_mismatch" };
  }
  const spent = Number(spentTotalUsd ?? 0);
  if (!Number.isFinite(spent) || spent >= Number(grant.maxTotalBudgetUsd ?? 0)) {
    return { active: false, reason: "budget_exhausted" };
  }
  return { active: true, reason: "active" };
}
