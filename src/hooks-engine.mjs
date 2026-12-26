import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSensitiveValue } from "#observability";
import {
  DEFAULT_HOOKS_LOG_REL_PATH,
  DEFAULT_HOOK_MAX_LOG_ENTRIES,
  DEFAULT_HOOK_MAX_OUTPUT_BYTES,
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOKS_CONFIG_SCHEMA_VERSION,
  HOOK_FAILURE_POLICIES,
  HOOK_LIFECYCLE_EVENTS,
  MAX_HOOK_TIMEOUT_MS,
  MIN_HOOK_TIMEOUT_MS,
  clampHookTimeout,
  defaultHooksLogPath,
  globalHooksConfigPath,
  isValidHookLifecycleEvent,
  isValidHookMatcher,
  matchHookPattern,
  projectHooksConfigPath,
  projectHooksWritePath,
  resolveHookEventTarget,
  validateHooksConfig
} from "#protocol/hooks-schema";
import { SENSITIVE_KEY_RE, containsSecretText, redactSecretText } from "#protocol/secrets";
import { buildToolSubprocessEnv } from "#sandbox/os-backends";
import { killProcessTree, unregisterChild } from "#sandbox/process-tree";
import { spawnManaged } from "#sandbox/spawn-managed";

export {
  DEFAULT_HOOKS_LOG_REL_PATH,
  DEFAULT_HOOK_MAX_LOG_ENTRIES,
  DEFAULT_HOOK_MAX_OUTPUT_BYTES,
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOKS_CONFIG_SCHEMA_VERSION,
  HOOK_FAILURE_POLICIES,
  HOOK_LIFECYCLE_EVENTS,
  MAX_HOOK_TIMEOUT_MS,
  MIN_HOOK_TIMEOUT_MS,
  clampHookTimeout,
  defaultHooksLogPath,
  globalHooksConfigPath,
  isValidHookMatcher,
  matchHookPattern,
  projectHooksConfigPath,
  validateHooksConfig
};

const ENV_SECRET_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|aws_|anthropic|openai|deepseek|gemini|authorization|cookie)/i;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: Atomics.wait throws when SharedArrayBuffer wait is disallowed on the current thread
  }
}

function writeFileAtomicSync(filePath, content) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `.hooks-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`);
  try {
    fs.writeFileSync(tmpFile, content, "utf8");
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        fs.renameSync(tmpFile, resolved);
        return;
      } catch (error) {
        if (!WINDOWS_RETRY_CODES.has(error?.code) || attempt === 5) {
          throw error;
        }
        pauseSyncMs(8 * attempt);
      }
    }
  } finally {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch (cleanupErr) {
        if (cleanupErr?.code !== "ENOENT") {
          console.warn(
            `[hooks-engine] temp file cleanup failed (${path.basename(tmpFile)}): ${redactSecretText(
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            )}`
          );
        }
      }
    }
  }
}

function readAndValidateHooksFile(filePath, scope) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, hooks: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot parse hooks config ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const checked = validateHooksConfig(parsed, { throwOnError: true, source: filePath });
  return {
    exists: true,
    hooks: checked.config.hooks.map((rule) => ({ ...rule, scope }))
  };
}

/**
 * 安全加载并合并用户全局 `~/.equaxis/hooks.json` 与项目级 `.pi/hooks.json`。
 * 相同 `id` 的项目级规则会覆盖全局规则，从而允许项目显式定制或禁用全局 Hook。
 *
 * @param {string} [cwd]
 * @param {{ homeDir?: string; globalConfigPath?: string; projectConfigPath?: string; skipProject?: boolean }} [options]
 */
