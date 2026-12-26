import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withFileLeaseSync } from "#protocol/file-lease";
import { containsSecretText, redactSecretText } from "#protocol/secrets";

export const MAX_WEBHOOK_RETRIES = 10;
export const EVENT_SEVERITIES = Object.freeze(["critical", "action_required", "info", "debug"]);

export const SEVERITY_RANK = Object.freeze({
  debug: 0,
  info: 1,
  action_required: 2,
  critical: 3
});

const SENSITIVE_QUERY_KEY_RE = /^(?:.*(?:token|secret|key|auth|pass|sig|signature|cred|code|bearer|webhook).*)$/i;

/** 规范化事件严重级别，非法值回退至 fallback。 */
export function normalizeSeverity(value, fallback = "info") {
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (Object.hasOwn(SEVERITY_RANK, clean)) return clean;
  }
  return fallback;
}

/** 根据事件显式级别或 kind 推断严重级别。 */
export function inferEventSeverity(event) {
  const explicit = event?.severity ?? event?.level;
  if (typeof explicit === "string") {
    const clean = explicit.trim().toLowerCase();
    if (Object.hasOwn(SEVERITY_RANK, clean)) return clean;
  }
  const kind = String(event?.kind ?? "").trim().toLowerCase();
  if (
    kind === "budget_exceeded" ||
    kind === "task_failed" ||
    kind === "security_alert" ||
    kind === "worker_crashed" ||
    kind === "fatal" ||
    kind === "error"
  ) {
    return "critical";
  }
  if (
    kind === "approval_required" ||
    kind === "approval.request" ||
    kind === "sandbox.escalation" ||
    kind === "action_required" ||
    kind === "intervention_required"
  ) {
    return "action_required";
  }
  if (
    kind === "debug" ||
    kind === "trace" ||
    kind === "heartbeat" ||
    kind === "task_progress" ||
    kind === "task_started" ||
    kind === "progress"
  ) {
    return "debug";
  }
  return "info";
}

function maskSecretPathSegments(pathname) {
  let out = String(pathname || "/");
  // Telegram Bot API: /bot<token>/sendMessage 或 /bot/<token>/sendMessage
  out = out.replace(/^\/bot\/?[^/]+(\/.*)?$/i, (_m, rest) => `/bot[REDACTED]${rest ?? ""}`);
  // Slack Incoming Webhook: /services/<T>/<B>/<secret>
  out = out.replace(/^(\/services\/[^/]+\/[^/]+\/)([^/]+)(.*)$/i, "$1[REDACTED]$3");
  // Discord / generic webhook: /(api/)?(webhooks|hooks)/<id>/<token>
  out = out.replace(/^(\/(?:api\/)?(?:webhooks|hooks)\/[^/]+\/)([^/]+)(.*)$/i, "$1[REDACTED]$3");

  const segs = out.split("/");
  const masked = segs.map((seg) => {
    if (!seg || seg === "[REDACTED]") return seg;
    if (containsSecretText(seg)) return "[REDACTED]";
    if (seg.length >= 24 && /^[A-Za-z0-9._~:-]+$/.test(seg) && /[A-Za-z]/.test(seg) && /[0-9]/.test(seg)) {
      return "[REDACTED]";
    }
    return seg;
  });
  return masked.join("/");
}

/**
 * 脱敏通知/Webhook 目标 URL：隐藏 userinfo 密码、敏感查询参数、Bot/Webhook 路径密钥与高熵 token。
 */
