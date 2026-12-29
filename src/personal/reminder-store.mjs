import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import { normalizeDeliveryMode } from "#protocol/personal-space";
import {
  computeNextRunAt,
  isOneShotSchedule,
  normalizeOneShotSchedule,
  parseOneShotAtMs,
  validateScheduleExpression
} from "#protocol/schedule-spec";
import { containsSecretInValue } from "#protocol/secrets";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pauseSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // bounded retry wait on Windows rename lock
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

export function resolveRemindersFilePath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return resolvePersonalDataPath("reminders.json", { homeDir, env, platform });
}

function readRemindersUnsafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, reminders: [] };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.reminders)) {
    throw new Error("Invalid reminders store format");
  }
  return { schemaVersion: 1, reminders: raw.reminders };
}

function resolveNowDate(now) {
  return now instanceof Date ? now : new Date(now ?? Date.now());
}

/**
 * 创建独立零 LLM 提醒（不要求模型在线或任何 USD 预算）。
 * 支持一次性 `in <N>s|m|h|d` / `at <ISO-8601>`，以及循环 5 段 Cron / `every <N>m|h`。
 */
export async function createReminder(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  input
) {
  if (containsSecretInValue(input)) {
    throw new Error("Credentials cannot be stored in a reminder");
  }
  const title = typeof input?.title === "string" ? input.title.trim().slice(0, 150) : "";
  if (!title) {
    throw new Error("Reminder title is required");
  }
  const note = typeof input?.note === "string" ? input.note.trim().slice(0, 1000) : "";
  const rawSchedule = typeof input?.schedule === "string" ? input.schedule.trim() : "";
  const check = validateScheduleExpression(rawSchedule, { allowOneShot: true });
  if (!check.ok) {
    throw new Error(check.error);
  }
  const nowDate = resolveNowDate(now);
  const oneShot = isOneShotSchedule(rawSchedule);
  const normalizedSchedule = oneShot ? normalizeOneShotSchedule(rawSchedule, nowDate) : rawSchedule;
  if (!normalizedSchedule) {
    throw new Error(`Invalid one-shot reminder schedule: ${rawSchedule}`);
  }
  const dueAt = oneShot
    ? new Date(parseOneShotAtMs(normalizedSchedule)).toISOString()
    : computeNextRunAt(normalizedSchedule, nowDate);
  if (!dueAt) {
    throw new Error(`Unable to compute next trigger time for schedule: ${rawSchedule}`);
  }

  const filePath = resolveRemindersFilePath({ homeDir, env, platform });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  return withFileLease(`${filePath}.lock`, () => {
    const store = readRemindersUnsafe(filePath);
    const createdAt = nowDate.toISOString();
    const reminder = {
      id: `rem-${randomUUID()}`,
      title,
      note,
      schedule: normalizedSchedule,
      oneShot,
      dueAt,
      status: "pending",
      deliveryMode: normalizeDeliveryMode(input?.deliveryMode, "interrupt_now"),
      fireCount: 0,
      snoozeCount: 0,
      lastFiredAt: null,
      ackedAt: null,
      ...(typeof input?.todoId === "string" && input.todoId.trim() ? { todoId: input.todoId.trim().slice(0, 128) } : {}),
      ...(typeof input?.sourceRef === "string" && input.sourceRef.trim() ? { sourceRef: input.sourceRef.trim().slice(0, 256) } : {}),
      createdAt,
      updatedAt: createdAt
    };
    store.reminders.push(reminder);
    atomicWriteJson(filePath, store);
    return reminder;
  });
}

/** 读取提醒列表。 */
export function listReminders(
  { homeDir, env = process.env, platform = process.platform } = {},
  { status, includeCompleted = false } = {}
) {
  const filePath = resolveRemindersFilePath({ homeDir, env, platform });
  const store = readRemindersUnsafe(filePath);
  let rows = store.reminders.slice();
  if (status) {
    rows = rows.filter((r) => r.status === status);
  } else if (!includeCompleted) {
    rows = rows.filter((r) => r.status !== "acked" && r.status !== "cancelled");
  }
  return rows.sort((a, b) => Date.parse(a.dueAt || 0) - Date.parse(b.dueAt || 0));
}