export function loadHooksConfig(cwd = process.cwd(), options = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const globalPath = options.globalConfigPath
    ? path.resolve(options.globalConfigPath)
    : globalHooksConfigPath(options.homeDir);
  const projectPath = options.projectConfigPath
    ? path.resolve(options.projectConfigPath)
    : projectHooksConfigPath(resolvedCwd);

  const globalLayer = readAndValidateHooksFile(globalPath, "global");
  const sameGlobalAndProject =
    process.platform === "win32"
      ? path.resolve(globalPath).toLowerCase() === path.resolve(projectPath).toLowerCase()
      : path.resolve(globalPath) === path.resolve(projectPath);
  const projectLayer =
    options.skipProject || sameGlobalAndProject
      ? { exists: false, hooks: [] }
      : readAndValidateHooksFile(projectPath, "project");

  const merged = [];
  const idToIndex = new Map();

  for (const rule of globalLayer.hooks) {
    idToIndex.set(rule.id, merged.length);
    merged.push(rule);
  }
  for (const rule of projectLayer.hooks) {
    if (idToIndex.has(rule.id)) {
      merged[idToIndex.get(rule.id)] = rule;
    } else {
      idToIndex.set(rule.id, merged.length);
      merged.push(rule);
    }
  }

  return {
    version: HOOKS_CONFIG_SCHEMA_VERSION,
    hooks: merged,
    globalPath,
    projectPath,
    globalHooks: globalLayer.hooks,
    projectHooks: projectLayer.hooks,
    sources: {
      globalExists: globalLayer.exists,
      projectExists: projectLayer.exists
    }
  };
}

/**
 * 校验并将 Hooks 配置原子写入项目 `.pi/hooks.json` 或全局 `~/.equaxis/hooks.json`。
 *
 * @param {string} cwd
 * @param {unknown} config
 * @param {{ scope?: "project" | "global"; filePath?: string; homeDir?: string; projectConfigPath?: string; globalConfigPath?: string }} [options]
 */
export function saveHooksConfig(cwd, config, options = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  let targetPath;
  if (options.filePath) {
    targetPath = path.resolve(options.filePath);
  } else if (options.scope === "global") {
    targetPath = options.globalConfigPath
      ? path.resolve(options.globalConfigPath)
      : globalHooksConfigPath(options.homeDir);
  } else {
    targetPath = options.projectConfigPath
      ? path.resolve(options.projectConfigPath)
      : projectHooksWritePath(resolvedCwd);
  }

  const checked = validateHooksConfig(config, { throwOnError: true, source: targetPath });
  const persistedHooks = checked.config.hooks.map(({ scope: _scope, ...rest }) => rest);
  const persistedConfig = {
    version: HOOKS_CONFIG_SCHEMA_VERSION,
    hooks: persistedHooks
  };

  writeFileAtomicSync(targetPath, `${JSON.stringify(persistedConfig, null, 2)}\n`);
  return {
    ok: true,
    filePath: targetPath,
    config: persistedConfig
  };
}

function buildHookChildEnv({ baseEnv, envAllowlist, cwd, event, rule, runId, context }) {
  const safeAllowlist = (Array.isArray(envAllowlist) ? envAllowlist : []).filter((key) => {
    if (typeof key !== "string" || !key.trim()) return false;
    if (key.toUpperCase().startsWith("PI_")) return false;
    return !SENSITIVE_KEY_RE.test(key) && !ENV_SECRET_KEY_RE.test(key);
  });

  const extra = {
    EQUAXIS_HOOK_EVENT: event,
    EQUAXIS_HOOK_ID: rule.id,
    EQUAXIS_HOOK_NAME: rule.name,
    EQUAXIS_HOOK_MATCHER: rule.matcher,
    EQUAXIS_HOOK_ON_FAILURE: rule.onFailure,
    EQUAXIS_HOOK_RUN_ID: runId,
    EQUAXIS_HOOK_CWD: cwd
  };
  if (typeof context?.sessionId === "string" && context.sessionId.trim()) {
    extra.EQUAXIS_HOOK_SESSION_ID = redactSecretText(context.sessionId.trim());
  }
  if (typeof context?.toolName === "string" && context.toolName.trim()) {
    extra.EQUAXIS_HOOK_TOOL_NAME = redactSecretText(context.toolName.trim());
  }
  if (typeof context?.traceId === "string" && context.traceId.trim()) {
    extra.EQUAXIS_HOOK_TRACE_ID = redactSecretText(context.traceId.trim());
  }

  const sanitized = buildToolSubprocessEnv(baseEnv, {
    scrub: true,
    allowlist: safeAllowlist,
    extra
  });

  // 二次防御：剔除任何匹配凭据键名或包含高置信明文密钥的环境变量（路径变量除外）
  for (const [key, val] of Object.entries(sanitized)) {
    if (key.toUpperCase() === "PATH" || key.toUpperCase() === "PATHEXT") continue;
    if (SENSITIVE_KEY_RE.test(key) || ENV_SECRET_KEY_RE.test(key) || containsSecretText(val)) {
      delete sanitized[key];
    }
  }
  return sanitized;
}

