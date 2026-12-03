import { execFile, spawn } from "node:child_process";
import os from "node:os";

const MAX_VALID_PID = 2_147_483_647;
const DEFAULT_KILL_TIMEOUT_MS = 5000;

const children = new Map();

/**
 * 校验目标 PID 是否安全可杀：拒绝 <= 1（防 POSIX kill(-1) 群杀）、自身 PID 与溢出值。
 */
export function isValidTargetPid(pid) {
  return (
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 1 &&
    pid <= MAX_VALID_PID &&
    pid !== process.pid
  );
}

/**
 * 校验信号名称或编号是否合法。
 */
export function isValidSignal(signal) {
  if (typeof signal === "number") {
    return Number.isInteger(signal) && signal > 0 && signal <= 64;
  }
  if (typeof signal !== "string" || !signal.trim()) return false;
  return Object.prototype.hasOwnProperty.call(os.constants.signals ?? {}, signal);
}

export function registerChild(pid, meta = {}) {
  if (!isValidTargetPid(pid)) return false;
  children.set(pid, {
    pid,
    label: String(meta.label ?? "child"),
    startedAt: new Date().toISOString()
  });
  return true;
}

export function unregisterChild(pid) {
  return children.delete(pid);
}

export function registeredChildren() {
  return [...children.values()];
}

export function describeProcessCleanup() {
  return {
    strategy: process.platform === "win32" ? "taskkill /T /F" : "process-group",
    registered: children.size
  };
}

/**
 * 跨平台安全终止进程树（Windows taskkill /T /F + POSIX 进程组 -pid），带超时防悬挂。
 */
export async function killProcessTree(pid, options = {}) {
  if (!isValidTargetPid(pid)) {
    return { pid, killed: false, reason: "invalid-pid" };
  }
  const signal = options.signal ?? "SIGKILL";
  if (!isValidSignal(signal)) {
    return { pid, killed: false, reason: "invalid-signal" };
  }

  const platform = options.platform ?? process.platform;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Number(options.timeoutMs)
    : DEFAULT_KILL_TIMEOUT_MS;
  const execFileImpl = options.execFileImpl ?? execFile;
  const processKillImpl = options.processKillImpl ?? process.kill;

  unregisterChild(pid);

  if (platform === "win32") {
    return await new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        done({ pid, killed: false, timedOut: true, reason: `taskkill timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      timer.unref?.();

      try {
        execFileImpl(
          "taskkill",
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: timeoutMs },
          (err) => {
            if (!err) {
              done({ pid, killed: true, reason: null });
            } else {
              // 进程已退出时 taskkill 返回非零；尽力检查后给出明确状态
              try {
                processKillImpl(pid, 0);
                done({ pid, killed: false, reason: err.message });
              } catch {
                done({ pid, killed: true, reason: "already-exited" });
              }
            }
          }
        );
      } catch (err) {
        done({
          pid,
          killed: false,
          reason: err instanceof Error ? err.message : String(err)
        });
      }
    });
  }

  try {
    processKillImpl(-pid, signal);
    return { pid, killed: true, reason: null };
  } catch {
    try {
      processKillImpl(pid, signal);
      return { pid, killed: true, reason: "fallback-single-pid" };
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ESRCH") {
        return { pid, killed: true, reason: "already-exited" };
      }
      return {
        pid,
        killed: false,
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  }
}

/**
 * 受追踪的子进程启动器：校验空字节、自动登记 PID、退出/异常时自动注销。
 */
export function spawnTracked({
  command,
  args = [],
  options = {},
  label = "child",
  spawnImpl = spawn
} = {}) {
  const cmd = String(command ?? "");
  if (!cmd.trim() || cmd.includes("\0")) {
    throw new Error("spawnTracked: invalid command");
  }
  const cleanArgs = Array.isArray(args) ? args.map(String) : [];
  for (const a of cleanArgs) {
    if (a.includes("\0")) {
      throw new Error("spawnTracked: argument contains NUL byte");
    }
  }

  const child = spawnImpl(cmd, cleanArgs, options);
  if (child?.pid) {
    registerChild(child.pid, { label });
  }
  const cleanup = () => {
    if (child?.pid) unregisterChild(child.pid);
  };
  child?.once?.("exit", cleanup);
  child?.once?.("error", cleanup);
  return child;
}

/**
 * 并行清理当前进程登记的所有活跃子进程树。
 */
export async function sweepRegisteredChildren(options = {}) {
  const killImpl = options.killImpl ?? ((pid) => killProcessTree(pid, options));
  const list = registeredChildren();
  const results = await Promise.all(
    list.map(async (entry) => {
      let timer;
      const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Number(options.timeoutMs)
        : DEFAULT_KILL_TIMEOUT_MS;
      try {
        return await Promise.race([
          killImpl(entry.pid),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              resolve({ pid: entry.pid, killed: false, timedOut: true, reason: `sweep timed out after ${timeoutMs}ms` });
            }, timeoutMs);
            timer.unref?.();
          })
        ]);
      } finally {
        clearTimeout(timer);
        unregisterChild(entry.pid);
      }
    })
  );
  return {
    swept: results.length,
    results
  };
}
