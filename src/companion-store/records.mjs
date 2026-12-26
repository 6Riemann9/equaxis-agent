import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { assertSafePathSegments } from "#protocol/path-safety";
import { renameSyncWithRetry } from "#sandbox/workspace-guard";

export const TASK_STATUSES = ["pending", "running", "cancelling", "done", "failed", "cancelled"];
export const MAX_ATTEMPTS = 3;
export const MIN_ROUTINE_INTERVAL_MS = 60_000;
export const DEFAULT_COMPANION_DIR = ".equaxis/companion";
export const CREDENTIAL_PREFIX = "eqc1_";

const WINDOWS_TRANSIENT_READ_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const READ_RETRY_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
const ACTIVE_IN_PROCESS_WORKERS = new Map();

function normalizeStoreRootKey(rootDir) {
  const resolved = path.resolve(String(rootDir ?? ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pauseBriefMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (READ_RETRY_BUF) {
    try {
      Atomics.wait(READ_RETRY_BUF, 0, 0, ms);
      return;
    } catch {
      // catch-ok: Atomics.wait may be disallowed on restricted threads
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

export function registerActiveCompanionWorker(rootDir) {
  const key = normalizeStoreRootKey(rootDir);
  ACTIVE_IN_PROCESS_WORKERS.set(key, (ACTIVE_IN_PROCESS_WORKERS.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (ACTIVE_IN_PROCESS_WORKERS.get(key) ?? 1) - 1;
    if (next <= 0) ACTIVE_IN_PROCESS_WORKERS.delete(key);
    else ACTIVE_IN_PROCESS_WORKERS.set(key, next);
  };
}

export function hasLiveCompanionWorker(rootDir) {
  const key = normalizeStoreRootKey(rootDir);
  if ((ACTIVE_IN_PROCESS_WORKERS.get(key) ?? 0) > 0) return true;
  const workerFile = path.join(path.resolve(String(rootDir)), "worker.json");
  try {
    if (!fs.existsSync(workerFile)) return false;
    const parsed = JSON.parse(fs.readFileSync(workerFile, "utf8"));
    const pid = Number(parsed?.pid);
    return Number.isSafeInteger(pid) && pid > 0 && isPidAlive(pid);
  } catch {
    return false;
  }
}

export function cleanStaleWorkerPidFile(rootDir) {
  const workerFile = path.join(path.resolve(String(rootDir)), "worker.json");
  try {
    if (!fs.existsSync(workerFile)) return false;
    const parsed = JSON.parse(fs.readFileSync(workerFile, "utf8"));
    const pid = Number(parsed?.pid);
    if (Number.isSafeInteger(pid) && pid > 0 && isPidAlive(pid)) return false;
    fs.rmSync(workerFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

const VALID_TASK_ID_RE = /^[A-Za-z0-9-]+$/;

export function assertValidTaskId(taskId) {
  if (typeof taskId !== "string" || !VALID_TASK_ID_RE.test(taskId)) {
    throw new Error(`invalid taskId: "${String(taskId ?? "")}"`);
  }
  return taskId;
}

export function nowIso() {
  return new Date().toISOString();
}

export function mintCredentialValue() {
  const value = `${CREDENTIAL_PREFIX}${randomUUID().replace(/-/g, "")}${randomUUID().slice(0, 12).replace(/-/g, "")}`;
  return { value, digest: createHash("sha256").update(value).digest("hex") };
}

export function atomicWriteJson(file, data, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify(data, null, 2),
      mode !== undefined ? { encoding: "utf8", mode } : "utf8"
    );
    renameSyncWithRetry(tmp, file, { maxAttempts: 10, baseDelayMs: 10 });
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // catch-ok: 原子写入失败后清理临时文件属于 best-effort，主异常继续上抛
    }
    throw err;
  }
}

export function fileStamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch {
    try {
      const stat = fs.statSync(file);
      return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch {
      return "missing";
    }
  }
}

export function readJson(file, fallback) {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return fallback;
      if (process.platform === "win32" && WINDOWS_TRANSIENT_READ_CODES.has(error?.code) && attempt < maxAttempts) {
        pauseBriefMs(10 * attempt);
        continue;
      }
      throw new Error(`companion store: cannot parse ${file}: ${error?.message ?? error}`);
    }
  }
  return fallback;
}

export function parseOptionalBudgetUsd(raw, label = "budgetUsd") {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number (got "${raw}")`);
  }
  return Number(value.toFixed(6));
}

export function sanitizeBudget(input) {
  return {
    teamBudgetUsd: parseOptionalBudgetUsd(input?.teamBudgetUsd, "teamBudgetUsd"),
    updatedAt: typeof input?.updatedAt === "string" && input.updatedAt ? input.updatedAt : null
  };
}

export function sanitizeTeammate(input, existing = null) {
  const name = String(input?.name ?? existing?.name ?? "").trim();
  if (!name) throw new Error("teammate name is required");
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
    throw new Error(`teammate name must be kebab-case (letters, digits, -, _): got "${name}"`);
  }
  const hasBudget = input && Object.prototype.hasOwnProperty.call(input, "budgetUsd") && input.budgetUsd !== undefined;
  const rawBudget = hasBudget ? input.budgetUsd : existing?.budgetUsd;
  const hasHiredBy = input && Object.prototype.hasOwnProperty.call(input, "hiredBy") && input.hiredBy !== undefined;
  const rawHiredBy = hasHiredBy ? input.hiredBy : existing?.hiredBy;
  const hiredBy = typeof rawHiredBy === "string" && rawHiredBy.trim() ? rawHiredBy.trim() : null;
  const workspace = String(input?.workspace ?? existing?.workspace ?? name).trim();
  if (!workspace) throw new Error("teammate workspace is required");
  assertSafePathSegments(workspace, { allowAbsolute: false, rejectTraversal: true, rejectUnc: true });
  return {
    id: existing?.id ?? (typeof input?.id === "string" && input.id ? input.id : randomUUID()),
    name,
    persona: String(input?.persona ?? existing?.persona ?? "").trim(),
    workspace,
    model: input?.model ?? existing?.model ?? null,
    budgetUsd: parseOptionalBudgetUsd(rawBudget, "teammate budgetUsd"),
    hiredBy,
    sessionId: input?.sessionId ?? existing?.sessionId ?? null,
    createdAt: existing?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    stats: {
      completed: (existing?.stats ?? input?.stats)?.completed ?? 0,
      failed: (existing?.stats ?? input?.stats)?.failed ?? 0,
      totalTokens: (existing?.stats ?? input?.stats)?.totalTokens ?? 0,
      totalCostUsd: (existing?.stats ?? input?.stats)?.totalCostUsd ?? 0
    }
  };
}

export function sanitizeMessage(input) {
  const text = String(input?.text ?? "").trim();
  const to = String(input?.to ?? "").trim();
  if (!text) throw new Error("message text is required");
  if (!to) throw new Error("message recipient is required");
  return {
    id: input?.id ?? randomUUID(),
    from: String(input?.from ?? "human").trim() || "human",
    to,
    text: text.slice(0, 8000),
    at: input?.at ?? nowIso(),
    readAt: input?.readAt ?? null
  };
}

export function sanitizeRoutine(input, teammates = null) {
  const teammate = String(input?.teammate ?? "").trim();
  const instruction = String(input?.instruction ?? "").trim();
  const everyMs = Number(input?.everyMs);
  if (!instruction) throw new Error("routine instruction is required");
  if (!Number.isFinite(everyMs) || everyMs < MIN_ROUTINE_INTERVAL_MS) {
    throw new Error(`routine interval must be at least ${MIN_ROUTINE_INTERVAL_MS}ms`);
  }
  if (teammates && !teammates.some((t) => t.name === teammate)) {
    throw new Error(`routine teammate "${teammate}" not found`);
  }
  return {
    id: input?.id ?? randomUUID(),
    teammate,
    instruction,
    everyMs,
    enabled: input?.enabled !== false,
    lastRunAt: input?.lastRunAt ?? null,
    lastTaskId: input?.lastTaskId ?? null,
    createdAt: input?.createdAt ?? nowIso()
  };
}

export function sanitizeTask(input) {
  const instruction = String(input?.instruction ?? "").trim();
  if (!instruction) throw new Error("task instruction is required");
  const status = input?.status && TASK_STATUSES.includes(input.status) ? input.status : "pending";
  return {
    id: input?.id ?? randomUUID(),
    teammateId: String(input?.teammateId ?? ""),
    instruction,
    status,
    priority: Number.isFinite(input?.priority) ? Number(input.priority) : 0,
    createdAt: input?.createdAt ?? nowIso(),
    startedAt: input?.startedAt ?? null,
    finishedAt: input?.finishedAt ?? null,
    result: input?.result ?? null,
    error: input?.error ?? null,
    attempts: Number.isFinite(input?.attempts) ? Number(input.attempts) : 0,
    runSource: input?.runSource ?? "user",
    ...(input?.usage ? { usage: input.usage } : {}),
    ...(input?.handoff ? { handoff: input.handoff } : {}),
    ...(Number.isInteger(input?.delegationDepth) && input.delegationDepth > 0
      ? { delegationDepth: input.delegationDepth }
      : {}),
    ...(typeof input?.parentTaskId === "string" && input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
    ...(typeof input?.delegatedFrom === "string" && input.delegatedFrom ? { delegatedFrom: input.delegatedFrom } : {}),
    ...(input?.artifacts ? { artifacts: input.artifacts } : {}),
    ...(input?.cancelRequestedAt ? { cancelRequestedAt: input.cancelRequestedAt } : {})
  };
}
