import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "./process-tree.mjs";
import { assertPathInside } from "./workspace-guard.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * 探测共享 Rust 引擎二进制 `equaxis-native(.exe)`（Optional Native Accelerator）。
 * 找不到时返回 `{ available: false, binaryPath: null }`，调用方无感降级纯 Node。
 */
export function resolveNativeAccelerator({
  repoRoot = DEFAULT_REPO_ROOT,
  explicitPath,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = fs.existsSync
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
    { profile: "desktop-release", p: path.join(resolvedRoot, "desktop", "native", "target", "release", exeName) }
  ];

  for (const item of candidates) {
    if (existsSyncImpl(item.p)) {
      return { available: true, binaryPath: item.p, profile: item.profile };
    }
  }
  return { available: false, binaryPath: null, profile: "missing" };
}

function invokeRustRpcOnce(binaryPath, method, params, { spawnImpl = spawn, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(binaryPath, [], {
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

    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => {
      stdout += String(chunk);
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.id === reqId) {
            if (msg.ok) finish(null, msg.result);
            else finish(new Error(String(msg.error || `Native RPC "${method}" failed`)));
            return;
          }
        } catch {
          // ignore non-json line
        }
      }
    });

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });

    child.once?.("error", (err) => finish(err));
    child.once?.("exit", (code) => {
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