function createStreamCollector(maxBytes) {
  const chunks = [];
  let collectedBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (collectedBytes >= maxBytes) {
        if (buf.length > 0) truncated = true;
        return;
      }
      const remaining = maxBytes - collectedBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        collectedBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        collectedBytes = maxBytes;
        truncated = true;
      }
    },
    result() {
      const text = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
      return {
        text: redactSecretText(text),
        truncated
      };
    }
  };
}

function determineFailureStatus(event, rule, timedOut) {
  if (timedOut) {
    return {
      status: "timeout",
      blocked: event === "PreToolUse" && rule.onFailure === "block"
    };
  }
  if (event === "PreToolUse" && rule.onFailure === "block") {
    return { status: "blocked", blocked: true };
  }
  if (rule.onFailure === "warn") {
    return { status: "warn", blocked: false };
  }
  return { status: "error", blocked: false };
}

function formatFailureReason(rule, { timedOut, aborted, abortReason, exitCode, spawnError, stderr }) {
  if (aborted) {
    const detail = abortReason ? `: ${String(abortReason).trim().slice(0, 200)}` : "";
    return `Hook "${rule.name}" (${rule.id}) aborted${detail}`;
  }
  if (timedOut) {
    return `Hook "${rule.name}" (${rule.id}) timed out after ${rule.timeoutMs}ms`;
  }
  if (spawnError) {
    return `Hook "${rule.name}" (${rule.id}) failed to spawn: ${spawnError}`;
  }
  const stderrTail = stderr ? `: ${stderr.trim().slice(0, 240)}` : "";
  return `Hook "${rule.name}" (${rule.id}) exited with code ${exitCode ?? "unknown"}${stderrTail}`;
}

function stripSignalFromContext(context) {
  if (!isPlainObject(context)) return {};
  if (!Object.prototype.hasOwnProperty.call(context, "signal")) return context;
  const { signal: _signal, ...rest } = context;
  return rest;
}

/**
 * 创建 Hooks 受控执行引擎实例。
 *
 * @param {{
 *   cwd?: string;
 *   config?: unknown;
 *   homeDir?: string;
 *   globalConfigPath?: string;
 *   projectConfigPath?: string;
 *   maxLogEntries?: number;
 *   maxOutputBytes?: number;
 *   persistLog?: boolean;
 *   logFile?: string;
 *   env?: Record<string, string | undefined>;
 *   envAllowlist?: string[];
 *   spawnImpl?: typeof import("node:child_process").spawn;
 *   killProcessTreeImpl?: typeof killProcessTree;
 *   onLog?: (entry: any) => void;
 * }} [options]
 */
