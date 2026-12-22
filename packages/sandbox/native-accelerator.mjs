import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "./process-tree.mjs";
import { assertPathInside } from "./workspace-guard.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function profilePriority(profile) {
  if (profile === "release" || profile === "desktop-release") return 0;
  if (profile === "debug" || profile === "desktop-debug") return 1;
  return 2;
}

/**
 * 探测共享 Rust 引擎二进制 `equaxis-native(.exe)`（Optional Native Accelerator）。
 * 1. explicitPath / EQUAXIS_NATIVE_BIN 最高优先级；
 * 2. 存在多个候选二进制时按 mtimeMs 降序选取最新编译产物（mtime 相等时优先 release）；
 * 3. 找不到时返回 `{ available: false, binaryPath: null }`，调用方无感降级纯 Node。
 */
export function resolveNativeAccelerator({
  repoRoot = DEFAULT_REPO_ROOT,
  explicitPath,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = fs.existsSync,
  statSyncImpl = fs.statSync,
  resourcesPath = process.resourcesPath
} = {}) {
  const exeName = platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const override = explicitPath?.trim() || env?.EQUAXIS_NATIVE_BIN?.trim();
  if (override) {
    const abs = path.resolve(override);
    return existsSyncImpl(abs)
      ? { available: true, binaryPath: abs, profile: "override" }
      : { available: false, binaryPath: null, profile: "missing", missingPath: abs };
  }

  const resolvedRoot = path.resolve(repoRoot);
  const candidates = [
    { profile: "release", p: path.join(resolvedRoot, "crates", "equaxis-native", "target", "release", exeName) },
    { profile: "debug", p: path.join(resolvedRoot, "crates", "equaxis-native", "target", "debug", exeName) },
    { profile: "desktop-release", p: path.join(resolvedRoot, "desktop", "native", "target", "release", exeName) },
    { profile: "desktop-debug", p: path.join(resolvedRoot, "desktop", "native", "target", "debug", exeName) }
  ];
  if (resourcesPath) {
    candidates.push({
      profile: "packaged",
      p: path.join(resourcesPath, "native", exeName)
    });
  }

  const existing = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const item = candidates[idx];
    if (!existsSyncImpl(item.p)) continue;
    let mtimeMs = 0;
    try {
      const st = statSyncImpl(item.p);
      if (st && typeof st.isFile === "function" && !st.isFile()) {
        continue;
      }
      if (st && Number.isFinite(st.mtimeMs)) {
        mtimeMs = st.mtimeMs;
      }
    } catch {
      if (existsSyncImpl === fs.existsSync && statSyncImpl === fs.statSync) {
        continue;
      }
    }
    existing.push({
      path: item.p,
      profile: item.profile,
      mtimeMs,
      order: idx
    });
  }

  if (existing.length > 0) {
    existing.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      const prioDiff = profilePriority(a.profile) - profilePriority(b.profile);
      if (prioDiff !== 0) return prioDiff;
      return a.order - b.order;
    });
    const best = existing[0];
    return {
      available: true,
      binaryPath: best.path,
      profile: best.profile,
      mtimeMs: best.mtimeMs
    };
  }
  return { available: false, binaryPath: null, profile: "missing" };
}

function invokeRustRpcOnce(binaryPath, method, params, { spawnImpl = spawn, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(binaryPath, ["--stdio", "--oneshot"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (err) {
      reject(err);
      return;
    }

    const reqId = `acc-${Date.now()}`;
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child?.pid && child.exitCode === null) {
        void killProcessTree(child.pid).catch(() => {});
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Native accelerator RPC "${method}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const handleStdoutLine = (line) => {
      if (!line.trim()) return false;
      try {
        const msg = JSON.parse(line);
        if (msg && msg.id === reqId) {
          if (msg.ok) finish(null, msg.result);
          else finish(new Error(String(msg.error || `Native RPC "${method}" failed`)));
          return true;
        }
      } catch {
        // catch-ok: 忽略原生加速器 stdout 中的非 JSON 行输出
      }
      return false;
    };

    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => {
      stdout += String(chunk);
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (handleStdoutLine(line)) return;
      }
    });

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });

    child.once?.("error", (err) => finish(err));
    child.once?.("close", (code) => {
      if (!settled && stdout.trim()) {
        handleStdoutLine(stdout);
        stdout = "";
      }
      if (!settled) {
        finish(new Error(`Native accelerator exited (${code})${stderr ? `: ${stderr.trim()}` : ""}`));
      }
    });

    try {
      child.stdin.write(JSON.stringify({ id: reqId, method, params: params ?? {} }) + "\n");
      child.stdin.end();
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * 创建沙箱可选原生加速适配器：存在 Rust 二进制则走 Rust NDJSON-RPC，否则优雅降级纯 Node。
 */
export function createSandboxAccelerator(options = {}) {
  const resolution = resolveNativeAccelerator(options);
  const spawnImpl = options.spawnImpl ?? spawn;

  return {
    available: resolution.available,
    mode: resolution.available ? "rust" : "node",
    binaryPath: resolution.binaryPath,
    profile: resolution.profile,

    async health() {
      if (!resolution.available || !resolution.binaryPath) {
        return { ok: true, mode: "node", accelerated: false, detail: "Rust binary absent; running pure Node fallback" };
      }
      try {
        const res = await invokeRustRpcOnce(resolution.binaryPath, "health.ping", {}, { spawnImpl });
        return { ok: Boolean(res?.ok), mode: "rust", accelerated: true, version: res?.version ?? null };
      } catch (err) {
        return {
          ok: true,
          mode: "node",
          accelerated: false,
          fallbackReason: err instanceof Error ? err.message : String(err)
        };
      }
    },

    checkPath(targetPath, rootDir) {
      return assertPathInside(targetPath, rootDir);
    }
  };
}
