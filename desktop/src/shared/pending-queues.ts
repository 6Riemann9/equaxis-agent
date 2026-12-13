export type PendingText = { id: string; sessionId: string; text: string; createdAt: number };
export type QueueOwner = { id: string; cwd: string; path: string };
export interface PendingQueue extends QueueOwner {
  items: PendingText[];
}
export type StoredQueue = { snapshot: PendingQueue; revision: string; expiresAt: number };
export type SaveQueue = { id: string; expectedRevision: string | null; snapshot: PendingQueue | null };
export type SaveResult = { revision: string | null; skipped: boolean };

type Candidate = PendingText & {
  ownerCwd?: string;
  images?: unknown[];
  displayAttachments?: unknown[];
  reviewComments?: unknown[];
  promptPrefix?: string;
};

const validString = (v: unknown, max: number) =>
  typeof v === "string" && v.length <= max && !!v.trim() && !v.includes("\0");

/** Both sides of IPC validate independently. Never persist partial instructions. */
export function queueSnapshot(owner: QueueOwner, items: readonly Candidate[]): PendingQueue | null {
  if (!owner || !validString(owner.id, 512) || !validString(owner.cwd, 4096) ||
      !validString(owner.path, 4096) || !Array.isArray(items) || items.length < 1 || items.length > 100) return null;
  const seen = new Set<string>();
  const plain: PendingText[] = [];
  let chars = 0;
  for (const item of items) {
    if (!item || item.sessionId !== owner.id || (item.ownerCwd !== undefined && item.ownerCwd !== owner.cwd) ||
        !validString(item.id, 512) || seen.has(item.id) || !validString(item.text, 100_000) ||
        !Number.isFinite(item.createdAt) || item.promptPrefix ||
        [item.images, item.displayAttachments, item.reviewComments].some(v => v != null && (!Array.isArray(v) || v.length))) {
      return null;
    }
    chars += item.text.length;
    if (chars > 100_000) return null;
    seen.add(item.id);
    plain.push({ id: item.id, sessionId: owner.id, text: item.text, createdAt: item.createdAt });
  }
  return { id: owner.id, cwd: owner.cwd, path: owner.path, items: plain };
}
