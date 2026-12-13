/**
 * 零依赖跨端工作区事件协议（Todos / Swarm / Checkpoint）。
 * 严格保持 packages/protocol 零内部依赖边界（仅允许 node:* 内建模块），
 * 复用 `equaxis.event:v1:` 前缀与结构化脱敏规范，供 Pi 扩展、Hub 与 Desktop 共用。
 */

export const WORKSPACE_EVENT_PROTOCOL_VERSION = 1;
export const WORKSPACE_EVENT_STATUS_KEY = "equaxis.event";
export const WORKSPACE_EVENT_STATUS_PREFIX = "equaxis.event:v1:";
export const WORKSPACE_EVENT_KINDS = Object.freeze(["todo.snapshot", "swarm.update", "swarm.board_message", "checkpoint.created", "notification.dispatch"]);
export const TASK_ITEM_STATUSES = Object.freeze(["pending", "in_progress", "completed", "blocked", "cancelled"]);
export const SWARM_WORKER_STATES = Object.freeze(["working", "waiting", "stopped", "killed"]);

const VALID_KINDS = new Set(WORKSPACE_EVENT_KINDS);
const VALID_TASK_STATUSES = new Set(TASK_ITEM_STATUSES);
const VALID_WORKER_STATES = new Set(SWARM_WORKER_STATES);
const MAX_ID_LEN = 128;
const MAX_LABEL_LEN = 256;
const MAX_TEXT_LEN = 2048;
const MAX_STATUS_TEXT_LEN = 64 * 1024;
const MAX_ITEMS = 200;

// 自包含高置信凭据脱敏规则（避免引入任何非 node:* 模块依赖）
const SECRET_RULES = Object.freeze([
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
  /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eqc1_[A-Za-z0-9_-]{8,})\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
  /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi
]);

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function truncateBounded(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  let cut = text.slice(0, maxLen - 1);
  const code = cut.charCodeAt(cut.length - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * 对事件文本字段执行常见凭据正则脱敏、控制符过滤与 UTF-16 安全有界截断。
 * @param {unknown} rawText
 * @param {number} [maxLen]
 * @param {{ singleLine?: boolean }} [options]
 * @returns {string}
 */
export function redactWorkspaceText(rawText, maxLen = MAX_TEXT_LEN, options = {}) {
  if (rawText === undefined || rawText === null) return "";
  let text = String(rawText).slice(0, 16 * 1024).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  text = text.replace(SECRET_RULES[0], "[REDACTED]")
    .replace(SECRET_RULES[1], (m, p, s) => (String(s).includes("[REDACTED") ? m : `${p}[REDACTED]@`))
    .replace(SECRET_RULES[2], "[REDACTED]").replace(SECRET_RULES[3], "[REDACTED]").replace(SECRET_RULES[4], "[REDACTED]")
    .replace(SECRET_RULES[5], (m, p, t) => (String(t).includes("[REDACTED") ? m : `${p}[REDACTED]`))
    .replace(SECRET_RULES[6], (m, k, sep, q, v) => (String(v).includes("[REDACTED") ? m : `${k}${sep}${q}[REDACTED]${q}`));
  text = options.singleLine ? text.replace(/[\r\n\t]+/g, " ") : text.replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  return trimmed ? truncateBounded(trimmed, maxLen) : "";
}

function readStr(obj, key, maxLen, errors, { required = false, singleLine = true } = {}) {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (required) errors.push(`${key} must be a non-empty string`);
    return required ? "" : undefined;
  }
  if (typeof v !== "string") {
    errors.push(`${key} must be a string`);
    return required ? "" : undefined;
  }
  const cleaned = redactWorkspaceText(v, maxLen, { singleLine });
  if (required && !cleaned) errors.push(`${key} must be a non-empty string`);
  return cleaned || (required ? "" : undefined);
}

function readTimestamp(val, fallback, field, errors) {
  if (val === undefined || val === null) return fallback ?? new Date().toISOString();
  if (typeof val !== "string") return (errors.push(`${field} must be an ISO timestamp string`), fallback ?? new Date().toISOString());
  const cleaned = redactWorkspaceText(val, 64, { singleLine: true });
  if (!cleaned || !Number.isFinite(Date.parse(cleaned))) {
    errors.push(`${field} must be a valid ISO timestamp string`);
    return fallback ?? new Date().toISOString();
  }
  return cleaned;
}

function readStrList(val, field, maxLen, errors) {
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val)) return (errors.push(`${field} must be an array`), []);
  const out = [];
  for (let i = 0; i < Math.min(val.length, MAX_ITEMS); i += 1) {
    if (typeof val[i] !== "string") { errors.push(`${field}[${i}] must be a string`); continue; }
    const cleaned = redactWorkspaceText(val[i], maxLen, { singleLine: true });
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

function normalizeTodoSnapshot(raw, errors) {
  if (!isPlain(raw.graph)) return (errors.push("graph must be an object"), null);
  const g = raw.graph;
  if (g.schemaVersion !== undefined && g.schemaVersion !== 1) errors.push("graph.schemaVersion must be 1");
  const sessionId = readStr(g, "sessionId", MAX_ID_LEN, errors, { required: true });
  const objective = readStr(g, "objective", 512, errors, { singleLine: false });
  const focus = readStr(g, "focus", MAX_LABEL_LEN, errors);
  const revision = g.revision === undefined ? 0 : (Number.isInteger(g.revision) && g.revision >= 0 ? g.revision : (errors.push("graph.revision must be a non-negative integer"), 0));
  const updatedAt = readTimestamp(g.updatedAt, undefined, "graph.updatedAt", errors);
  if (!Array.isArray(g.items)) return (errors.push("graph.items must be an array"), null);
  const items = [];
  for (let i = 0; i < Math.min(g.items.length, MAX_ITEMS); i += 1) {
    const it = g.items[i];
    if (!isPlain(it)) { errors.push(`graph.items[${i}] must be an object`); continue; }
    const id = readStr(it, "id", MAX_ID_LEN, errors, { required: true });
    const title = readStr(it, "title", MAX_LABEL_LEN, errors, { required: true });
    const status = typeof it.status === "string" ? it.status.trim() : "";
    if (!VALID_TASK_STATUSES.has(status)) errors.push(`graph.items[${i}].status is invalid`);
    const owner = readStr(it, "owner", 64, errors);
    const blockedBy = readStrList(it.blockedBy, `graph.items[${i}].blockedBy`, MAX_ID_LEN, errors);
    const evidence = readStr(it, "evidence", 1024, errors, { singleLine: false });
    const itemUpdatedAt = readTimestamp(it.updatedAt, updatedAt, `graph.items[${i}].updatedAt`, errors);
    items.push({ id, title, status, ...(owner ? { owner } : {}), blockedBy, ...(evidence ? { evidence } : {}), updatedAt: itemUpdatedAt });
  }
  return { graph: { schemaVersion: 1, sessionId, ...(objective ? { objective } : {}), ...(focus ? { focus } : {}), items, revision, updatedAt } };
}

function readOptionalNonNegNum(val, field, errors, intOnly = false) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || (intOnly && !Number.isInteger(val))) {
    errors.push(`${field} must be a non-negative ${intOnly ? "integer" : "number"}`);
    return undefined;
  }
  return val;
}

