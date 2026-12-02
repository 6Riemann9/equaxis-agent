// Unified process cleanup protocol (roadmap P0).
// Cancellation, timeout and exit must never leave residual subprocesses
// behind. This module provides a platform-aware process-tree kill, a
// registry of spawned children for session-shutdown sweeps, and an
// injectable kill strategy so unit tests never touch real processes.

import { execFile, spawn } from "node:child_process";
import os from "node:os";

const DEFAULT_KILL_TIMEOUT_MS = 5000;
const MAX_SAFE_PID = 2147483647;
const registry = new Map();
let nextToken = 0;

function isValidTargetPid(pid) {
  // Never signal <= 0, PID 1 (init / all-user-processes when negated on POSIX),
  // our own process, or out-of-range PIDs.
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid <= MAX_SAFE_PID;
}

function isValidSignal(signal) {
  if (typeof signal === "number") return Number.isInteger(signal) && signal > 0;
  if (typeof signal !== "string" || !signal) return false;
  return Object.hasOwn(os.constants.signals, signal);
}

function normalizeTimeoutMs(timeoutMs, fallback = DEFAULT_KILL_TIMEOUT_MS) {
  const num = Number(timeoutMs);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(60000, Math.max(50, Math.trunc(num)));
}

function defaultKill(
  pid,
  {
    signal = "SIGTERM",
    timeoutMs = DEFAULT_KILL_TIMEOUT_MS,
    platform = os.platform(),
    execFileImpl = execFile,
    processKillImpl = process.kill
  } = {}
) {
  return new Promise((resolve) => {
    if (!isValidTargetPid(pid)) {
      return resolve({ pid, killed: false, reason: "invalid-pid" });
    }
    if (!isValidSignal(signal)) {
      return resolve({ pid, killed: false, reason: "invalid-signal" });
    }
    const effectiveTimeoutMs = normalizeTimeoutMs(timeoutMs);

    if (platform === "win32") {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        resolve(result);
      };
      const guardTimer = setTimeout(() => {
        done({ pid, killed: false, timedOut: true, reason: `taskkill timed out after ${effectiveTimeoutMs}ms` });
      }, effectiveTimeoutMs);
      guardTimer.unref?.();

      // taskkill /T /F terminates the whole process tree on Windows.
      try {
        execFileImpl(
          "taskkill",
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: effectiveTimeoutMs },
          (error, _stdout, stderr) => {
            if (!error) return done({ pid, killed: true, reason: null });
            const msg = String(stderr || error.message || error).trim();
            const timedOut = Boolean(error.killed);
            done({ pid, killed: false, ...(timedOut ? { timedOut: true } : {}), reason: msg || "taskkill failed" });
          }
        );
      } catch (syncError) {
        done({ pid, killed: false, reason: String(syncError?.message ?? syncError) });
      }
    } else {
      // When spawned detached the child is a process-group leader; a
      // negative pid kills the whole group. Fall back to the direct pid.
      let killed = false;
      let reason = null;
      try {
        processKillImpl(-pid, signal);
        killed = true;
      } catch (groupError) {
        try {
          processKillImpl(pid, signal);
          killed = true;
        } catch (killError) {
          reason = String(killError?.message ?? killError ?? groupError?.message ?? groupError);
        }
      }
      resolve({ pid, killed, reason });
    }
  });
}

/**
 * Kill a process tree. The kill strategy is injectable for tests; the
 * default uses taskkill /T /F on Windows and process-group SIGKILL elsewhere.
 */
export function killProcessTree(pid, options = {}) {
  const signal = options.signal ?? "SIGKILL";
  if (options.killImpl) {
    return options.killImpl(pid, { signal });
  }
  return defaultKill(pid, {
    signal,
    timeoutMs: options.timeoutMs,
    platform: options.platform,
    execFileImpl: options.execFileImpl,
    processKillImpl: options.processKillImpl
  });
}

export function registerChild({ pid, label, command = "", token }) {
  if (!isValidTargetPid(pid)) return null;
  if (token !== undefined && token !== null && (typeof token !== "string" || !token.trim())) return null;
  const key = token ?? `child-${++nextToken}`;
  registry.set(key, {
    pid,
    label: String(label ?? command ?? "").slice(0, 80),
    startedAt: new Date().toISOString()
  });
  return key;
}

export function unregisterChild(token) {
  if (typeof token !== "string" || !token) return false;
  return registry.delete(token);
}

export function registeredChildren() {
  return [...registry.values()];
}

function killWithTimeout(pid, options, timeoutMs) {
  let timer;
  const killPromise = Promise.resolve().then(() => killProcessTree(pid, options));
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({ pid, killed: false, timedOut: true, reason: `cleanup timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([killPromise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * Sweep every registered child with the process-tree kill. Returns one
 * result per child; callers can log failures for diagnosis.
 */
export async function sweepRegisteredChildren(options = {}) {
  const killImpl = options.killImpl;
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const snapshot = [...registry];
  const results = await Promise.all(
    snapshot.map(async ([token, child]) => {
      try {
        const killOptions = killImpl
          ? { killImpl }
          : {
              timeoutMs,
              platform: options.platform,
              execFileImpl: options.execFileImpl,
              processKillImpl: options.processKillImpl
            };
        const outcome = await killWithTimeout(child.pid, killOptions, timeoutMs);
        return { token, ...child, ...outcome };
      } catch (error) {
        return { token, ...child, killed: false, reason: String(error?.message ?? error) };
      } finally {
        registry.delete(token);
      }
    })
  );
  return results;
}

/**
 * Spawn a child and track it in the registry so session shutdown can sweep
 * it. Returns the child; the caller keeps full ownership.
 */
export function spawnTracked({ command, args = [], options = {}, label, token, spawnImpl }) {
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    throw new Error("spawnTracked requires a non-empty command string");
  }
  const safeArgs = Array.isArray(args) ? args : [];
  const spawnFn = spawnImpl ?? spawn;
  const child = spawnFn(command, safeArgs, options);
  if (child?.pid && isValidTargetPid(child.pid)) {
    const key = registerChild({ pid: child.pid, label, command, token });
    if (key) {
      const cleanup = () => unregisterChild(key);
      child.once?.("exit", cleanup);
      child.once?.("error", cleanup);
      child._equaxisCleanupToken = key;
    }
  }
  return child;
}

export function describeProcessCleanup() {
  return {
    strategy: os.platform() === "win32" ? "taskkill /T /F" : "process-group SIGKILL",
    registered: registry.size
  };
}