export function redactTargetUrl(rawUrl) {
  const input = String(rawUrl ?? "").trim();
  if (!input) return "";
  if (/^(?:local|desktop):\/\//i.test(input)) return input;
  try {
    const parsed = new URL(input);
    if (parsed.password) parsed.password = "[REDACTED]";
    if (parsed.username && containsSecretText(parsed.username)) {
      parsed.username = "[REDACTED]";
    }
    parsed.pathname = maskSecretPathSegments(parsed.pathname);
    for (const [key, val] of [...parsed.searchParams.entries()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key) || containsSecretText(val)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString().replace(/%5BREDACTED%5D/gi, "[REDACTED]");
  } catch {
    const qIdx = input.indexOf("?");
    const base = qIdx >= 0 ? `${input.slice(0, qIdx)}?[REDACTED]` : input;
    return redactSecretText(base);
  }
}

export function sanitizeAuditText(rawText) {
  const str = String(rawText ?? "");
  if (!str) return "";
  const urlRedacted = str.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactTargetUrl(match));
  return redactSecretText(urlRedacted).slice(0, 500);
}

function stableSerialize(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableSerialize(value[k])}`)
    .join(",")}}`;
}

/** 计算事件与投递负载的 SHA-256 摘要指纹。 */
export function computePayloadDigest(payload) {
  return `sha256:${createHash("sha256").update(stableSerialize(payload), "utf8").digest("hex")}`;
}

export function computeAuditEntryHash(entryWithoutHash) {
  return `sha256:${createHash("sha256").update(stableSerialize(entryWithoutHash), "utf8").digest("hex")}`;
}

function parseBypassList(raw, fallback = ["critical"]) {
  if (raw === false || raw === null) return [];
  if (Array.isArray(raw)) {
    return raw.map((s) => normalizeSeverity(s, "")).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === "none" || trimmed === "off" || trimmed === "false") return [];
    return trimmed
      .split(",")
      .map((s) => normalizeSeverity(s, ""))
      .filter(Boolean);
  }
  return [...fallback];
}

function parseSeveritiesList(raw) {
  if (!raw) return null;
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  const valid = arr.map((s) => normalizeSeverity(s, "")).filter(Boolean);
  return valid.length ? [...new Set(valid)] : null;
}

function parseBoolFlag(val, fallback = false) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const clean = val.trim().toLowerCase();
    if (clean === "1" || clean === "true" || clean === "yes") return true;
    if (clean === "0" || clean === "false" || clean === "no") return false;
  }
  return fallback;
}

/** 归一化分级订阅路由策略（支持全局、按通道及自定义 Webhook 目标）。 */
export function normalizeRoutingPolicy(routing = {}, env = {}) {
  const src = routing && typeof routing === "object" ? routing : {};
  const globalMin = normalizeSeverity(src.minSeverity ?? env.COMPANION_NOTIFY_MIN_SEVERITY, "info");
  const globalQuiet = parseBoolFlag(src.quiet ?? src.muted ?? env.COMPANION_NOTIFY_QUIET, false);
  const globalBypass = parseBypassList(
    src.bypassSeverities !== undefined ? src.bypassSeverities : env.COMPANION_NOTIFY_BYPASS,
    ["critical"]
  );
  const globalSeverities = parseSeveritiesList(src.severities ?? src.subscribe);

  const envChannelPrefix = {
    feed: "COMPANION_FEED",
    telegram: "COMPANION_TELEGRAM",
    ntfy: "COMPANION_NTFY",
    webhook: "COMPANION_WEBHOOK",
    desktop: "COMPANION_DESKTOP"
  };

  const channels = {};
  for (const ch of ["feed", "telegram", "ntfy", "webhook", "desktop"]) {
    const chCfg = src.channels?.[ch] ?? src[ch] ?? {};
    const prefix = envChannelPrefix[ch];
    const minSeverity = normalizeSeverity(chCfg.minSeverity ?? env[`${prefix}_MIN_SEVERITY`], globalMin);
    const quiet = parseBoolFlag(
      chCfg.quiet ?? chCfg.muted ?? chCfg.silent ?? env[`${prefix}_QUIET`],
      globalQuiet
    );
    const bypassSeverities = chCfg.bypassSeverities !== undefined
      ? parseBypassList(chCfg.bypassSeverities, globalBypass)
      : chCfg.urgentBypass === false
        ? []
        : [...globalBypass];
    const severities = parseSeveritiesList(chCfg.severities ?? chCfg.subscribe) ?? globalSeverities;
    channels[ch] = {
      enabled: chCfg.enabled !== false,
      minSeverity,
      quiet,
      severities,
      bypassSeverities
    };
  }

  const webhooks = Array.isArray(src.webhooks)
    ? src.webhooks
      .filter((w) => w && typeof w.url === "string" && w.url.trim())
      .map((w, idx) => ({
        id: String(w.id ?? `webhook-${idx + 1}`),
        url: w.url.trim(),
        secret: typeof w.secret === "string" && w.secret ? w.secret : null,
        headers: w.headers && typeof w.headers === "object" ? { ...w.headers } : null,
        enabled: w.enabled !== false,
        minSeverity: normalizeSeverity(w.minSeverity, channels.webhook.minSeverity),
        quiet: parseBoolFlag(w.quiet ?? w.muted ?? w.silent, channels.webhook.quiet),
        severities: parseSeveritiesList(w.severities ?? w.subscribe) ?? channels.webhook.severities,
        bypassSeverities: w.bypassSeverities !== undefined
          ? parseBypassList(w.bypassSeverities, channels.webhook.bypassSeverities)
          : w.urgentBypass === false
            ? []
            : [...channels.webhook.bypassSeverities],
        maxRetries: Number.isInteger(w.maxRetries) && w.maxRetries >= 0
          ? Math.min(MAX_WEBHOOK_RETRIES, w.maxRetries)
          : undefined
      }))
    : [];

  return {
    minSeverity: globalMin,
    quiet: globalQuiet,
    severities: globalSeverities,
    bypassSeverities: globalBypass,
    channels,
    webhooks
  };
}

