import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  SessionIndexStore,
  defaultSessionIndexDbPath,
  type NodeSqliteModule,
  type SessionIndexSyncResult
} from "./session-index.js";
import { resolvePiAgentDir } from "./settings/shared.js";

export interface SessionIndexServiceOptions {
  dbPath?: string;
  jsonFallbackPath?: string;
  piAgentHomeDir?: string;
  sessionsRootDir?: string;
  sqliteLoader?: () => NodeSqliteModule | null;
  workerScriptPath?: string;
  desktopRoot?: string;
  watchDebounceMs?: number;
  maxSearchTextLength?: number;
}

export type SessionIndexWorkerMode = "idle" | "worker" | "fallback" | "closed";

interface PendingWorkerCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function resolveDefaultSessionsDir(piAgentHomeDir?: string): string {
  return path.join(resolvePiAgentDir(piAgentHomeDir), "sessions");
}

/**
 * 桌面端全局唯一常驻会话索引管理服务：
 * - 整个 `DesktopRuntime` 生命周期仅懒构造并复用一个 `SessionIndexStore`（单一 `DatabaseSync` 连接）；
 * - 当存在持久化 SQLite 文件且 Worker 脚本就绪时，自动将全量 JSONL 盘扫与 500ms 防抖 `fs.watch` 放入 `worker_threads` 后台线程执行。
 */
export class SessionIndexService {
  readonly dbPath: string;
  readonly piAgentHomeDir?: string;
  readonly sessionsRootDir?: string;

  private readonly jsonFallbackPath?: string;
  private readonly sqliteLoader?: () => NodeSqliteModule | null;
  private readonly workerScriptPath?: string;
  private readonly desktopRoot?: string;
  private readonly watchDebounceMs: number;
  private readonly maxSearchTextLength?: number;

  private storeInstance: SessionIndexStore | null = null;
  private worker: Worker | null = null;
  private mode: SessionIndexWorkerMode = "idle";
  private disposed = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingWorkerCall>();
  private readonly syncedListeners = new Set<(stats: SessionIndexSyncResult) => void>();

  constructor(options: SessionIndexServiceOptions = {}) {
    this.dbPath = options.dbPath ?? defaultSessionIndexDbPath();
    this.jsonFallbackPath = options.jsonFallbackPath;
    this.piAgentHomeDir = options.piAgentHomeDir;
    this.sessionsRootDir = options.sessionsRootDir;
    this.sqliteLoader = options.sqliteLoader;
    this.workerScriptPath = options.workerScriptPath;
    this.desktopRoot = options.desktopRoot;
    this.watchDebounceMs =
      typeof options.watchDebounceMs === "number" && options.watchDebounceMs >= 50
        ? Math.floor(options.watchDebounceMs)
        : 500;
    this.maxSearchTextLength = options.maxSearchTextLength;
  }

  /** 获取或懒创建唯一的 `SessionIndexStore` 单例 */
  getStore(): SessionIndexStore {
    if (this.disposed) {
      throw new Error("SessionIndexService has already been disposed");
    }
    if (!this.storeInstance || this.storeInstance.isClosed()) {
      this.storeInstance = new SessionIndexStore({
        dbPath: this.dbPath,
        jsonFallbackPath: this.jsonFallbackPath,
        piAgentHomeDir: this.piAgentHomeDir,
        sessionsRootDir: this.sessionsRootDir,
        sqliteLoader: this.sqliteLoader,
        ...(typeof this.maxSearchTextLength === "number"
          ? { maxSearchTextLength: this.maxSearchTextLength }
          : {})
      });
    }
    return this.storeInstance;
  }

