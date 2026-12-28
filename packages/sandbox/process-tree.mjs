import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

const MAX_VALID_PID = 2_147_483_647;
const DEFAULT_KILL_TIMEOUT_MS = 5000;
const POSIX_REAP_POLL_MS = 15;
const POSIX_MAX_REAP_WAIT_MS = 1500;

const children = new Map();

function readLinuxProcState(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return null;
    const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
    if (fields.length < 3) return null;
    const state = fields[0];
    const ppid = Number(fields[1]);
    const pgrp = Number(fields[2]);
    if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) return null;
    return { state, ppid, pgrp };
  } catch {
    return null;
  }
}

function buildDescendantList(rootPid, procMap) {
  const ownPgrp = procMap.get(process.pid)?.pgrp ?? null;
  const childrenByPpid = new Map();
  const groupMembers = [];
  for (const [pid, info] of procMap.entries()) {
    let list = childrenByPpid.get(info.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(info.ppid, list);
    }
    list.push(pid);
    if (info.pgrp === rootPid && pid !== rootPid) {
      groupMembers.push(pid);
    }
  }

  const visited = new Set([rootPid]);
  const queue = [rootPid];
  const descendants = [];
  const enqueue = (candidate) => {
    if (visited.has(candidate)) return;
    visited.add(candidate);
    queue.push(candidate);
    if (isValidTargetPid(candidate) && candidate !== rootPid && candidate !== process.ppid) {
      descendants.push({ pid: candidate, pgrp: procMap.get(candidate)?.pgrp ?? -1 });
    }
  };

  for (const member of groupMembers) {
    enqueue(member);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    for (const childPid of childrenByPpid.get(current) ?? []) {
      enqueue(childPid);
    }
  }
  return { descendants, ownPgrp };
}

async function collectPosixDescendants(rootPid, { platform, timeoutMs, execFileImpl }) {
  if (platform === "linux") {
    try {
      const entries = fs.readdirSync("/proc");
      const procMap = new Map();
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        const info = readLinuxProcState(pid);
        if (info) procMap.set(pid, info);
      }
      return buildDescendantList(rootPid, procMap);
    } catch {
      return { descendants: [], ownPgrp: null };
    }
  }

  return await new Promise((resolve) => {
    try {
      execFileImpl(
        "ps",
        ["-axo", "pid=,ppid=,pgid="],
        { timeout: Math.min(timeoutMs, 1000), windowsHide: true },
        (err, stdout) => {
          if (err || typeof stdout !== "string") {
            resolve({ descendants: [], ownPgrp: null });
            return;
          }
          const procMap = new Map();
          for (const line of stdout.split(/\r?\n/)) {
            const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
            if (!m) continue;
            procMap.set(Number(m[1]), { ppid: Number(m[2]), pgrp: Number(m[3]) });
          }
          resolve(buildDescendantList(rootPid, procMap));
        }
      );
    } catch {
      resolve({ descendants: [], ownPgrp: null });
    }
  });
}

function isPosixPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && typeof err === "object" && err.code === "EPERM";
  }
}

function isPosixRootActive(pid, platform) {
  if (!isPosixPidAlive(pid)) return false;
  if (platform === "linux") {
    const info = readLinuxProcState(pid);
    if (!info || info.state === "Z") return false;
  }
  return true;
}

async function waitForPosixTermination(rootPid, descendants, { platform, timeoutMs, signal, processKillImpl, ownPgrp }) {
  const deadline = Date.now() + Math.min(timeoutMs, POSIX_MAX_REAP_WAIT_MS);
  const descList = [...descendants].reverse();
  while (Date.now() < deadline) {
    let anyAlive = isPosixRootActive(rootPid, platform);
    for (const entry of descList) {
      if (isPosixPidAlive(entry.pid)) {
        anyAlive = true;
        if (signal === "SIGKILL") {
          try {
            if (entry.pgrp === entry.pid && entry.pid !== ownPgrp && isValidTargetPid(entry.pid)) {
              processKillImpl(-entry.pid, "SIGKILL");
            }
          } catch {
            // catch-ok: 后代进程组可能已在轮询期间退出
          }
          try {
            processKillImpl(entry.pid, "SIGKILL");
          } catch {
            // catch-ok: 后代进程可能已在轮询期间退出
          }
        }
      }
    }
    if (!anyAlive) return;
    await new Promise((r) => setTimeout(r, POSIX_REAP_POLL_MS));
  }
}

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

  const useCustomKill = typeof options.processKillImpl === "function";
  const shouldWalkDescendants = !useCustomKill || typeof options.collectDescendantsImpl === "function";
  let descendants = [];
  let ownPgrp = null;

  if (shouldWalkDescendants) {
    const collected = typeof options.collectDescendantsImpl === "function"
      ? await options.collectDescendantsImpl(pid)
      : await collectPosixDescendants(pid, { platform, timeoutMs, execFileImpl });
    descendants = Array.isArray(collected?.descendants) ? collected.descendants : [];
    ownPgrp = typeof collected?.ownPgrp === "number" ? collected.ownPgrp : null;

    // 逆序先终止最深层/脱离进程组的孙进程，避免父进程先退出后孤儿进程脱离追踪
    for (const entry of [...descendants].reverse()) {
      const targetPid = entry?.pid;
      const targetPgrp = entry?.pgrp;
      if (!isValidTargetPid(targetPid) || targetPid === pid || targetPid === process.ppid) continue;
      if (targetPgrp === targetPid && targetPid !== ownPgrp) {
        try {
          processKillImpl(-targetPid, signal);
        } catch {
          // catch-ok: 脱离进程组可能已提前退出或无权限
        }
      }
      try {
        processKillImpl(targetPid, signal);
      } catch {
        // catch-ok: 后代进程可能已随进程组退出
      }
    }
  }

  let result;
  try {
    processKillImpl(-pid, signal);
    result = { pid, killed: true, reason: null };
  } catch {
    try {
      processKillImpl(pid, signal);
      result = { pid, killed: true, reason: "fallback-single-pid" };
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ESRCH") {
        result = { pid, killed: true, reason: "already-exited" };
      } else {
        result = {
          pid,
          killed: false,
          reason: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }

  if ((!useCustomKill && signal === "SIGKILL") || options.waitForExit === true) {
    await waitForPosixTermination(pid, descendants, {
      platform,
      timeoutMs,
      signal,
      processKillImpl,
      ownPgrp
    });
  }

  return result;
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
