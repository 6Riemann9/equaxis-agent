import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { atomicWriteText } from "./security-utils.mjs";
import { appendInboxItem } from "../personal/inbox-store.mjs";
import { createPinnedFetch, readResponseText } from "../web-crawler/pinned-fetch.mjs";
import { resolveAndPinUrl } from "../web-crawler/ssrf.mjs";

const WATCHER_KINDS = new Set(["http", "rss", "directory"]);
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const MIN_INTERVAL_MS = 10_000;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_DIR_ENTRIES = 1500;
const MAX_DIR_DEPTH = 6;

export function resolveWatchersPath({ homeDir } = {}) {
  return resolvePersonalDataPath("watchers.json", { homeDir });
}

function readWatchersRaw(filePath) {
  if (!fs.existsSync(filePath)) return { schemaVersion: 1, watchers: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { schemaVersion: 1, watchers: Array.isArray(parsed?.watchers) ? parsed.watchers : [] };
  } catch {
    // catch-ok: corrupted watchers file safely falls back to empty list
    return { schemaVersion: 1, watchers: [] };
  }
}

function writeWatchersRaw(filePath, watchers) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteText(filePath, `${JSON.stringify({ schemaVersion: 1, watchers }, null, 2)}\n`, { mode: 0o600 });
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function normalizeHttpContent(kind, rawText) {
  const str = String(rawText ?? "");
  if (kind === "rss") {
    const items = [];
    const itemRe = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
    let m;
    while ((m = itemRe.exec(str)) !== null && items.length < 30) {
      const block = m[1];
      const title = (/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "")
        .replace(/<!\[CDATA\[|\]\]>/g, "")
        .replace(/<[^>]+>/g, "")
        .trim();
      const link =
        (/<link\b[^>]*href=["']([^"']+)["']/i.exec(block)?.[1] ??
          /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block)?.[1] ??
          "")
          .replace(/<!\[CDATA\[|\]\]>/g, "")
          .trim();
      if (title || link) items.push(`${title} | ${link}`);
    }
    if (items.length > 0) return items.join("\n");
  }
  return str
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hashDirectorySnapshot(dirPath) {
  const absRoot = fs.realpathSync(path.resolve(dirPath));
  const lines = [];

  function walk(cur, depth) {
    if (depth > MAX_DIR_DEPTH || lines.length >= MAX_DIR_ENTRIES) return;
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (lines.length >= MAX_DIR_ENTRIES) break;
      if (entry.isSymbolicLink() || entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(cur, entry.name);
      const rel = path.relative(absRoot, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const st = fs.statSync(full);
        lines.push(`${rel}|${st.size}|${Math.floor(st.mtimeMs)}`);
      }
    }
  }

  walk(absRoot, 0);
  const manifest = lines.join("\n");
  return { hash: sha256Text(manifest), preview: lines.slice(0, 12).join("\n"), count: lines.length };
}