  getWorkerMode(): SessionIndexWorkerMode {
    return this.mode;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  onSynced(listener: (stats: SessionIndexSyncResult) => void): () => void {
    this.syncedListeners.add(listener);
    return () => {
      this.syncedListeners.delete(listener);
    };
  }

  private resolveWorkerEntryPath(): string | null {
    if (this.dbPath === ":memory:" || this.sqliteLoader) {
      // 内存库无法跨线程共享连接，自定义 sqliteLoader 测试也留在当前线程执行
      return null;
    }
    const candidates: string[] = [];
    if (this.workerScriptPath?.trim()) {
      candidates.push(path.resolve(this.workerScriptPath.trim()));
    }
    try {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      candidates.push(path.join(currentDir, "session-index-worker.mjs"));
    } catch {
      // catch-ok: 非 file URL 环境跳过相对脚本推导
    }
    if (this.desktopRoot?.trim()) {
      candidates.push(path.join(this.desktopRoot.trim(), "dist", "main", "session-index-worker.mjs"));
    }
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return cand;
    }
    return null;
  }

  private syncWorkerRef(): void {
    const active = this.worker;
    if (!active) return;
    if (this.pending.size > 0) {
      active.ref?.();
    } else {
      active.unref?.();
    }
  }

  private rejectAllPending(reason: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      this.pending.delete(id);
    }
    this.syncWorkerRef();
  }

  private ensureWorker(): Worker | null {
    if (this.disposed) return null;
    if (this.worker) return this.worker;

    // 先在主线程保证表结构与 PRAGMA user_version 迁移完成，避免首启竞争建表
    const store = this.getStore();
    if (store.backend !== "sqlite") {
      this.mode = "fallback";
      return null;
    }

    const entryPath = this.resolveWorkerEntryPath();
    if (!entryPath) {
      this.mode = "fallback";
      return null;
    }

    try {
      const worker = new Worker(entryPath, {
        workerData: {
          dbPath: this.dbPath,
          piAgentHomeDir: this.piAgentHomeDir,
          sessionsRootDir: this.sessionsRootDir,
          watchDebounceMs: this.watchDebounceMs,
          ...(typeof this.maxSearchTextLength === "number"
            ? { maxSearchTextLength: this.maxSearchTextLength }
            : {})
        }
      });

      worker.on("message", (msg: Record<string, unknown>) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "synced" && msg.stats) {
          for (const listener of [...this.syncedListeners]) {
            try {
              listener(msg.stats as SessionIndexSyncResult);
            } catch {
              // catch-ok: 单个订阅方异常不影响其他索引监听器
            }
          }
          return;
        }
        if (msg.type === "response" && typeof msg.id === "number") {
          const call = this.pending.get(msg.id);
          if (!call) return;
          clearTimeout(call.timer);
          this.pending.delete(msg.id);
          this.syncWorkerRef();
          if (msg.ok) {
            call.resolve(msg.result);
          } else {
            call.reject(new Error(String(msg.error ?? "Session index worker request failed")));
          }
        }
      });

      worker.on("error", (err) => {
        console.warn("[session-index-service] worker error:", err instanceof Error ? err.message : String(err));
        this.worker = null;
        if (!this.disposed) this.mode = "fallback";
        this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
      });

      worker.on("exit", (code) => {
        this.worker = null;
        if (!this.disposed) {
          this.mode = "idle";
          this.rejectAllPending(new Error(`Session index worker exited unexpectedly (${code})`));
        }
      });

      worker.unref();
      this.worker = worker;
      this.mode = "worker";
      return worker;
    } catch (err) {
      console.warn(
        "[session-index-service] failed to spawn worker, using main-thread async fallback:",
        err instanceof Error ? err.message : String(err)
      );
      this.mode = "fallback";
      return null;
    }
  }

  private callWorker<T>(op: string, payload: Record<string, unknown>, timeoutMs: number = 30_000): Promise<T> {
    const worker = this.ensureWorker();
    if (!worker) {
      return Promise.reject(new Error("WORKER_UNAVAILABLE"));
    }
    const id = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.syncWorkerRef();
        reject(new Error(`Session index worker timeout (${op})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer
      });
      this.syncWorkerRef();
      worker.postMessage({ id, op, ...payload });
    });
  }

  /** 将全量会话盘扫与写入派发到后台 `worker_threads`（无 Worker 环境则让出事件循环异步降级） */
  async syncAllInWorker(options?: {
    sessionsRootDir?: string;
    piAgentHomeDir?: string;
    extraDirs?: string[];
  }): Promise<SessionIndexSyncResult> {
    if (this.disposed) {
      throw new Error("SessionIndexService has already been disposed");
    }
    const worker = this.ensureWorker();
    if (worker) {
      try {
        return await this.callWorker<SessionIndexSyncResult>("syncAll", { options }, 60_000);
      } catch (err) {
        if (this.disposed) throw err;
        console.warn(
          "[session-index-service] worker syncAll failed, falling back:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    this.mode = "fallback";
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (this.disposed) {
      throw new Error("SessionIndexService has already been disposed");
    }
    return this.getStore().syncAllSessions(options);
  }

  /** 将指定文件列表的增量解析写入派发至后台 Worker */
  async syncFilesInWorker(filePaths: string[]): Promise<SessionIndexSyncResult> {
    if (this.disposed) {
      throw new Error("SessionIndexService has already been disposed");
    }
    const worker = this.ensureWorker();
    if (worker) {
      try {
        return await this.callWorker<SessionIndexSyncResult>("syncFiles", { filePaths }, 30_000);
      } catch (err) {
        if (this.disposed) throw err;
        console.warn(
          "[session-index-service] worker syncFiles failed, falling back:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    this.mode = "fallback";
    await new Promise<void>((resolve) => setImmediate(resolve));
    return this.getStore().syncSessionFiles(filePaths, { includeRecords: false }).stats;
  }

  /** 启动后台目录监听（500ms 防抖合批）与非阻塞初始全量同步 */
  async startBackgroundWatch(extraDirs?: string[]): Promise<void> {
    if (this.disposed) return;
    const primaryRoot = this.sessionsRootDir?.trim()
      ? path.resolve(this.sessionsRootDir)
      : resolveDefaultSessionsDir(this.piAgentHomeDir);
    const rootDirs = [primaryRoot, ...(extraDirs ?? []).filter((d) => Boolean(d?.trim()))];
    const worker = this.ensureWorker();
    if (worker) {
      await this.callWorker("watchStart", { rootDirs, debounceMs: this.watchDebounceMs }, 10_000).catch(
        (err) => {
          console.warn(
            "[session-index-service] worker watchStart failed:",
            err instanceof Error ? err.message : String(err)
          );
        }
      );
    }
    void this.syncAllInWorker({ extraDirs }).catch((err) => {
      if (!this.disposed) {
        console.warn(
          "[session-index-service] initial background sync failed:",
          err instanceof Error ? err.message : String(err)
        );
      }
    });
  }

  /** 停用后台监听、终止 Worker 并关闭全局唯一 `SessionIndexStore` 连接 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const activeWorker = this.worker;
    this.worker = null;
    this.mode = "closed";
    this.syncedListeners.clear();

    if (activeWorker) {
      activeWorker.ref?.();
      try {
        const closePromise = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          activeWorker.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          const id = this.nextRequestId++;
          activeWorker.postMessage({ id, op: "close" });
        });
        await closePromise;
      } catch {
        // catch-ok: 发送 Worker close 信号异常时直接执行强制 terminate
      }
      this.rejectAllPending(new Error("SessionIndexService disposed"));
      await activeWorker.terminate().catch(() => {
        // catch-ok: Worker 已退出时 terminate 返回异常可安全忽略
      });
    } else {
      this.rejectAllPending(new Error("SessionIndexService disposed"));
    }

    if (this.storeInstance && !this.storeInstance.isClosed()) {
      this.storeInstance.close();
    }
    this.storeInstance = null;
  }
}
