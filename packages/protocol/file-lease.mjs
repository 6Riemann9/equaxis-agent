import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// 同进程持有中的规范化锁路径计数，用于 withFileLease / withFileLeaseSync 安全重入防自死锁
const HELD_IN_PROCESS = new Map();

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

// Publish a fully written owner record atomically. Recovers cleanly from
// corrupt/empty lock files and optional stale TTL expiration (guards PID reuse).
export function acquireFileLease(file, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staleTtlMs = Number(options?.staleTtlMs ?? 0);
  const nonce = randomUUID();
  const tmp = file + "." + nonce;
  const data = JSON.stringify({ pid: process.pid, nonce, at: Date.now() });
  fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  const key = normalizeLeaseKey(file);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.linkSync(tmp, file);
        HELD_IN_PROCESS.set(key, (HELD_IN_PROCESS.get(key) ?? 0) + 1);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          const prev = HELD_IN_PROCESS.get(key) ?? 0;
          if (prev <= 1) HELD_IN_PROCESS.delete(key);
          else HELD_IN_PROCESS.set(key, prev - 1);
          tryUnlinkIfMatches(file, data);
        };
      } catch (e) {
        if (e?.code !== "EEXIST") throw e;
        let old;
        try {
          old = fs.readFileSync(file, "utf8");
        } catch (readErr) {
          if (readErr?.code === "ENOENT") continue;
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
    fs.rmSync(tmp, { force: true });
  }
}

export async function withFileLease(file, fn, timeoutMs = 10000, options = {}) {
  const key = normalizeLeaseKey(file);
  if ((HELD_IN_PROCESS.get(key) ?? 0) > 0) {
    // 同进程可重入，避免嵌套调用产生自死锁
    HELD_IN_PROCESS.set(key, (HELD_IN_PROCESS.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const prev = HELD_IN_PROCESS.get(key) ?? 0;
      if (prev <= 1) HELD_IN_PROCESS.delete(key);
      else HELD_IN_PROCESS.set(key, prev - 1);
    }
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
      try {
        return await fn();
      } finally {
        release();
      }
    }
    await delay(25);
  } while (Date.now() < until);
  throw new Error("Timed out waiting for the task store");
}

/**
 * 同步版本文件租约保护（支持同进程重入，跨进程冲突时带短暂退避重试），
 * 适用于 task-store / goal-state 等同步落盘存储防并发覆盖撕裂。
 */
export function withFileLeaseSync(file, fn, { timeoutMs = 3000, staleTtlMs = 30_000 } = {}) {
  const key = normalizeLeaseKey(file);
  if ((HELD_IN_PROCESS.get(key) ?? 0) > 0) {
    HELD_IN_PROCESS.set(key, (HELD_IN_PROCESS.get(key) ?? 0) + 1);
    try {
      return fn();
    } finally {
      const prev = HELD_IN_PROCESS.get(key) ?? 0;
      if (prev <= 1) HELD_IN_PROCESS.delete(key);
      else HELD_IN_PROCESS.set(key, prev - 1);
    }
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
      try {
        return fn();
      } finally {
        release();
      }
    }
    Atomics.wait(sleepBuf, 0, 0, 15);
  } while (Date.now() < until);
  throw new Error(`Timed out waiting for file lease: ${file}`);
}