function normalizeSwarmUpdate(raw, errors) {
  const swarmId = readStr(raw, "swarmId", MAX_ID_LEN, errors, { required: true });
  const cwd = readStr(raw, "cwd", 512, errors);
  const title = readStr(raw, "title", MAX_LABEL_LEN, errors);
  const status = readStr(raw, "status", 64, errors);
  const headSeq = readOptionalNonNegNum(raw.headSeq, "headSeq", errors, true);
  const totalCostUsd = readOptionalNonNegNum(raw.totalCostUsd, "totalCostUsd", errors);
  const budgetUsd = readOptionalNonNegNum(raw.budgetUsd ?? raw.maxCostUsd, "budgetUsd", errors);
  if (raw.workers !== undefined && !Array.isArray(raw.workers)) return (errors.push("workers must be an array"), null);
  const workers = [];
  for (let i = 0; i < Math.min((raw.workers ?? []).length, MAX_ITEMS); i += 1) {
    const w = raw.workers[i];
    if (!isPlain(w)) { errors.push(`workers[${i}] must be an object`); continue; }
    const name = readStr(w, "name", 64, errors, { required: true });
    const state = typeof w.state === "string" ? w.state.trim() : "";
    if (!VALID_WORKER_STATES.has(state)) errors.push(`workers[${i}].state is invalid`);
    const sessionId = readStr(w, "sessionId", MAX_ID_LEN, errors);
    const model = readStr(w, "model", MAX_ID_LEN, errors);
    const workspace = readStr(w, "workspace", MAX_LABEL_LEN, errors);
    const taskSummary = readStr(w, "taskSummary", MAX_LABEL_LEN, errors);
    const updatedAt = w.updatedAt !== undefined ? readTimestamp(w.updatedAt, undefined, `workers[${i}].updatedAt`, errors) : undefined;
    workers.push({
      name,
      state,
      ...(sessionId ? { sessionId } : {}),
      ...(model ? { model } : {}),
      ...(workspace ? { workspace } : {}),
      ...(taskSummary ? { taskSummary } : {}),
      ...(updatedAt ? { updatedAt } : {})
    });
  }
  return {
    swarmId,
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(headSeq !== undefined ? { headSeq } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    workers
  };
}

function normalizeSwarmBoardMessage(raw, errors) {
  const swarmId = readStr(raw, "swarmId", MAX_ID_LEN, errors);
  if (!Number.isInteger(raw.seq) || raw.seq < 0) errors.push("seq must be a non-negative integer");
  const agent = readStr(raw, "agent", 64, errors, { required: true });
  const text = readStr(raw, "text", MAX_TEXT_LEN, errors, { required: true, singleLine: false });
  const mentions = raw.mentions !== undefined ? readStrList(raw.mentions, "mentions", 64, errors) : undefined;
  const msgKind = readStr(raw, "msgKind", 64, errors);
  return { ...(swarmId ? { swarmId } : {}), seq: Number.isInteger(raw.seq) ? raw.seq : 0, agent, text, ...(mentions?.length ? { mentions } : {}), ...(msgKind ? { msgKind } : {}) };
}

function normalizeCheckpointCreated(raw, errors) {
  const checkpointId = readStr(raw, "checkpointId", MAX_ID_LEN, errors, { required: true });
  const sessionId = readStr(raw, "sessionId", MAX_ID_LEN, errors);
  const label = readStr(raw, "label", MAX_LABEL_LEN, errors);
  const reason = readStr(raw, "reason", 512, errors, { singleLine: false });
  const files = raw.files !== undefined ? readStrList(raw.files, "files", 512, errors) : undefined;
  const backend = readStr(raw, "backend", 64, errors);
  return { checkpointId, ...(sessionId ? { sessionId } : {}), ...(label ? { label } : {}), ...(reason ? { reason } : {}), ...(files ? { files } : {}), ...(backend ? { backend } : {}) };
}

function normalizeNotice(raw,errors) {
  return {title:readStr(raw,"title",150,errors,{required:true}),body:readStr(raw,"body",1800,errors,{required:true,singleLine:false})};
}

const KIND_NORMALIZERS = { "notification.dispatch": normalizeNotice, "todo.snapshot": normalizeTodoSnapshot, "swarm.update": normalizeSwarmUpdate, "swarm.board_message": normalizeSwarmBoardMessage, "checkpoint.created": normalizeCheckpointCreated };

/**
 * 校验并规范化工作区事件，同时执行明文凭据脱敏与字段有界截断。
 * @param {unknown} raw
 * @param {{ throwOnError?: boolean }} [options]
 * @returns {{ ok: boolean; valid: boolean; errors: string[]; event: Record<string, unknown> | null }}
 */
export function validateWorkspaceEvent(raw, options = {}) {
  const errors = [];
  if (!isPlain(raw)) {
    const msg = "Workspace event must be a plain object";
    if (options?.throwOnError) throw new Error(msg);
    return { ok: false, valid: false, errors: [msg], event: null };
  }
  if (raw.version !== undefined && raw.version !== WORKSPACE_EVENT_PROTOCOL_VERSION) errors.push(`version must be ${WORKSPACE_EVENT_PROTOCOL_VERSION}`);
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (!VALID_KINDS.has(kind)) errors.push(`kind must be one of: ${WORKSPACE_EVENT_KINDS.join(", ")}`);
  const body = VALID_KINDS.has(kind) ? KIND_NORMALIZERS[kind](raw, errors) : null;
  const createdAt = readTimestamp(raw.createdAt, kind === "todo.snapshot" ? body?.graph?.updatedAt : undefined, "createdAt", errors);
  if (errors.length > 0 || !body) {
    if (options?.throwOnError) throw new Error(`Invalid workspace event: ${errors.join("; ")}`);
    return { ok: false, valid: false, errors, event: null };
  }
  return { ok: true, valid: true, errors: [], event: { version: WORKSPACE_EVENT_PROTOCOL_VERSION, kind, ...body, createdAt } };
}

/**
 * 将工作区事件编码为 `equaxis.event:v1:<json>` 状态字符串。
 * @param {unknown} event
 * @returns {string}
 */
export function encodeWorkspaceEvent(event) {
  const checked = validateWorkspaceEvent(event);
  if (!checked.ok || !checked.event) throw new Error(`Invalid workspace event: ${checked.errors.join("; ")}`);
  return `${WORKSPACE_EVENT_STATUS_PREFIX}${JSON.stringify(checked.event)}`;
}

/**
 * 解码 `equaxis.event:v1:<json>` 状态字符串（支持单参数编码串或 `(statusKey, statusText)` 双参数）。
 * 载荷非法、前缀不匹配、超出体积上限或校验失败时安全返回 `null`。
 * @param {unknown} rawOrKey
 * @param {unknown} [maybeStatusText]
 * @returns {Record<string, unknown> | null}
 */
export function decodeWorkspaceEvent(rawOrKey, maybeStatusText) {
  let statusText = rawOrKey;
  if (arguments.length >= 2) {
    if (rawOrKey !== WORKSPACE_EVENT_STATUS_KEY) return null;
    statusText = maybeStatusText;
  }
  if (typeof statusText !== "string") return null;
  const trimmed = statusText.trim();
  if (!trimmed || trimmed.length > MAX_STATUS_TEXT_LEN || !trimmed.startsWith(WORKSPACE_EVENT_STATUS_PREFIX)) return null;
  const jsonPart = trimmed.slice(WORKSPACE_EVENT_STATUS_PREFIX.length).trim();
  if (!jsonPart) return null;
  let parsed;
  try {
    parsed = JSON.parse(jsonPart);
  } catch {
    // catch-ok: 畸形状态字符串按协议无效丢弃并返回 null
    return null;
  }
  const checked = validateWorkspaceEvent(parsed);
  return checked.ok ? checked.event : null;
}