export function createHooksEngine(options = {}) {
  const cwd = path.resolve(String(options.cwd ?? process.cwd()));
  const maxLogEntries = Number.isInteger(options.maxLogEntries) && options.maxLogEntries > 0
    ? options.maxLogEntries
    : DEFAULT_HOOK_MAX_LOG_ENTRIES;
  const maxOutputBytes = Number.isInteger(options.maxOutputBytes) && options.maxOutputBytes > 0
    ? options.maxOutputBytes
    : DEFAULT_HOOK_MAX_OUTPUT_BYTES;
  const logFile = typeof options.logFile === "string" && options.logFile.trim()
    ? path.resolve(cwd, options.logFile.trim())
    : options.persistLog === true
      ? defaultHooksLogPath(cwd)
      : null;
  const baseEnv = options.env ?? process.env;
  const envAllowlist = Array.isArray(options.envAllowlist) ? options.envAllowlist : [];
  const spawnImpl = options.spawnImpl;
  const killProcessTreeImpl = options.killProcessTreeImpl ?? killProcessTree;
  const onLog = typeof options.onLog === "function" ? options.onLog : null;

  let currentConfig = options.config !== undefined
    ? validateHooksConfig(options.config, { throwOnError: true }).config
    : loadHooksConfig(cwd, {
        homeDir: options.homeDir,
        globalConfigPath: options.globalConfigPath,
        projectConfigPath: options.projectConfigPath
      });

  const ringLogs = [];

  function recordLog(entry) {
    const cleanEntry = redactSensitiveValue(entry);
    if (ringLogs.length >= maxLogEntries) {
      ringLogs.splice(0, ringLogs.length - maxLogEntries + 1);
    }
    ringLogs.push(cleanEntry);

    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.appendFileSync(logFile, `${JSON.stringify(cleanEntry)}\n`, "utf8");
      } catch (error) {
        console.warn(
          `[hooks-engine] failed to persist hook log: ${redactSecretText(
            error instanceof Error ? error.message : String(error)
          )}`
        );
      }
    }

    if (onLog) {
      try {
        onLog(cleanEntry);
      } catch (error) {
        console.warn(
          `[hooks-engine] onLog observer error: ${redactSecretText(
            error instanceof Error ? error.message : String(error)
          )}`
        );
      }
    }
    return cleanEntry;
  }

  async function executeSingleHook(rule, event, target, context, runOptions = {}) {
    const runId = `hook-${crypto.randomUUID().slice(0, 12)}`;
    const startedAtMs = Date.now();
    const timestamp = new Date(startedAtMs).toISOString();
    const timeoutMs = clampHookTimeout(rule.timeoutMs);
    const abortSignal = runOptions?.signal ?? context?.signal ?? null;
    const cleanContext = stripSignalFromContext(context);

    if (abortSignal?.aborted) {
      const abortReason = abortSignal.reason ? String(abortSignal.reason) : "";
      const { status, blocked } = determineFailureStatus(event, rule, false);
      const reason = formatFailureReason(rule, {
        timedOut: false,
        aborted: true,
        abortReason,
        exitCode: null,
        spawnError: null,
        stderr: ""
      });
      const result = {
        runId,
        timestamp,
        event,
        ruleId: rule.id,
        ruleName: rule.name,
        matcher: rule.matcher,
        onFailure: rule.onFailure,
        target,
        ok: false,
        status,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        blocked,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        error: abortReason || "aborted",
        reason
      };
      recordLog(result);
      return result;
    }

    const sanitizedPayload = redactSensitiveValue({
      event,
      runId,
      timestamp,
      cwd,
      target,
      hook: {
        id: rule.id,
        name: rule.name,
        matcher: rule.matcher,
        onFailure: rule.onFailure
      },
      context: cleanContext
    });
    const stdinText = `${JSON.stringify(sanitizedPayload)}\n`;
    const childEnv = buildHookChildEnv({
      baseEnv,
      envAllowlist,
      cwd,
      event,
      rule,
      runId,
      context: cleanContext
    });

    const stdoutCollector = createStreamCollector(maxOutputBytes);
    const stderrCollector = createStreamCollector(maxOutputBytes);

    let child;
    try {
      child = spawnManaged(rule.command, rule.args, {
        cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        trackProcessTree: true,
        processLabel: `hook:${rule.id}`,
        // POSIX 下将子进程置于独立进程组，便于 killProcessTree(-pid) 清理整棵进程树
        detached: process.platform !== "win32",
        ...(spawnImpl ? { spawnImpl } : {}),
        ...(options.platform ? { platform: options.platform } : {})
      });
    } catch (error) {
      const spawnError = error instanceof Error ? error.message : String(error);
      const { status, blocked } = determineFailureStatus(event, rule, false);
      const reason = formatFailureReason(rule, { timedOut: false, aborted: false, exitCode: null, spawnError, stderr: "" });
      const result = {
        runId,
        timestamp,
        event,
        ruleId: rule.id,
        ruleName: rule.name,
        matcher: rule.matcher,
        onFailure: rule.onFailure,
        target,
        ok: false,
        status,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        blocked,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        error: spawnError,
        reason
      };
      recordLog(result);
      return result;
    }

    return await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let abortReason = "";
      let timer = null;
      let closeGraceTimer = null;
      let killPromise = null;

      const triggerTreeKill = () => {
        if (killPromise) return;
        const pid = child.pid;
        killPromise = (
          pid
            ? Promise.resolve(killProcessTreeImpl(pid, { signal: "SIGKILL" })).catch(() => null)
            : Promise.resolve(null)
        ).finally(() => {
          if (settled) return;
          closeGraceTimer = setTimeout(() => {
            for (const stream of [child.stdout, child.stderr, child.stdin]) {
              try {
                stream?.destroy?.();
              } catch {
                // catch-ok: ignore stream destroy race during hook termination cleanup
              }
            }
            void finalize({ exitCode: null, signal: "SIGKILL", spawnError: null });
          }, 250);
          closeGraceTimer.unref?.();
        });
      };

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        abortReason = abortSignal?.reason ? String(abortSignal.reason) : "";
        triggerTreeKill();
      };

      const finalize = async ({ exitCode, signal, spawnError }) => {
        if (settled) return;
        settled = true;
        if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
        if (timer) clearTimeout(timer);
        if (closeGraceTimer) clearTimeout(closeGraceTimer);
        if (killPromise) {
          await killPromise;
        }
        if (child?.pid) unregisterChild(child.pid);

        const out = stdoutCollector.result();
        const errOut = stderrCollector.result();
        const durationMs = Math.max(0, Date.now() - startedAtMs);
        const succeeded = !timedOut && !aborted && !spawnError && exitCode === 0;

        let status = "ok";
        let blocked = false;
        let reason = null;
        if (!succeeded) {
          const outcome = determineFailureStatus(event, rule, timedOut);
          status = outcome.status;
          blocked = outcome.blocked;
          reason = formatFailureReason(rule, {
            timedOut,
            aborted,
            abortReason,
            exitCode,
            spawnError,
            stderr: errOut.text
          });
        }

        const result = {
          runId,
          timestamp,
          event,
          ruleId: rule.id,
          ruleName: rule.name,
          matcher: rule.matcher,
          onFailure: rule.onFailure,
          target,
          ok: succeeded,
          status,
          exitCode: exitCode ?? null,
          signal: signal ?? null,
          timedOut,
          aborted,
          blocked,
          durationMs,
          stdout: out.text,
          stderr: errOut.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: errOut.truncated,
          error: spawnError ?? (aborted ? (abortReason || "aborted") : null),
          reason
        };
        recordLog(result);
        resolve(result);
      };

      child.stdout?.on("data", (chunk) => stdoutCollector.push(chunk));
      child.stderr?.on("data", (chunk) => stderrCollector.push(chunk));

      if (child.stdin) {
        child.stdin.on("error", () => {
          // 子进程提前关闭管道时忽略 EPIPE
        });
        try {
          child.stdin.end(stdinText, "utf8");
        } catch (error) {
          if (error?.code !== "EPIPE" && error?.code !== "ERR_STREAM_DESTROYED") {
            console.warn(
              `[hooks-engine] hook stdin write error: ${redactSecretText(
                error instanceof Error ? error.message : String(error)
              )}`
            );
          }
        }
      }

      child.once("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        void finalize({ exitCode: null, signal: null, spawnError: msg });
      });

      child.once("close", (code, signal) => {
        void finalize({ exitCode: code, signal, spawnError: null });
      });

      if (abortSignal) {
        if (abortSignal.aborted) onAbort();
        else abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        triggerTreeKill();
      }, timeoutMs);
      timer.unref?.();
    });
  }

  /**
   * 按序执行匹配指定生命周期事件的启用 Hook 规则。
   * 当 `event === "PreToolUse"` 且匹配规则非零退出、超时或中止且 `onFailure === "block"` 时立即阻断返回。
   *
   * @param {string} event
   * @param {Record<string, any>} [context]
   * @param {{ signal?: AbortSignal }} [runOptions]
   */
  async function runEvent(event, context = {}, runOptions = {}) {
    if (!isValidHookLifecycleEvent(event)) {
      throw new Error(`Invalid hook lifecycle event "${String(event)}" (expected: ${HOOK_LIFECYCLE_EVENTS.join(", ")})`);
    }
    const abortSignal = runOptions?.signal ?? context?.signal ?? null;
    const target = resolveHookEventTarget(event, context);
    const matchingRules = (currentConfig.hooks ?? []).filter(
      (rule) => rule.enabled && rule.event === event && matchHookPattern(rule.matcher, target)
    );

    const results = [];
    for (let i = 0; i < matchingRules.length; i += 1) {
      const rule = matchingRules[i];
      if (abortSignal?.aborted && results.length > 0) {
        // 已中止后不再继续拉起后续普通 Hook；若存在未完成的 PreToolUse block 规则则按 fail-closed 零派生阻断
        const pendingBlockRule = event === "PreToolUse"
          ? matchingRules.slice(i).find((r) => r.onFailure === "block")
          : null;
        if (pendingBlockRule) {
          const outcome = await executeSingleHook(pendingBlockRule, event, target, context, { signal: abortSignal });
          results.push(outcome);
          return {
            event,
            blocked: true,
            aborted: true,
            reason: outcome.reason ?? `Blocked by PreToolUse hook "${pendingBlockRule.name}" (${pendingBlockRule.id})`,
            matchedCount: matchingRules.length,
            results
          };
        }
        break;
      }
      const outcome = await executeSingleHook(rule, event, target, context, { signal: abortSignal });
      results.push(outcome);
      if (event === "PreToolUse" && outcome.blocked) {
        return {
          event,
          blocked: true,
          ...(outcome.aborted ? { aborted: true } : {}),
          reason: outcome.reason ?? `Blocked by PreToolUse hook "${rule.name}" (${rule.id})`,
          matchedCount: matchingRules.length,
          results
        };
      }
    }

    const wasAborted = Boolean(abortSignal?.aborted) || results.some((r) => r.aborted);
    return {
      event,
      blocked: false,
      ...(wasAborted ? { aborted: true } : {}),
      reason: null,
      matchedCount: matchingRules.length,
      results
    };
  }

  function getLogs(filter = {}) {
    let items = ringLogs.slice();
    if (filter.event) {
      items = items.filter((entry) => entry.event === filter.event);
    }
    if (filter.ruleId) {
      items = items.filter((entry) => entry.ruleId === filter.ruleId);
    }
    if (filter.status) {
      items = items.filter((entry) => entry.status === filter.status);
    }
    if (Number.isInteger(filter.limit) && filter.limit > 0) {
      items = items.slice(-filter.limit);
    }
    return items;
  }

  function clearLogs() {
    ringLogs.length = 0;
  }

  function getConfig() {
    return structuredClone(currentConfig);
  }

  function setConfig(nextConfig) {
    const checked = validateHooksConfig(nextConfig, { throwOnError: true });
    currentConfig = checked.config;
    return getConfig();
  }

  function reloadConfig() {
    currentConfig = loadHooksConfig(cwd, {
      homeDir: options.homeDir,
      globalConfigPath: options.globalConfigPath,
      projectConfigPath: options.projectConfigPath
    });
    return getConfig();
  }

  return {
    cwd,
    logFile,
    maxLogEntries,
    maxOutputBytes,
    runEvent,
    getLogs,
    clearLogs,
    getConfig,
    setConfig,
    reloadConfig
  };
}
