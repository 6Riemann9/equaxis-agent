import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import { normalizeTodoLifecycle, normalizeTodoPriority } from "#protocol/personal-space";
import { containsSecretInValue } from "#protocol/secrets";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pauseSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // bounded wait on Windows rename lock
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 6) throw err;
        pauseSyncMs(attempt * 8);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function resolvePersonalTodosPath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return resolvePersonalDataPath("todos.json", { homeDir, env, platform });
}

function readTodosUnsafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, todos: [] };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.todos)) {
    throw new Error("Invalid personal todos store format");
  }
  return { schemaVersion: 1, todos: raw.todos };
}

function parseOptionalIso(value) {
  if (value === undefined || value === null || value === "") return null;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO-8601 timestamp: ${value}`);
  }
  return new Date(ms).toISOString();
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map((item) => (typeof item === "string" ? item.trim().slice(0, 40) : ""))
        .filter(Boolean)
    )
  ).slice(0, 16);
}

/**
 * 创建跨会话稳定的个人待办（不绑定任何 Git 目录或单次 sessionId）。
 */
export async function createPersonalTodo(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  input
) {
  if (containsSecretInValue(input)) {
    throw new Error("Credentials cannot be stored in personal todos");
  }
  const title = typeof input?.title === "string" ? input.title.trim().slice(0, 200) : "";
  if (!title) {
    throw new Error("Personal todo title is required");
  }
  const filePath = resolvePersonalTodosPath({ homeDir, env, platform });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

  return withFileLease(`${filePath}.lock`, () => {
    const store = readTodosUnsafe(filePath);
    const todo = {
      id: `ptodo-${randomUUID()}`,
      title,
      note: typeof input?.note === "string" ? input.note.trim().slice(0, 2000) : "",
      priority: normalizeTodoPriority(input?.priority, "normal"),
      lifecycle: normalizeTodoLifecycle(input?.lifecycle, "open"),
      dueAt: parseOptionalIso(input?.dueAt),
      followUpAt: parseOptionalIso(input?.followUpAt),
      waitCondition: typeof input?.waitCondition === "string" ? input.waitCondition.trim().slice(0, 300) : "",
      tags: normalizeTags(input?.tags),
      sourceRef: typeof input?.sourceRef === "string" ? input.sourceRef.trim().slice(0, 256) : "",
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null
    };
    if (todo.lifecycle === "done") todo.completedAt = nowIso;
    store.todos.push(todo);
    atomicWriteJson(filePath, store);
    return todo;
  });
}

/** 更新跨会话个人待办与持续跟进状态。 */
export async function updatePersonalTodo(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  input
) {
  if (containsSecretInValue(input)) {
    throw new Error("Credentials cannot be stored in personal todos");
  }
  const id = typeof input?.id === "string" ? input.id.trim() : "";
  if (!id) throw new Error("Personal todo id is required");
  const filePath = resolvePersonalTodosPath({ homeDir, env, platform });
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

  return withFileLease(`${filePath}.lock`, () => {
    const store = readTodosUnsafe(filePath);
    const todo = store.todos.find((item) => item.id === id);
    if (!todo) throw new Error(`Personal todo not found: ${id}`);
    if (typeof input.title === "string" && input.title.trim()) {
      todo.title = input.title.trim().slice(0, 200);
    }
    if (typeof input.note === "string") {
      todo.note = input.note.trim().slice(0, 2000);
    }
    if (input.priority !== undefined) {
      todo.priority = normalizeTodoPriority(input.priority, todo.priority);
    }
    if (input.lifecycle !== undefined) {
      todo.lifecycle = normalizeTodoLifecycle(input.lifecycle, todo.lifecycle);
      todo.completedAt = todo.lifecycle === "done" ? nowIso : null;
    }
    if (Object.hasOwn(input, "dueAt")) {
      todo.dueAt = parseOptionalIso(input.dueAt);
    }
    if (Object.hasOwn(input, "followUpAt")) {
      todo.followUpAt = parseOptionalIso(input.followUpAt);
    }
    if (typeof input.waitCondition === "string") {
      todo.waitCondition = input.waitCondition.trim().slice(0, 300);
    }
    if (Array.isArray(input.tags)) {
      todo.tags = normalizeTags(input.tags);
    }
    todo.updatedAt = nowIso;
    atomicWriteJson(filePath, store);
    return todo;
  });
}

/** 删除跨会话个人待办。 */
export async function deletePersonalTodo(
  { homeDir, env = process.env, platform = process.platform } = {},
  { id } = {}
) {
  const filePath = resolvePersonalTodosPath({ homeDir, env, platform });
  if (!fs.existsSync(filePath)) return { id, deleted: false };
  return withFileLease(`${filePath}.lock`, () => {
    const store = readTodosUnsafe(filePath);
    const idx = store.todos.findIndex((item) => item.id === id);
    if (idx < 0) return { id, deleted: false };
    store.todos.splice(idx, 1);
    atomicWriteJson(filePath, store);
    return { id, deleted: true };
  });
}

/** 查询个人待办列表（支持筛选到期需要主动追问的持续任务）。 */
export function listPersonalTodos(
  { homeDir, env = process.env, platform = process.platform } = {},
  { lifecycle, includeClosed = false, dueFollowUpOnly = false, tag, now = new Date() } = {}
) {
  const filePath = resolvePersonalTodosPath({ homeDir, env, platform });
  const store = readTodosUnsafe(filePath);
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  let rows = store.todos.slice();
  if (lifecycle) {
    rows = rows.filter((item) => item.lifecycle === lifecycle);
  } else if (!includeClosed) {
    rows = rows.filter((item) => item.lifecycle !== "done" && item.lifecycle !== "cancelled");
  }
  if (tag) {
    rows = rows.filter((item) => Array.isArray(item.tags) && item.tags.includes(tag));
  }
  if (dueFollowUpOnly) {
    rows = rows.filter((item) => {
      if (item.lifecycle === "done" || item.lifecycle === "cancelled") return false;
      const ms = Date.parse(item.followUpAt ?? "");
      return Number.isFinite(ms) && ms <= nowMs;
    });
  }
  const rank = { urgent: 0, high: 1, normal: 2, low: 3 };
  return rows.sort((a, b) => {
    const pDiff = (rank[a.priority] ?? 2) - (rank[b.priority] ?? 2);
    if (pDiff !== 0) return pDiff;
    return Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0);
  });
}