export function createWatcher(
  { name, kind, target, intervalMs = DEFAULT_INTERVAL_MS, summarizeOnChange = false, enabled = true },
  { homeDir, filePath } = {}
) {
  const cleanName = String(name ?? "").trim().slice(0, 120);
  const cleanKind = String(kind ?? "").trim().toLowerCase();
  const cleanTarget = String(target ?? "").trim();
  if (!cleanName || !cleanTarget) throw new Error("Watcher name and target are required");
  if (!WATCHER_KINDS.has(cleanKind)) throw new Error(`Unsupported watcher kind: ${cleanKind}`);

  const targetPath = filePath ? path.resolve(filePath) : resolveWatchersPath({ homeDir });
  const watcher = {
    id: `wt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    name: cleanName,
    kind: cleanKind,
    target: cleanTarget,
    intervalMs: Math.max(MIN_INTERVAL_MS, Number(intervalMs) || DEFAULT_INTERVAL_MS),
    summarizeOnChange: Boolean(summarizeOnChange),
    enabled: Boolean(enabled),
    lastHash: null,
    lastPreview: "",
    lastCheckedAt: null,
    lastChangedAt: null,
    lastError: null,
    createdAt: new Date().toISOString()
  };

  withFileLeaseSync(`${targetPath}.lock`, () => {
    const store = readWatchersRaw(targetPath);
    store.watchers.push(watcher);
    writeWatchersRaw(targetPath, store.watchers);
  });
  return watcher;
}

export function listWatchers({ homeDir, filePath } = {}) {
  const targetPath = filePath ? path.resolve(filePath) : resolveWatchersPath({ homeDir });
  return readWatchersRaw(targetPath).watchers;
}

export function updateWatcher(id, patch = {}, { homeDir, filePath } = {}) {
  const cleanId = String(id ?? "").trim();
  const targetPath = filePath ? path.resolve(filePath) : resolveWatchersPath({ homeDir });
  return withFileLeaseSync(`${targetPath}.lock`, () => {
    const store = readWatchersRaw(targetPath);
    const idx = store.watchers.findIndex((w) => w?.id === cleanId);
    if (idx < 0) return null;
    const prev = store.watchers[idx];
    const next = {
      ...prev,
      ...(patch.name !== undefined ? { name: String(patch.name).trim().slice(0, 120) } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.intervalMs !== undefined
        ? { intervalMs: Math.max(MIN_INTERVAL_MS, Number(patch.intervalMs) || prev.intervalMs) }
        : {}),
      ...(patch.summarizeOnChange !== undefined
        ? { summarizeOnChange: Boolean(patch.summarizeOnChange) }
        : {})
    };
    store.watchers[idx] = next;
    writeWatchersRaw(targetPath, store.watchers);
    return next;
  });
}

export function deleteWatcher(id, { homeDir, filePath } = {}) {
  const cleanId = String(id ?? "").trim();
  const targetPath = filePath ? path.resolve(filePath) : resolveWatchersPath({ homeDir });
  return withFileLeaseSync(`${targetPath}.lock`, () => {
    const store = readWatchersRaw(targetPath);
    const before = store.watchers.length;
    store.watchers = store.watchers.filter((w) => w?.id !== cleanId);
    if (store.watchers.length !== before) {
      writeWatchersRaw(targetPath, store.watchers);
    }
    return { deleted: before - store.watchers.length > 0 };
  });
}

/**
 * 执行单条 Watcher 探测（纯 Node SHA-256 哈希比对，无变化严格 0 LLM 调用；
 * 网络探测强制经由 `resolveAndPinUrl` + `createPinnedFetch` 执行 SSRF DNS Pinning 防护）。
 */
export async function checkWatcherOnce(
  watcher,
  {
    homeDir,
    filePath,
    nowMs = Date.now(),
    fetchImpl,
    onChange,
    onSummarize,
    allowUnsafeTestFetch = false
  } = {}
) {
  const targetPath = filePath ? path.resolve(filePath) : resolveWatchersPath({ homeDir });
  let nextHash = "";
  let preview = "";

  try {
    if (watcher.kind === "directory") {
      const snap = hashDirectorySnapshot(watcher.target);
      nextHash = snap.hash;
      preview = snap.preview;
    } else {
      let text = "";
      if (allowUnsafeTestFetch && typeof fetchImpl === "function") {
        const res = await fetchImpl(watcher.target, { method: "GET", redirect: "error" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = await res.text();
      } else {
        await resolveAndPinUrl(watcher.target);
        const pinnedFetch = createPinnedFetch({ maxResponseBytes: MAX_FETCH_BYTES });
        const res = await pinnedFetch(watcher.target, { method: "GET" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const readRes = await readResponseText(res, MAX_FETCH_BYTES);
        text = readRes.text;
      }
      const normalized = normalizeHttpContent(watcher.kind, text);
      nextHash = sha256Text(normalized);
      preview = normalized.slice(0, 360);
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    withFileLeaseSync(`${targetPath}.lock`, () => {
      const store = readWatchersRaw(targetPath);
      const item = store.watchers.find((w) => w?.id === watcher.id);
      if (item) {
        item.lastCheckedAt = new Date(nowMs).toISOString();
        item.lastError = errMsg.slice(0, 320);
        writeWatchersRaw(targetPath, store.watchers);
      }
    });
    return { ok: false, watcherId: watcher.id, changed: false, llmInvoked: false, error: errMsg };
  }

  const prevHash = watcher.lastHash;
  const initialized = !prevHash;
  const changed = Boolean(prevHash && prevHash !== nextHash);
  const checkedIso = new Date(nowMs).toISOString();

  withFileLeaseSync(`${targetPath}.lock`, () => {
    const store = readWatchersRaw(targetPath);
    const item = store.watchers.find((w) => w?.id === watcher.id);
    if (item) {
      item.lastHash = nextHash;
      item.lastPreview = preview;
      item.lastCheckedAt = checkedIso;
      item.lastError = null;
      if (changed) item.lastChangedAt = checkedIso;
      writeWatchersRaw(targetPath, store.watchers);
    }
  });

  if (!changed) {
    return { ok: true, watcherId: watcher.id, changed: false, initialized, llmInvoked: false, hash: nextHash };
  }

  let summary = "";
  let llmInvoked = false;
  if (watcher.summarizeOnChange && typeof onSummarize === "function") {
    llmInvoked = true;
    try {
      const res = await onSummarize({ watcher, prevHash, nextHash, preview });
      summary = typeof res === "string" ? res.trim() : String(res?.summary ?? "").trim();
    } catch {
      // catch-ok: summary fallback still records deterministic hash diff into Inbox
    }
  }

  const inboxRes = await appendInboxItem(
    { homeDir },
    {
      kind: "watcher",
      title: `监控变更 · ${watcher.name}`,
      body: summary || `目标 ${watcher.target} 检测到内容变化。\n\n摘要预览：${preview.slice(0, 240)}`,
      deliveryMode: "digest_later",
      sourceRef: watcher.target,
      relatedId: watcher.id
    }
  );
  const inboxItem = inboxRes.item;

  if (typeof onChange === "function") {
    await onChange({ watcher, prevHash, nextHash, preview, summary, inboxItem });
  }

  return {
    ok: true,
    watcherId: watcher.id,
    changed: true,
    initialized: false,
    llmInvoked,
    prevHash,
    nextHash,
    preview,
    inboxItem
  };
}

/**
 * 有界并发执行所有到期 Watcher（独立于 ReminderDispatcher 与 AgentTaskQueue）。
 */
export async function tickWatchers({
  homeDir,
  filePath,
  nowMs = Date.now(),
  maxConcurrency = 4,
  fetchImpl,
  onChange,
  onSummarize,
  allowUnsafeTestFetch = false,
  force = false
} = {}) {
  const watchers = listWatchers({ homeDir, filePath }).filter((w) => {
    if (!w || !w.enabled) return false;
    if (force || !w.lastCheckedAt) return true;
    const lastMs = Date.parse(w.lastCheckedAt);
    return !Number.isFinite(lastMs) || nowMs - lastMs >= (w.intervalMs || DEFAULT_INTERVAL_MS);
  });

  const results = [];
  const limit = Math.max(1, Math.min(Number(maxConcurrency) || 4, 16));
  let cursor = 0;

  async function worker() {
    while (cursor < watchers.length) {
      const current = watchers[cursor];
      cursor += 1;
      const res = await checkWatcherOnce(current, {
        homeDir,
        filePath,
        nowMs,
        fetchImpl,
        onChange,
        onSummarize,
        allowUnsafeTestFetch
      });
      results.push(res);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, watchers.length) }, () => worker()));
  return results;
}

/** 启动 Hub 独立 Watcher 轮询轨（默认每 30s 扫描一次到期项，无变化 0 LLM 消耗）。 */
export function startWatcherLoop({
  pollMs = 30_000,
  maxConcurrency = 4,
  homeDir,
  filePath,
  onChange,
  onSummarize
} = {}) {
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await tickWatchers({ homeDir, filePath, maxConcurrency, onChange, onSummarize });
    } catch {
      // catch-ok: watcher tick isolation must never crash Hub control plane
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, Math.max(5_000, Number(pollMs) || 30_000));
  timer.unref?.();

  return async function stopWatcherLoop() {
    stopped = true;
    clearInterval(timer);
  };
}