const SENSITIVE_HEADER_KEY_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|.*(?:token|secret|key|auth|pass|sig|cred).*)$/i;

/** 对外展示或通过 HTTP 返回通知路由配置时脱敏所有密钥、认证请求头与 URL 令牌。 */
export function sanitizeRoutingPolicyForDisplay(policy) {
  if (!policy || typeof policy !== "object") return policy;
  const webhooks = Array.isArray(policy.webhooks)
    ? policy.webhooks.map((w) => {
        let safeHeaders = null;
        if (w.headers && typeof w.headers === "object") {
          safeHeaders = {};
          for (const [k, v] of Object.entries(w.headers)) {
            const valStr = String(v ?? "");
            safeHeaders[k] = SENSITIVE_HEADER_KEY_RE.test(k) || containsSecretText(valStr)
              ? "[REDACTED]"
              : valStr;
          }
        }
        return {
          ...w,
          url: redactTargetUrl(w.url),
          secret: null,
          hasSecret: Boolean(w.secret),
          headers: safeHeaders
        };
      })
    : [];
  return {
    ...policy,
    webhooks
  };
}

/** 评估单通道订阅路由策略：低级别静默过滤与紧急告警穿透。 */
export function evaluateSubscriptionRoute(severity, policy = {}, event = null) {
  if (policy.enabled === false) {
    return { deliver: false, filtered: true, bypassed: false, reason: "disabled" };
  }
  const sev = normalizeSeverity(severity, "info");
  const minSev = normalizeSeverity(policy.minSeverity, "info");
  const quiet = Boolean(policy.quiet || policy.muted);
  const subscribedList = Array.isArray(policy.severities) && policy.severities.length ? policy.severities : null;

  const passesQuiet = !quiet;
  const passesList = !subscribedList || subscribedList.includes(sev);
  const passesMin = SEVERITY_RANK[sev] >= SEVERITY_RANK[minSev];

  if (passesQuiet && passesList && passesMin) {
    return { deliver: true, filtered: false, bypassed: false, reason: "subscribed" };
  }

  const bypassSet = new Set(Array.isArray(policy.bypassSeverities) ? policy.bypassSeverities : ["critical"]);
  const explicitBypass = event?.urgentBypass === true && bypassSet.size > 0;
  if (event?.urgentBypass !== false && (bypassSet.has(sev) || explicitBypass)) {
    return { deliver: true, filtered: false, bypassed: true, reason: "urgent_bypass" };
  }

  const reason = !passesQuiet
    ? "muted"
    : !passesList
      ? "not_subscribed"
      : "below_min_severity";
  return { deliver: false, filtered: true, bypassed: false, reason };
}

