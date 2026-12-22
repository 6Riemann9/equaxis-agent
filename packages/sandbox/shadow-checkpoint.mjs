import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertPathInsideBase, assertSafePathSegments, isSameOrInside } from "#protocol/path-safety";
import { resolveEquaxisProjectDataDir } from "#protocol/equaxis-paths";
import { resolveNativeAccelerator } from "./native-accelerator.mjs";
import { killProcessTree } from "./process-tree.mjs";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const MAX_STDERR_BYTES = 8 * 1024;
const RUNTIME_OPT_KEYS = new Set([
  "repoRoot",
  "binaryPath",
  "explicitPath",
  "env",
  "platform",
  "existsSyncImpl",
  "spawnImpl",
  "timeoutMs",
  "rpcImpl"
]);

/**
 * 影子 Checkpoint 原生调用错误（携带结构化错误码 `code`）。
 */
export class ShadowCheckpointError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "ShadowCheckpointError";
    this.code = code;
  }
}

function splitInputAndRuntime(input = {}, runtimeOpts = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ShadowCheckpointError("INVALID_PARAMS", "Shadow checkpoint parameters must be an object");
  }
  const rpcInput = {};
  const mergedRuntime = { ...(runtimeOpts && typeof runtimeOpts === "object" ? runtimeOpts : {}) };
  for (const [key, value] of Object.entries(input)) {
    if (RUNTIME_OPT_KEYS.has(key)) {
      if (mergedRuntime[key] === undefined) {
        mergedRuntime[key] = value;
      }
    } else {
      rpcInput[key] = value;
    }
  }
  return { rpcInput, runtime: mergedRuntime };
}

function assertRequiredNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ShadowCheckpointError("INVALID_PARAMS", `Invalid "${fieldName}": non-empty string is required`);
  }
  if (value.includes("\0")) {
    throw new ShadowCheckpointError("INVALID_PARAMS", `Invalid "${fieldName}": NUL byte is not allowed`);
  }
  return value;
}

function assertOptionalNonEmptyString(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new ShadowCheckpointError("INVALID_PARAMS", `Invalid "${fieldName}": expected non-empty string`);
  }
  if (value.includes("\0")) {
    throw new ShadowCheckpointError("INVALID_PARAMS", `Invalid "${fieldName}": NUL byte is not allowed`);
  }
  return value.trim();
}

function assertOptionalLabel(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "label": expected string');
  }
  if (value.includes("\0")) {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "label": NUL byte is not allowed');
  }
  return value;
}

function assertOptionalPositiveInt(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new ShadowCheckpointError("INVALID_PARAMS", `Invalid "${fieldName}": expected positive integer`);
  }
  return value;
}

function assertOptionalBoolean(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new ShadowCheckpointError("INVALID_PARAMS", `Invalid "${fieldName}": expected boolean`);
  }
  return value;
}

function validateAndNormalizeCwd(rawCwd) {
  const cwdStr = assertRequiredNonEmptyString(rawCwd, "cwd");
  return path.resolve(cwdStr);
}

