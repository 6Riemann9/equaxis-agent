import { queueSnapshot, type QueueOwner as Owner, type PendingQueue as WindowQueueSnapshot } from "../../shared/pending-queues";

export { queueSnapshot, type WindowQueueSnapshot };

export function parseQueueSnapshots(raw: string | null): WindowQueueSnapshot[] {
  if (!raw) return [];
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
      const safe = row && queueSnapshot(row, row.items);
      return safe ? [safe] : [];
    });
  } catch {
    return [];
  }
}

// The CLI materializes the session on first send with a fresh timestamp.
// Only these generated basenames may change, never the directory or UUID.
function sessionDirectory({ id, path }: Owner) {
  const match = /^(.*[\\/])\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([a-f0-9-]{36})\.jsonl$/.exec(path);
  return match && match[2] === id ? match[1] : null;
}

export function restoreQueue(session: Owner, data: WindowQueueSnapshot) {
  if (data.id !== session.id || data.cwd !== session.cwd) return null;
  if (data.path === session.path) return data.items;
  const dir = sessionDirectory(data);
  return dir && dir === sessionDirectory(session) ? data.items : null;
}
