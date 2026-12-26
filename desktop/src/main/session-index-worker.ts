import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { installStartupWarningFilter } from "./startup-trace.js";
import { SessionIndexStore, type SessionIndexSyncResult } from "./session-index.js";

installStartupWarningFilter();

interface WorkerInitData {
  dbPath?: string;
  piAgentHomeDir?: string;
  sessionsRootDir?: string;
  maxSearchTextLength?: number;
  watchDebounceMs?: number;
}

type WorkerRequestMessage =
  | {
      id: number;
      op: "syncAll";
      options?: { sessionsRootDir?: string; piAgentHomeDir?: string; extraDirs?: string[] };
    }
  | { id: number; op: "syncFiles"; filePaths: string[] }
  | { id: number; op: "watchStart"; rootDirs: string[]; debounceMs?: number }
  | { id: number; op: "watchStop" }
  | { id: number; op: "close" };

const init = (workerData ?? {}) as WorkerInitData;
const store = new SessionIndexStore({
  dbPath: init.dbPath,
  piAgentHomeDir: init.piAgentHomeDir,
  sessionsRootDir: init.sessionsRootDir,
  ...(typeof init.maxSearchTextLength === "number"
    ? { maxSearchTextLength: init.maxSearchTextLength }
    : {})
});

const watchers: fs.FSWatcher[] = [];
const dirtyFiles = new Set<string>();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let watchDebounceMs =
  typeof init.watchDebounceMs === "number" && init.watchDebounceMs >= 50
    ? Math.floor(init.watchDebounceMs)
    : 500;
let closed = false;

function stopWatchers(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  dirtyFiles.clear();
  while (watchers.length > 0) {
    const w = watchers.pop();
    try {
      w?.close();
    } catch {
      // catch-ok: 关闭文件系统监听器时忽略平台已回收句柄异常
    }
  }
}

function flushDirtyFiles(): void {
  debounceTimer = null;
  if (closed || dirtyFiles.size === 0) return;
  const batch = [...dirtyFiles];
  dirtyFiles.clear();
  try {
    const { stats } = store.syncSessionFiles(batch, { includeRecords: false });
    parentPort?.postMessage({ type: "synced", stats });
  } catch (err) {
    console.warn(
      "[session-index-worker] debounced incremental sync failed:",
      err instanceof Error ? err.message : String(err)
    );
  }
}

function scheduleFlush(): void {
  if (closed) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(flushDirtyFiles, watchDebounceMs);
  debounceTimer.unref?.();
}

function collectSubdirsSafe(rootDir: string, maxDepth: number = 3): string[] {
  const dirs: string[] = [rootDir];
  if (maxDepth <= 0) return dirs;
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      dirs.push(...collectSubdirsSafe(path.join(rootDir, entry.name), maxDepth - 1));
    }
  } catch {
    // catch-ok: 遍历监听子目录遇不可读目录时安全跳过
  }
  return dirs;
}

function attachWatcherForDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  const onWatchEvent = (baseDir: string, _eventType: string, filename: string | Buffer | null) => {
    if (closed || !filename) return;
    const rawName = typeof filename === "string" ? filename : filename.toString("utf8");
    if (!rawName.toLowerCase().endsWith(".jsonl")) return;
    dirtyFiles.add(path.resolve(baseDir, rawName));
    scheduleFlush();
  };

  try {
    const watcher = fs.watch(dirPath, { recursive: true }, (ev, name) =>
      onWatchEvent(dirPath, ev, name)
    );
    watcher.on("error", () => {
      // catch-ok: 监听句柄异常时静默降级，避免未捕获事件终止 Worker
    });
    watcher.unref?.();
    watchers.push(watcher);
  } catch {
    // catch-ok: Linux 等不支持 recursive fs.watch 的平台回退至逐级目录监听
    for (const subDir of collectSubdirsSafe(dirPath, 2)) {
      try {
        const watcher = fs.watch(subDir, (ev, name) => onWatchEvent(subDir, ev, name));
        watcher.on("error", () => {
          // catch-ok: 单级目录监听器异常静默跳过
        });
        watcher.unref?.();
        watchers.push(watcher);
      } catch {
        // catch-ok: 无法监视单个子目录时跳过，不影响其他目录监听
      }
    }
  }
}

function handleRequest(msg: WorkerRequestMessage): unknown {
  switch (msg.op) {
    case "syncAll": {
      const stats: SessionIndexSyncResult = store.syncAllSessions(msg.options);
      return stats;
    }
    case "syncFiles": {
      return store.syncSessionFiles(Array.isArray(msg.filePaths) ? msg.filePaths : [], {
        includeRecords: false
      }).stats;
    }
    case "watchStart": {
      stopWatchers();
      if (typeof msg.debounceMs === "number" && msg.debounceMs >= 50) {
        watchDebounceMs = Math.floor(msg.debounceMs);
      }
      const uniqueDirs = [...new Set((msg.rootDirs ?? []).map((d) => path.resolve(d)))];
      for (const dir of uniqueDirs) {
        attachWatcherForDir(dir);
      }
      return { watching: watchers.length };
    }
    case "watchStop": {
      stopWatchers();
      return { ok: true };
    }
    case "close": {
      closed = true;
      stopWatchers();
      store.close();
      return { closed: true };
    }
  }
}

if (parentPort) {
  parentPort.on("message", (msg: WorkerRequestMessage) => {
    if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
    try {
      const result = handleRequest(msg);
      parentPort?.postMessage({ type: "response", id: msg.id, ok: true, result });
      if (msg.op === "close") {
        parentPort?.close();
      }
    } catch (err) {
      parentPort?.postMessage({
        type: "response",
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });
}
