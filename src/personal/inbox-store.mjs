import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import { PA_INBOX_KINDS, normalizeDeliveryMode } from "#protocol/personal-space";
import { redactSecretText } from "#protocol/secrets";

const MAX_INBOX_ITEMS = 2000;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pauseSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy-wait bounded to a few ms for Windows rename retry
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

export function resolveInboxFilePath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return resolvePersonalDataPath("inbox.json", { homeDir, env, platform });
}

function readInboxFileUnsafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, items: [] };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) {
    return { schemaVersion: 1, items: [] };
  }
  return { schemaVersion: 1, items: raw.items };
}

/**
 * 向 PA 统一收件箱追加脱敏条目（支持按 `dedupKey` 幂等防重，有界保留最近 2000 条）。
 */
export async function appendInboxItem(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  input
) {
  const title = redactSecretText(String(input?.title ?? "").trim(), { mode: "full" }).slice(0, 160);
  const body = redactSecretText(String(input?.body ?? "").trim(), { mode: "full" }).slice(0, 2000);
  if (!title) {
    throw new Error("Inbox item title is required");
  }
  const rawKind = typeof input?.kind === "string" ? input.kind.trim().toLowerCase() : "system";
  const kind = PA_INBOX_KINDS.includes(rawKind) ? rawKind : "system";
  const deliveryMode = normalizeDeliveryMode(input?.deliveryMode, "digest_later");
  const dedupKey = typeof input?.dedupKey === "string" && input.dedupKey.trim() ? input.dedupKey.trim().slice(0, 128) : null;
  const filePath = resolveInboxFilePath({ homeDir, env, platform });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });

  return withFileLease(`${filePath}.lock`, () => {
    const store = readInboxFileUnsafe(filePath);
    if (dedupKey) {
      const existing = store.items.find((item) => item.dedupKey === dedupKey);
      if (existing) {
        return { item: existing, deduplicated: true };
      }
    }
    const createdAt = (now instanceof Date ? now : new Date(now)).toISOString();
    const item = {
      id: `inb-${randomUUID()}`,
      kind,
      title,
      body,
      deliveryMode,
      read: false,
      readAt: null,
      ...(dedupKey ? { dedupKey } : {}),
      ...(typeof input?.sourceRef === "string" && input.sourceRef.trim() ? { sourceRef: input.sourceRef.trim().slice(0, 256) } : {}),
      ...(typeof input?.relatedId === "string" && input.relatedId.trim() ? { relatedId: input.relatedId.trim().slice(0, 128) } : {}),
      createdAt
    };
    store.items.push(item);
    if (store.items.length > MAX_INBOX_ITEMS) {
      store.items = store.items.slice(store.items.length - MAX_INBOX_ITEMS);
    }
    atomicWriteJson(filePath, store);
    return { item, deduplicated: false };
  });
}

/** 查询 PA 统一收件箱（默认按最新倒序返回）。 */
export function listInboxItems(
  { homeDir, env = process.env, platform = process.platform } = {},
  { kind, unreadOnly = false, deliveryMode, limit = 50 } = {}
) {
  const filePath = resolveInboxFilePath({ homeDir, env, platform });
  const store = readInboxFileUnsafe(filePath);
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
  let items = store.items.slice().reverse();
  if (kind) items = items.filter((item) => item.kind === kind);
  if (unreadOnly) items = items.filter((item) => !item.read);
  if (deliveryMode) items = items.filter((item) => item.deliveryMode === deliveryMode);
  return items.slice(0, cap);
}

/** 标记收件箱单条或全部条目为已读。 */
export async function markInboxRead(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  { id, all = false } = {}
) {
  const filePath = resolveInboxFilePath({ homeDir, env, platform });
  if (!fs.existsSync(filePath)) return { updated: 0 };
  return withFileLease(`${filePath}.lock`, () => {
    const store = readInboxFileUnsafe(filePath);
    const readAt = (now instanceof Date ? now : new Date(now)).toISOString();
    let updated = 0;
    for (const item of store.items) {
      if ((all || item.id === id) && !item.read) {
        item.read = true;
        item.readAt = readAt;
        updated += 1;
      }
    }
    if (updated > 0) atomicWriteJson(filePath, store);
    return { updated };
  });
}