function validateShadowDir(shadowDir, resolvedCwd, runtime = {}) {
  if (shadowDir === undefined || shadowDir === null) return undefined;
  const raw = assertRequiredNonEmptyString(shadowDir, "shadowDir");

  try {
    assertSafePathSegments(raw, {
      allowEmpty: false,
      allowAbsolute: true,
      rejectUnc: true,
      rejectTraversal: true
    });
  } catch (err) {
    throw new ShadowCheckpointError(
      "INVALID_PARAMS",
      `Invalid "shadowDir": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let relPath;
  const isAbsLike = path.isAbsolute(raw) || raw.startsWith("/") || raw.startsWith("\\");
  if (!isAbsLike) {
    try {
      const checked = assertPathInsideBase(raw, resolvedCwd);
      relPath = checked.relPath;
    } catch (err) {
      throw new ShadowCheckpointError(
        "INVALID_PARAMS",
        `Invalid "shadowDir": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    const resolvedTarget = path.resolve(raw);
    const projectDataDir = resolveEquaxisProjectDataDir(resolvedCwd, {
      env: runtime.env,
      platform: runtime.platform
    });
    const matchedRoot = isSameOrInside(resolvedCwd, resolvedTarget)
      ? resolvedCwd
      : isSameOrInside(projectDataDir, resolvedTarget)
        ? projectDataDir
        : null;
    if (!matchedRoot) {
      throw new ShadowCheckpointError(
        "INVALID_PARAMS",
        `Invalid "shadowDir": path escapes workspace root (${raw})`
      );
    }
    try {
      const checked = assertPathInsideBase(raw, matchedRoot);
      relPath = checked.relPath;
    } catch (err) {
      throw new ShadowCheckpointError(
        "INVALID_PARAMS",
        `Invalid "shadowDir": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (!relPath || relPath === ".") {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "shadowDir": must not be workspace root itself');
  }
  if (relPath.split("/").some((seg) => seg.toLowerCase() === ".git")) {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "shadowDir": must not overlap workspace .git');
  }
  return raw;
}

function resolveAcceleratorForShadow(runtime = {}) {
  return resolveNativeAccelerator({
    repoRoot: runtime.repoRoot,
    explicitPath: runtime.binaryPath ?? runtime.explicitPath,
    env: runtime.env,
    platform: runtime.platform,
    existsSyncImpl: runtime.existsSyncImpl
  });
}

function invokeShadowRpcOnce(binaryPath, method, params, runtime = {}) {
  const spawnImpl = runtime.spawnImpl ?? spawn;
  const timeoutMs =
    typeof runtime.timeoutMs === "number" && Number.isFinite(runtime.timeoutMs) && runtime.timeoutMs > 0
      ? runtime.timeoutMs
      : DEFAULT_RPC_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(binaryPath, ["--stdio", "--oneshot"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (err) {
      reject(
        new ShadowCheckpointError(
          "RPC_ERROR",
          `Failed to spawn equaxis-native for "${method}": ${err instanceof Error ? err.message : String(err)}`
        )
      );
      return;
    }

    const reqId = `chk-${randomUUID()}`;
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err && spawnImpl === spawn && child?.pid && child.exitCode === null && child.signalCode === null) {
        void killProcessTree(child.pid).catch(() => {});
      }
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(
        new ShadowCheckpointError(
          "RPC_TIMEOUT",
          `Shadow checkpoint RPC "${method}" timed out after ${timeoutMs}ms`
        )
      );
    }, timeoutMs);
    timer.unref?.();

    const handleStdoutLine = (line) => {
      if (!line.trim()) return false;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return false;
      }
      if (msg && msg.id === reqId) {
        if (msg.ok) {
          finish(null, msg.result);
        } else {
          finish(
            new ShadowCheckpointError(
              "RPC_ERROR",
              String(msg.error || `Native shadow checkpoint RPC "${method}" failed`)
            )
          );
        }
        return true;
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
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += String(chunk).slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    });

    child.once?.("error", (err) => {
      finish(
        new ShadowCheckpointError(
          "RPC_ERROR",
          err instanceof Error ? err.message : String(err)
        )
      );
    });

    child.once?.("close", (code) => {
      if (!settled && stdout.trim()) {
        handleStdoutLine(stdout);
        stdout = "";
      }
      if (!settled) {
        const detail = stderr.trim();
        finish(
          new ShadowCheckpointError(
            "RPC_ERROR",
            `equaxis-native exited (${code}) before answering "${method}"${detail ? `: ${detail}` : ""}`
          )
        );
      }
    });

    try {
      child.stdin.write(JSON.stringify({ id: reqId, method, params }) + "\n");
      child.stdin.end();
    } catch (err) {
      finish(
        new ShadowCheckpointError(
          "RPC_ERROR",
          err instanceof Error ? err.message : String(err)
        )
      );
    }
  });
}

async function callShadowCheckpointRpc(method, rpcParams, runtime = {}) {
  if (typeof runtime.rpcImpl === "function") {
    return await runtime.rpcImpl(method, rpcParams, runtime);
  }
  const resolution = resolveAcceleratorForShadow(runtime);
  if (!resolution.available || !resolution.binaryPath) {
    const hint = resolution.missingPath ? ` (checked: ${resolution.missingPath})` : "";
    throw new ShadowCheckpointError(
      "NATIVE_UNAVAILABLE",
      `Shadow checkpoint requires equaxis-native binary, which is currently unavailable${hint}. Build crates/equaxis-native or set EQUAXIS_NATIVE_BIN.`
    );
  }
  return await invokeShadowRpcOnce(resolution.binaryPath, method, rpcParams, runtime);
}

/**
 * 检测基于独立 Shadow Git 的原生 Checkpoint 引擎（`equaxis-native`）是否可用。
 */
export function isShadowCheckpointAvailable(options = {}) {
  if (typeof options?.rpcImpl === "function") return true;
  return Boolean(resolveAcceleratorForShadow(options).available);
}

/**
 * 调用 `checkpoint.snapshot` 为指定工作区创建整仓原子影子快照（含 untracked 文件）。
 */
export async function createShadowCheckpoint(params = {}, runtimeOpts = {}) {
  const { rpcInput, runtime } = splitInputAndRuntime(params, runtimeOpts);
  const cwd = validateAndNormalizeCwd(rpcInput.cwd);
  const shadowDir = validateShadowDir(rpcInput.shadowDir, cwd, runtime);
  const label = assertOptionalLabel(rpcInput.label);
  const maxFileBytes = assertOptionalPositiveInt(rpcInput.maxFileBytes, "maxFileBytes");

  const payload = { cwd };
  if (shadowDir !== undefined) payload.shadowDir = shadowDir;
  if (label !== undefined) payload.label = label;
  if (maxFileBytes !== undefined) payload.maxFileBytes = maxFileBytes;

  return await callShadowCheckpointRpc("checkpoint.snapshot", payload, runtime);
}

/**
 * 调用 `checkpoint.list` 按时间倒序列出工作区的影子快照元数据。
 */
export async function listShadowCheckpoints(params = {}, runtimeOpts = {}) {
  const { rpcInput, runtime } = splitInputAndRuntime(params, runtimeOpts);
  const cwd = validateAndNormalizeCwd(rpcInput.cwd);
  const shadowDir = validateShadowDir(rpcInput.shadowDir, cwd, runtime);
  const limit = assertOptionalPositiveInt(rpcInput.limit, "limit");

  const payload = { cwd };
  if (shadowDir !== undefined) payload.shadowDir = shadowDir;
  if (limit !== undefined) payload.limit = limit;

  const res = await callShadowCheckpointRpc("checkpoint.list", payload, runtime);
  if (Array.isArray(res)) {
    return { checkpoints: res, shadowDir: shadowDir ?? null, elapsedMs: 0 };
  }
  return {
    checkpoints: Array.isArray(res?.checkpoints) ? res.checkpoints : [],
    shadowDir: res?.shadowDir ?? shadowDir ?? null,
    elapsedMs: typeof res?.elapsedMs === "number" ? res.elapsedMs : 0
  };
}

/**
 * 调用 `checkpoint.diff` 对比两个快照或快照与当前工作区的变更文件、增删行与 unified diff。
 */
export async function diffShadowCheckpoint(params = {}, runtimeOpts = {}) {
  const { rpcInput, runtime } = splitInputAndRuntime(params, runtimeOpts);
  const cwd = validateAndNormalizeCwd(rpcInput.cwd);
  const shadowDir = validateShadowDir(rpcInput.shadowDir, cwd, runtime);
  const rawFrom = rpcInput.from ?? rpcInput.base ?? rpcInput.baseId ?? rpcInput.id ?? rpcInput.checkpointId;
  const from = assertRequiredNonEmptyString(rawFrom, "from");
  const rawTo = rpcInput.to ?? rpcInput.target ?? rpcInput.targetId;
  const to = assertOptionalNonEmptyString(rawTo, "to");
  const maxDiffBytes = assertOptionalPositiveInt(rpcInput.maxDiffBytes, "maxDiffBytes");
  const maxFileBytes = assertOptionalPositiveInt(rpcInput.maxFileBytes, "maxFileBytes");

  const payload = { cwd, from };
  if (to !== undefined) payload.to = to;
  if (shadowDir !== undefined) payload.shadowDir = shadowDir;
  if (maxDiffBytes !== undefined) payload.maxDiffBytes = maxDiffBytes;
  if (maxFileBytes !== undefined) payload.maxFileBytes = maxFileBytes;

  return await callShadowCheckpointRpc("checkpoint.diff", payload, runtime);
}

export function isShadowPreviewHash(value) {
  return typeof value === "string" && /^shadow-v1:[a-f0-9]{64}$/.test(value);
}

/** 旧二进制会忽略未知字段。采用单独的执行方法，禁止降级为未校验的工作区恢复。 */
export async function restoreShadowCheckpoint(params = {}, runtimeOpts = {}) {
  const { rpcInput, runtime } = splitInputAndRuntime(params, runtimeOpts);
  const cwd = validateAndNormalizeCwd(rpcInput.cwd);
  const shadowDir = validateShadowDir(rpcInput.shadowDir, cwd, runtime);
  const rawId = rpcInput.id ?? rpcInput.checkpointId ?? rpcInput.commit;
  const id = assertRequiredNonEmptyString(rawId, "id");
  const dryRun = assertOptionalBoolean(rpcInput.dryRun, "dryRun");
  const maxFileBytes = assertOptionalPositiveInt(rpcInput.maxFileBytes, "maxFileBytes");

  const payload = { cwd, id };
  if (dryRun !== undefined) payload.dryRun = dryRun;
  if (shadowDir !== undefined) payload.shadowDir = shadowDir;
  if (maxFileBytes !== undefined) payload.maxFileBytes = maxFileBytes;

  let previewHash = rpcInput.previewHash;
  if (previewHash !== undefined && !isShadowPreviewHash(previewHash)) {
    throw new ShadowCheckpointError("INVALID_PARAMS", "Invalid shadow checkpoint previewHash");
  }
  if (dryRun || previewHash === undefined) {
    const preview = await callShadowCheckpointRpc("checkpoint.restore", { ...payload, dryRun: true }, runtime);
    if (!preview?.dryRun || !isShadowPreviewHash(preview.previewHash)) {
      throw new ShadowCheckpointError("PREVIEW_UNSUPPORTED", "CHECKPOINT_PREVIEW_UNSUPPORTED");
    }
    if (dryRun) return preview;
    previewHash = preview.previewHash;
  }
  try {
    return await callShadowCheckpointRpc("checkpoint.restoreVerified", { ...payload, dryRun: false, previewHash }, runtime);
  } catch (error) {
    if (/unknown method.*checkpoint\.restoreVerified/i.test(String(error?.message ?? error))) {
      throw new ShadowCheckpointError("PREVIEW_UNSUPPORTED", "CHECKPOINT_PREVIEW_UNSUPPORTED");
    }
    throw error;
  }
}