/**
 * 原子认领全部到期提醒（防多进程/重入双发）。
 * 一次性提醒认领后标记 `fired`；循环提醒记录本次触发并立即推进下一次 `dueAt` 保持 `pending`。
 */
export async function claimDueReminders({
  homeDir,
  env = process.env,
  platform = process.platform,
  now = new Date()
} = {}) {
  const filePath = resolveRemindersFilePath({ homeDir, env, platform });
  if (!fs.existsSync(filePath)) return [];
  const nowDate = resolveNowDate(now);
  const nowMs = nowDate.getTime();
  const firedIso = nowDate.toISOString();

  return withFileLease(`${filePath}.lock`, () => {
    const store = readRemindersUnsafe(filePath);
    const claimed = [];
    let mutated = false;
    for (const rem of store.reminders) {
      if (rem.status !== "pending" && rem.status !== "snoozed") continue;
      const dueMs = Date.parse(rem.dueAt ?? "");
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

      const fireSeq = (Number(rem.fireCount) || 0) + 1;
      rem.fireCount = fireSeq;
      rem.lastFiredAt = firedIso;
      rem.updatedAt = firedIso;
      if (rem.oneShot) {
        rem.status = "fired";
      } else {
        const nextDue = computeNextRunAt(rem.schedule, nowDate, firedIso);
        if (nextDue) {
          rem.dueAt = nextDue;
          rem.status = "pending";
        } else {
          rem.status = "fired";
        }
      }
      claimed.push({
        ...rem,
        claimedFireSeq: fireSeq,
        claimedAt: firedIso
      });
      mutated = true;
    }
    if (mutated) {
      atomicWriteJson(filePath, store);
    }
    return claimed;
  });
}

/** 推迟提醒（如 `in 15m` / `in 1h` / `at <ISO>`）。 */
export async function snoozeReminder(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  { id, delay = "in 15m" } = {}
) {
  const nowDate = resolveNowDate(now);
  const normalized = normalizeOneShotSchedule(delay, nowDate);
  if (!normalized) {
    throw new Error(`Invalid snooze target: ${delay}`);
  }
  const nextDueAt = new Date(parseOneShotAtMs(normalized)).toISOString();
  const filePath = resolveRemindersFilePath({ homeDir, env, platform });
  return withFileLease(`${filePath}.lock`, () => {
    const store = readRemindersUnsafe(filePath);
    const rem = store.reminders.find((r) => r.id === id);
    if (!rem) throw new Error(`Reminder not found: ${id}`);
    if (rem.status === "cancelled") throw new Error("Cannot snooze a cancelled reminder");
    rem.dueAt = nextDueAt;
    rem.status = "snoozed";
    rem.snoozeCount = (Number(rem.snoozeCount) || 0) + 1;
    rem.updatedAt = nowDate.toISOString();
    atomicWriteJson(filePath, store);
    return rem;
  });
}

/** 确认完成提醒。 */
export async function ackReminder(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  { id } = {}
) {
  const nowDate = resolveNowDate(now);
  const filePath = resolveRemindersFilePath({ homeDir, env, platform });
  return withFileLease(`${filePath}.lock`, () => {
    const store = readRemindersUnsafe(filePath);
    const rem = store.reminders.find((r) => r.id === id);
    if (!rem) throw new Error(`Reminder not found: ${id}`);
    rem.status = "acked";
    rem.ackedAt = nowDate.toISOString();
    rem.updatedAt = rem.ackedAt;
    atomicWriteJson(filePath, store);
    return rem;
  });
}

/** 取消提醒。 */
export async function cancelReminder(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  { id } = {}
) {
  const nowDate = resolveNowDate(now);
  const filePath = resolveRemindersFilePath({ homeDir, env, platform });
  return withFileLease(`${filePath}.lock`, () => {
    const store = readRemindersUnsafe(filePath);
    const rem = store.reminders.find((r) => r.id === id);
    if (!rem) throw new Error(`Reminder not found: ${id}`);
    rem.status = "cancelled";
    rem.updatedAt = nowDate.toISOString();
    atomicWriteJson(filePath, store);
    return rem;
  });
}