/** 构造带哈希链防篡改指纹的脱敏审计条目。 */
export function createAuditEntry({
  channel,
  targetUrl,
  eventKind,
  severity,
  httpStatus = null,
  retries = 0,
  attempts = 1,
  outcome = "delivered",
  bypassed = false,
  filterReason = null,
  digest,
  teammate = null,
  taskId = null,
  timestamp = new Date().toISOString(),
  prevHash = "genesis",
  error = null
}) {
  const base = {
    auditId: `aud_${randomUUID()}`,
    timestamp: String(timestamp),
    channel: String(channel),
    targetUrl: redactTargetUrl(targetUrl),
    eventKind: String(eventKind ?? "unknown"),
    severity: normalizeSeverity(severity, "info"),
    outcome: String(outcome),
    httpStatus: typeof httpStatus === "number" && Number.isFinite(httpStatus) ? httpStatus : null,
    retries: Math.max(0, Math.floor(Number(retries) || 0)),
    attempts: Math.max(0, Math.floor(Number(attempts) || 0)),
    bypassed: Boolean(bypassed),
    ...(filterReason ? { filterReason: String(filterReason) } : {}),
    digest: String(digest || ""),
    teammate: teammate ?? null,
    taskId: taskId ?? null,
    ...(error ? { error: sanitizeAuditText(error) } : {}),
    prevHash: String(prevHash || "genesis")
  };
  return {
    ...base,
    entryHash: computeAuditEntryHash(base)
  };
}

export function resolveAuditFilePath(source) {
  if (!source) return null;
  if (typeof source === "string") {
    return source.endsWith(".jsonl") ? source : path.join(source, "notification-audit.jsonl");
  }
  if (typeof source?.auditFile === "string" && source.auditFile) return source.auditFile;
  if (typeof source?.rootDir === "string" && source.rootDir) {
    return path.join(source.rootDir, "notification-audit.jsonl");
  }
  return null;
}

export function readLastAuditHash(auditFile) {
  if (!auditFile) return "genesis";
  try {
    if (!fs.existsSync(auditFile)) return "genesis";
    const lines = fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed?.entryHash) return String(parsed.entryHash);
      } catch {
        // catch-ok: 忽略历史尾部损坏行继续回溯最后有效哈希
      }
    }
  } catch {
    // catch-ok: 审计文件尚不存在或不可读时回退至 genesis 锚点
  }
  return "genesis";
}

export function appendNotificationAudit(auditFile, entry) {
  if (!auditFile) return false;
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.appendFileSync(auditFile, `${JSON.stringify(entry)}\n`, "utf8");
  return true;
}

/** 在跨进程文件租约保护下读取最新链尾哈希并追加审计条目，确保并发写者不产生哈希链分叉。 */
export function appendChainedNotificationAudit(auditFile, buildEntry) {
  const lockFile = `${auditFile}.lock`;
  return withFileLeaseSync(lockFile, () => {
    const prevHash = readLastAuditHash(auditFile);
    const entry = buildEntry(prevHash);
    appendNotificationAudit(auditFile, entry);
    return entry;
  });
}

export function loadAuditEntriesFromFile(auditFile) {
  if (!auditFile || !fs.existsSync(auditFile)) return [];
  const lines = fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean);
  const entries = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && parsed.auditId) entries.push(parsed);
    } catch {
      // catch-ok: 容忍单行损坏 JSONL，保留其余可解析审计条目
    }
  }
  return entries;
}

