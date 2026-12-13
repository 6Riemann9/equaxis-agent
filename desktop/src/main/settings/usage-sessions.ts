import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import type { UsageModelBreakdown, UsageSummaryData } from "../../shared/protocol.js";
import { encodeSessionDirName } from "./shared.js";

export type Mode = keyof UsageSummaryData["byMode"];
export type Counters = Omit<UsageModelBreakdown, "provider" | "model">;
export type UsageSample = UsageModelBreakdown & { day: string; mode?: Mode };
export type SessionSample = UsageSample & {
  reviewRole?: "critic" | "challenge";
  reviewId?: string;
  reviewPhase?: string;
  reviewMode?: "independent" | "double-blind";
  reviewTime?: number;
};
const reviewTypes = new Set(["equaxis-independent-review", "equaxis-double-blind", "equaxis-review-incomplete"]);

export function label(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function modeOf(value: unknown): Mode | undefined {
  const mode = label(value)?.toLowerCase();
  return mode === "chat" || mode === "code" || mode === "cowork" ? mode : undefined;
}

export function localDay(value: unknown): string | null {
  const date = typeof value === "string" || typeof value === "number" ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

function count(value: unknown): number {
  const n = typeof value === "number" || typeof value === "string" ? Number(value) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function counters(usage: unknown, cost?: unknown): Counters | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const inputTokens = count(u.inputTokens ?? u.input);
  const outputTokens = count(u.outputTokens ?? u.output);
  const cacheReadTokens = count(u.cacheReadTokens ?? u.cacheRead);
  const cacheWriteTokens = count(u.cacheCreationTokens ?? u.cacheWriteTokens ?? u.cacheWrite);
  const totalTokens = count(u.totalTokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (!totalTokens) return null;
  const costUsd = count(cost ?? (u.cost as { total?: unknown } | undefined)?.total);
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd };
}

export function addCounters(target: Counters, sample: Counters): void {
  target.inputTokens += sample.inputTokens;
  target.outputTokens += sample.outputTokens;
  target.cacheReadTokens += sample.cacheReadTokens;
  target.cacheWriteTokens += sample.cacheWriteTokens;
  target.totalTokens += sample.totalTokens;
  target.costUsd += sample.costUsd;
}

/** Review attempts are billed even if the model rejected the change or returned invalid JSON. */
export function reviewSamples(type: unknown, reviews: unknown, day: string, timestamp: number, mode?: Mode): SessionSample[] {
  if (typeof type !== "string" || !reviewTypes.has(type) || !Array.isArray(reviews)) return [];
  const samples: SessionSample[] = [];
  for (const call of reviews) {
    if (call?.role !== "critic" && call?.role !== "challenge") continue;
    const fields = counters(call.usage, call.costUsd);
    if (!fields) continue;
    samples.push({
      day, mode, reviewRole: call.role, reviewPhase: type, reviewTime: timestamp,
      reviewId: label(call.reviewId) ?? undefined,
      reviewMode: call.mode === "independent" || call.mode === "double-blind" ? call.mode : undefined,
      provider: label(call.provider), model: label(call.model), ...fields
    });
  }
  return samples;
}

interface SessionRollup {
  id: string;
  cwd: string | null;
  parent: string | null;
  records: Map<string, SessionSample>;
  partial: boolean;
}

// Retain counters and opaque identities only. No session text or tool payloads enter this cache.
const cache = new Map<string, { signature: string; rollup: SessionRollup }>();
const maxEntries = 4096;

async function readSession(file: string, zone: string): Promise<SessionRollup> {
  const stat = await fs.promises.stat(file, { bigint: true });
  const signature = [zone, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
  const hit = cache.get(file);
  if (hit?.signature === signature) return hit.rollup;

  const rollup: SessionRollup = {
    id: path.basename(file, ".jsonl"), cwd: null, parent: null, records: new Map(), partial: false
  };
  let sessionMode: Mode | undefined;
  const occurrences = new Map<string, number>();
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let rec: Record<string, any>;
      try {
        rec = JSON.parse(line);
      } catch {
        rollup.partial = true;
        continue;
      }
      if (!rec || typeof rec !== "object") {
        rollup.partial = true;
        continue;
      }
      if (rec.type === "session") {
        rollup.id = label(rec.id) ?? rollup.id;
        rollup.cwd = label(rec.cwd);
        rollup.parent = label(rec.parentSession) ?? label(rec.parentSessionId);
        sessionMode = modeOf(rec.mode ?? rec.topMode);
        continue;
      }
      const msg = rec.type === "message" ? rec.message : rec;
      if (rec.type === "custom_message" || msg?.role === "custom") {
        if (!reviewTypes.has(msg.customType) || !Array.isArray(msg.details?.reviews)) continue;
        const timestamp = rec.timestamp ?? msg.timestamp ?? Number(stat.mtimeMs);
        const day = localDay(timestamp);
        if (!day) {
          rollup.partial = true;
          continue;
        }
        const mode = modeOf(msg.mode ?? rec.mode) ?? sessionMode;
        const reviews = reviewSamples(msg.customType, msg.details.reviews, day, new Date(timestamp).getTime(), mode);
        // Pi preserves entry IDs on replay, fork and rewind. A review has one call per role.
        // Legacy records lack IDs, so disambiguate equal counters with an occurrence index.
        const id = label(rec.id);
        for (const row of reviews) {
          const identity = row.reviewId ? ["call", row.reviewId] :
            id ? ["entry", id, row.reviewRole] : [timestamp, msg.customType, row];
          const digest = createHash("sha256").update(JSON.stringify(identity)).digest("base64url");
          const legacy = !id && !row.reviewId;
          const ordinal = legacy ? occurrences.get(digest) ?? 0 : 0;
          if (legacy) occurrences.set(digest, ordinal + 1);
          const key = "review:" + digest + ":" + ordinal;
          const original = rollup.records.get(key);
          if (!original) rollup.records.set(key, row);
          else if (!original.costUsd && row.costUsd) rollup.records.set(key, { ...original, costUsd: row.costUsd });
        }
        continue;
      }
      if (msg?.role !== "assistant") continue;
      const fields = counters(msg.usage);
      if (!fields) continue;
      const day = localDay(rec.timestamp ?? msg.timestamp ?? Number(stat.mtimeMs));
      if (!day) {
        rollup.partial = true;
        continue;
      }
      const mode = modeOf(msg.mode ?? rec.mode) ?? sessionMode;
      const model = label(msg.model);
      const provider = label(msg.provider);
      // Forks preserve the entry ID and body but can repair parentId. For older entries
      // without IDs, compare the complete assistant message, never its timestamp alone.
      const digest = createHash("sha256").update(JSON.stringify([rec.id, rec.timestamp, msg])).digest("base64url");
      const ordinal = occurrences.get(digest) ?? 0;
      occurrences.set(digest, ordinal + 1);
      rollup.records.set(digest + ":" + ordinal, { day, mode, model, provider, ...fields });
    }
  } finally {
    lines.close();
    input.destroy();
  }
  cache.delete(file);
  if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
  cache.set(file, { signature, rollup });
  return rollup;
}

function normalizeCwd(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const rewindSuffix = /\.rewind-[\w.-]+-\d+\.bak$/;

interface SessionUsage {
  id: string;
  samples: SessionSample[];
  inherited: SessionSample[];
  rewound: boolean;
}

function mergeBranches(files: Map<string, SessionRollup>, partial: boolean) {
  const branches = new Map<string, SessionRollup & { file: string; rewound: boolean }>();
  const reviewCosts = new Map<string, number>();
  for (const [file, session] of files) {
    const active = file.replace(rewindSuffix, "");
    if (active !== file && files.get(active)?.id !== session.id) continue;
    let branch = branches.get(session.id);
    if (!branch) {
      branch = { ...session, file: active, records: new Map(), rewound: false };
      branches.set(session.id, branch);
    }
    branch.rewound ||= active !== file;
    for (const [key, row] of session.records) {
      // A backup or inherited copy may be the only priced copy of this request.
      // Prefer the active entry for its original timestamp and session metadata.
      if (row.reviewId) {
        if (row.costUsd) reviewCosts.set(row.reviewId, row.costUsd);
        if (active !== file && branch.records.has(key)) continue;
      }
      branch.records.set(key, row);
    }
  }
  const sessions: SessionUsage[] = [];
  for (const branch of branches.values()) {
    const { id, parent, file, rewound } = branch;
    // Resolve only against files already scanned within the requested scope. Never open
    // a path from an untrusted session header. Older forks may reference the session ID.
    const parentId = parent && (files.get(normalizeCwd(path.resolve(path.dirname(file), parent)))?.id ?? parent);
    const ancestor = parentId ? branches.get(parentId) : undefined;
    if (parent && (!ancestor || ancestor === branch)) partial = true;
    const samples: SessionSample[] = [];
    const inherited: SessionSample[] = [];
    for (const [key, row] of branch.records) {
      if (ancestor && ancestor !== branch && ancestor.records.has(key)) inherited.push(row);
      else {
        // Enrich the owning session without mutating cached file contents.
        const costUsd = row.reviewId && !row.costUsd ? reviewCosts.get(row.reviewId) : undefined;
        samples.push(costUsd ? { ...row, costUsd } : row);
      }
    }
    sessions.push({ id, samples, inherited, rewound });
  }
  return { sessions, partial };
}

/** Bounded concurrent I/O. File time is not a reliable substitute for the timestamp of a message. */
export async function readSessions(root: string, project?: string): Promise<{
  sessions: SessionUsage[];
  partial: boolean;
}> {
  const sessions = new Map<string, SessionRollup>();
  let partial = false;
  const projectDir = project ? normalizeCwd(path.join(root, encodeSessionDirName(project))) : null;
  const dirs = [root];
  const files: string[] = [];
  while (dirs.length) {
    const dir = dirs.pop()!;
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // Legacy logs can be directly under root even if the canonical directory exists.
          if (!projectDir || dir !== root || normalizeCwd(file) === projectDir) dirs.push(file);
        } else if (entry.isFile() && entry.name.replace(rewindSuffix, "").endsWith(".jsonl")) {
          files.push(file);
        }
      }
    } catch (err) {
      if (dir !== root || (err as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
    }
  }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const file = files[next++];
      try {
        const session = await readSession(file, zone);
        if (project && (session.cwd
          ? normalizeCwd(session.cwd) !== normalizeCwd(project)
          : path.dirname(file) === root)) continue;
        partial ||= session.partial;
        sessions.set(normalizeCwd(file), session);
      } catch {
        partial = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, 4) }, worker));
  return mergeBranches(sessions, partial);
}
