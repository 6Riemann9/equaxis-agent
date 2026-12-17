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

export function restoreQueueWithCwdMatch(session: Owner, data: WindowQueueSnapshot) {
  if (data.id !== session.id) return null;
  if (data.path === session.path) {
    return { items: data.items, moved: data.cwd !== session.cwd };
  }
  const dir = sessionDirectory(data);
  if (dir && dir === sessionDirectory(session)) {
    return { items: data.items, moved: data.cwd !== session.cwd };
  }
  return null;
}

export function restoreQueue(session: Owner, data: WindowQueueSnapshot) {
  const matched = restoreQueueWithCwdMatch(session, data);
  return matched && !matched.moved ? matched.items : null;
}