/** 校验审计条目序列的哈希链完整性，检测篡改。 */
export function verifyNotificationAuditChain(entries = []) {
  if (!Array.isArray(entries)) {
    return { valid: false, count: 0, brokenIndex: 0, reason: "entries must be an array" };
  }
  let expectedPrev = "genesis";
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") {
      return { valid: false, count: entries.length, brokenIndex: i, reason: "invalid entry" };
    }
    if (entry.prevHash !== expectedPrev) {
      return { valid: false, count: entries.length, brokenIndex: i, reason: "prevHash mismatch" };
    }
    const { entryHash, ...rest } = entry;
    const recomputed = computeAuditEntryHash(rest);
    if (entryHash !== recomputed) {
      return { valid: false, count: entries.length, brokenIndex: i, reason: "entryHash mismatch" };
    }
    expectedPrev = entryHash;
  }
  return { valid: true, count: entries.length, brokenIndex: null, reason: null };
}

function parseFilterSet(raw) {
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const clean = list.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  return clean.length ? new Set(clean) : null;
}

/** 查询并过滤通知/Webhook 审计条目（支持按级别、通道、结果、穿透标记、时间窗与摘要 ID 过滤）。 */
export function queryNotificationAudit(source, filter = {}) {
  const rawEntries = Array.isArray(source)
    ? [...source]
    : loadAuditEntriesFromFile(resolveAuditFilePath(source));

  const severities = parseFilterSet(filter.severity ?? filter.severities);
  const minSev = filter.minSeverity ? normalizeSeverity(filter.minSeverity, "") : "";
  const channels = parseFilterSet(filter.channel ?? filter.channels);
  const outcomes = parseFilterSet(filter.outcome ?? filter.outcomes);
  const eventKinds = parseFilterSet(filter.eventKind ?? filter.kind);
  const auditId = filter.auditId ? String(filter.auditId).trim() : "";
  const teammate = filter.teammate ? String(filter.teammate).trim() : "";
  const taskId = filter.taskId ? String(filter.taskId).trim() : "";
  const sinceMs = filter.since !== undefined && filter.since !== null && filter.since !== ""
    ? (typeof filter.since === "number" ? filter.since : Date.parse(String(filter.since)))
    : NaN;
  const untilMs = filter.until !== undefined && filter.until !== null && filter.until !== ""
    ? (typeof filter.until === "number" ? filter.until : Date.parse(String(filter.until)))
    : NaN;
  const hasBypassed = filter.bypassed !== undefined && filter.bypassed !== null && filter.bypassed !== "";
  const bypassedVal = hasBypassed ? parseBoolFlag(filter.bypassed, false) : false;

  const filtered = rawEntries.filter((entry) => {
    if (auditId && entry.auditId !== auditId) return false;
    if (severities && !severities.has(String(entry.severity).toLowerCase())) return false;
    if (minSev && (SEVERITY_RANK[entry.severity] ?? 0) < SEVERITY_RANK[minSev]) return false;
    if (channels && !channels.has(String(entry.channel).toLowerCase())) return false;
    if (outcomes && !outcomes.has(String(entry.outcome).toLowerCase())) return false;
    if (eventKinds && !eventKinds.has(String(entry.eventKind).toLowerCase())) return false;
    if (teammate && entry.teammate !== teammate) return false;
    if (taskId && entry.taskId !== taskId) return false;
    if (hasBypassed && Boolean(entry.bypassed) !== bypassedVal) return false;
    const ts = Date.parse(entry.timestamp);
    if (Number.isFinite(sinceMs) && (!Number.isFinite(ts) || ts < sinceMs)) return false;
    if (Number.isFinite(untilMs) && (!Number.isFinite(ts) || ts > untilMs)) return false;
    return true;
  });

  const order = filter.order === "asc" ? "asc" : "desc";
  const ordered = order === "asc" ? filtered : filtered.slice().reverse();
  if (filter.limit === null || filter.limit === Infinity) return ordered;
  const rawLimit = Number(filter.limit ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 50;
  return ordered.slice(0, limit);
}
