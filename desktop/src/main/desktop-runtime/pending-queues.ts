import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import { queueSnapshot, type PendingQueue, type SaveQueue, type SaveResult, type StoredQueue } from "../../shared/pending-queues.js";
import { atomicWriteJsonFile } from "../extras/shared.js";
import { readDesktopSettings } from "../settings/settings.js";

const TTL = 24 * 60 * 60 * 1000;
const MAX_BYTES = 4 * 1024 * 1024;

function safeSnapshot(snapshot: PendingQueue): PendingQueue | null {
  const row = queueSnapshot(snapshot, snapshot?.items);
  if (!row || !path.isAbsolute(row.cwd) || !path.isAbsolute(row.path) || !row.path.endsWith(".jsonl")) return null;
  // A redacted prompt has a different meaning. Exclude the entire queue instead.
  if (row.items.some(({ text }) => redactSecretText(text, { mode: "full" }) !== text)) return null;
  return row;
}

export function pendingQueueFile(settingsFile: string) {
  return path.join(path.dirname(settingsFile), "desktop-pending-queues.json");
}

export function purgePendingQueues(settingsFile: string) {
  fs.rmSync(pendingQueueFile(settingsFile), { force: true });
}

function writeQueues(settingsFile: string, rows: StoredQueue[]) {
  if (!rows.length) return purgePendingQueues(settingsFile);
  const data = { version: 1, rows };
  if (rows.length > 100 || Buffer.byteLength(JSON.stringify(data, null, 2)) + 1 > MAX_BYTES) {
    throw new Error("Pending queue storage limit exceeded");
  }
  // The existing writer creates an exclusive 0600 sibling before atomic rename.
  atomicWriteJsonFile(pendingQueueFile(settingsFile), data);
}

export function getPendingQueues(settingsFile: string): StoredQueue[] {
  if (!readDesktopSettings(settingsFile).code.recoverTextQueueOnReload) {
    purgePendingQueues(settingsFile);
    return [];
  }
  return readQueues(settingsFile);
}

function readQueues(settingsFile: string): StoredQueue[] {
  const file = pendingQueueFile(settingsFile);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("Invalid pending queue storage");
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Never include JSON fragments from a private message in the RPC error.
    throw new Error("Cannot read desktop-pending-queues.json");
  }
  if (data?.version !== 1 || !Array.isArray(data.rows)) throw new Error("Invalid desktop-pending-queues.json");
  const rows: StoredQueue[] = [];
  const seen = new Set<string>();
  const now = Date.now();
  for (const entry of data.rows) {
    if (!entry || typeof entry.revision !== "string" || !entry.revision ||
        !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now || entry.expiresAt > now + TTL) continue;
    const snapshot = safeSnapshot(entry.snapshot);
    if (!snapshot || seen.has(snapshot.id)) continue;
    seen.add(snapshot.id);
    rows.push({ snapshot, revision: entry.revision, expiresAt: entry.expiresAt });
  }
  if (rows.length !== data.rows.length) writeQueues(settingsFile, rows);
  return rows;
}

// All windows use one main process. No await between reading the revision and
// replacing the file. A stale window must never resurrect another window's send.
export function savePendingQueue(settingsFile: string, params: SaveQueue): SaveResult {
  if (!params?.id || (params.snapshot !== null && params.snapshot?.id !== params.id)) {
    throw new Error("Invalid pending queue owner");
  }
  if (!readDesktopSettings(settingsFile).code.recoverTextQueueOnReload) {
    purgePendingQueues(settingsFile);
    throw new Error("Pending queue recovery is disabled");
  }
  const rows = readQueues(settingsFile);
  const current = rows.find(r => r.snapshot.id === params.id);
  if ((current?.revision ?? null) !== params.expectedRevision) throw new Error("Pending queue changed in another window");
  const remaining = rows.filter(r => r !== current);
  const snapshot = params.snapshot && safeSnapshot(params.snapshot);
  const revision = snapshot ? randomUUID() : null;
  if (snapshot && revision) remaining.push({ snapshot, revision, expiresAt: Date.now() + TTL });
  if (current || snapshot) writeQueues(settingsFile, remaining);
  return { revision, skipped: !!params.snapshot && !snapshot };
}

export function forgetPendingQueues(settingsFile: string, ids: string[]) {
  if (!ids.length) return;
  const rows = getPendingQueues(settingsFile);
  const remaining = rows.filter(r => !ids.includes(r.snapshot.id));
  if (remaining.length !== rows.length) writeQueues(settingsFile, remaining);
}

/**
 * 会话文件迁移到新项目编码目录后，同步更新持久化待发队列的 `path`（保留原 `cwd` 以在重启恢复时触发 `hold="moved"` 人工确认）。
 */
export function updatePendingQueuePathOnReassign(
  settingsFile: string,
  params: { id: string; newPath: string }
): void {
  const id = String(params?.id ?? "").trim();
  const newPath = String(params?.newPath ?? "").trim();
  if (!id || !newPath || !path.isAbsolute(newPath) || !newPath.endsWith(".jsonl")) return;
  const rows = getPendingQueues(settingsFile);
  let changed = false;
  const nextRows = rows.map((row) => {
    if (row.snapshot.id !== id) return row;
    changed = true;
    return {
      ...row,
      snapshot: { ...row.snapshot, path: newPath },
      revision: randomUUID()
    };
  });
  if (changed) writeQueues(settingsFile, nextRows);
}
