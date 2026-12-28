import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// 按异步执行上下文隔离的可重入锁集合（通过进程全局 Symbol 共享单例，避免 esbuild 打包副本与原生 ESM 模块各自持有独立 ALS 导致嵌套自死锁）：
// - 同一 async/sync 调用链内部嵌套调用 withFileLease / withFileLeaseSync 可安全重入防自死锁；
// - 同进程两个独立并发异步任务拥有各自独立的 ALS 上下文，严格互斥排队，绝不互相击穿。
const LEASE_CONTEXT_SYMBOL = Symbol.for("equaxis.protocol.fileLeaseContext");
const existingLeaseContext = globalThis[LEASE_CONTEXT_SYMBOL];
const LEASE_CONTEXT =
  existingLeaseContext &&
  typeof existingLeaseContext.getStore === "function" &&
  typeof existingLeaseContext.run === "function"
    ? existingLeaseContext
    : (globalThis[LEASE_CONTEXT_SYMBOL] = new AsyncLocalStorage());

function normalizeLeaseKey(file) {
  const resolved = path.resolve(String(file));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function tryUnlinkIfMatches(file, expectedContent) {
  try {
    if (fs.readFileSync(file, "utf8") === expectedContent) {
      fs.unlinkSync(file);
    }
  } catch {
    // catch-ok: 锁文件在释放或回收竞态期间可能已被其他进程清理（ENOENT）
  }
}

const WINDOWS_TRANSIENT_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function isTransientWinLockError(err) {
  return process.platform === "win32" && WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code);
}

// Publish a fully written owner record atomically. Recovers cleanly from
// corrupt/empty lock files and optional stale TTL expiration (guards PID reuse).
export function acquireFileLease(file, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staleTtlMs = Number(options?.staleTtlMs ?? 0);
  const nonce = randomUUID();
  const tmp = file + "." + nonce;
  const data = JSON.stringify({ pid: process.pid, nonce, at: Date.now() });
  fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.linkSync(tmp, file);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          tryUnlinkIfMatches(file, data);
        };
      } catch (e) {
        if (isTransientWinLockError(e)) return null;
        if (e?.code !== "EEXIST") throw e;
        let old;
        try {
          old = fs.readFileSync(file, "utf8");
        } catch (readErr) {
          if (readErr?.code === "ENOENT") continue;
          if (isTransientWinLockError(readErr)) return null;
          throw readErr;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(old);
        } catch {
          // 锁文件损坏或空文件，确认存在时间略长或直接回收避免永久死锁
          tryUnlinkIfMatches(file, old);
          continue;
        }
        const pid = Number(parsed?.pid ?? 0);
        const at = Number(parsed?.at ?? 0);
        const expiredByTtl = staleTtlMs > 0 && Number.isFinite(at) && at > 0 && Date.now() - at >= staleTtlMs;
        const alive = isPidAlive(pid);
        if (!alive || expiredByTtl) {
          tryUnlinkIfMatches(file, old);
          continue;
        }
        return null;
      }
    }
    return null;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // catch-ok: transient Windows lock on temp file
    }
  }
}

export async function withFileLease(file, fn, timeoutMs = 10000, options = {}) {
  const key = normalizeLeaseKey(file);
  const held = LEASE_CONTEXT.getStore();
  if (held?.has(key)) {
    // 同一异步执行链路内部嵌套重入，避免自死锁
    return await fn();
  }
  const until = Date.now() + timeoutMs;
  do {
    let release;
    try {
      release = acquireFileLease(file, options);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (release) {
      const nextHeld = new Set(held ?? []);
      nextHeld.add(key);
      try {
        return await LEASE_CONTEXT.run(nextHeld, fn);
      } finally {
        release();
      }
    }
    await delay(25);
  } while (Date.now() < until);
  throw new Error("Timed out waiting for the task store");
}

/**
 * 同步版本文件租约保护（支持同一执行链路重入，跨进程/并发异步冲突时带短暂退避重试），
 * 适用于 task-store / goal-state 等同步落盘存储防并发覆盖撕裂。
 */
export function withFileLeaseSync(file, fn, { timeoutMs = 3000, staleTtlMs = 30_000 } = {}) {
  const key = normalizeLeaseKey(file);
  const held = LEASE_CONTEXT.getStore();
  if (held?.has(key)) {
    return fn();
  }
  const until = Date.now() + timeoutMs;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  do {
    let release;
    try {
      release = acquireFileLease(file, { staleTtlMs });
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (release) {
      const nextHeld = new Set(held ?? []);
      nextHeld.add(key);
      try {
        return LEASE_CONTEXT.run(nextHeld, fn);
      } finally {
        release();
      }
    }
    Atomics.wait(sleepBuf, 0, 0, 15);
  } while (Date.now() < until);
  throw new Error(`Timed out waiting for file lease: ${file}`);
}
