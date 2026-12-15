import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSensitiveValue } from "#observability";
import {
  HOOK_LIFECYCLE_EVENTS,
  createHooksEngine,
  defaultHooksLogPath,
  globalHooksConfigPath,
  loadHooksConfig,
  projectHooksConfigPath
} from "../hooks-engine.mjs";
import { isWorkspaceTrusted, normalizeWorkspaceTrustPath, trustWorkspace } from "../workspace-trust.mjs";

const VALID_HOOK_EVENTS = new Set(HOOK_LIFECYCLE_EVENTS);
const DEFAULT_PROMPT_SUMMARY_CHARS = 400;
const DEFAULT_RESULT_SUMMARY_CHARS = 500;
const DEFAULT_INPUT_STRING_CHARS = 400;
const DEFAULT_TRUST_CONFIRM_TIMEOUT_MS = 30_000;

async function confirmUntrustedWorkspaceWithTimeout(ctx, title, message, { signal, timeoutMs } = {}) {
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.floor(Number(timeoutMs))
      : DEFAULT_TRUST_CONFIRM_TIMEOUT_MS;
  if (signal?.aborted) {
    return { approved: false, aborted: true, timedOut: false };
  }
  const dialogController = new AbortController();
  let timer = null;
  let onParentAbort = null;
  let onDialogRace = null;
  let timedOut = false;
  let aborted = false;

  const racePromise = new Promise((resolve) => {
    onDialogRace = () => resolve({ approved: false, aborted, timedOut });
    if (signal) {
      onParentAbort = () => {
        aborted = true;
        dialogController.abort(signal.reason ?? "aborted");
        onDialogRace();
      };
      if (signal.aborted) {
        onParentAbort();
      } else {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      dialogController.abort(`workspace trust confirm timed out after ${effectiveTimeoutMs}ms`);
      onDialogRace();
    }, effectiveTimeoutMs);
    timer.unref?.();
  });

  const confirmPromise = Promise.resolve()
    .then(() => ctx.ui.confirm(title, message, { signal: dialogController.signal, timeout: effectiveTimeoutMs }))
    .then((approved) => ({ approved: Boolean(approved), aborted: false, timedOut: false }))
    .catch((err) => ({
      approved: false,
      aborted: Boolean(signal?.aborted),
      timedOut,
      error: err instanceof Error ? err.message : String(err)
    }));
  confirmPromise.catch(() => {
    // catch-ok: late rejection from timed-out or aborted confirm dialog is ignored
  });

  try {
    return await Promise.race([confirmPromise, racePromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onParentAbort) signal.removeEventListener("abort", onParentAbort);
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncateText(text, maxChars) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_PROMPT_SUMMARY_CHARS;
  return {
    text: raw.length > limit ? raw.slice(0, limit) : raw,
    length: raw.length,
    truncated: raw.length > limit
  };
}

export function boundValueForHook(value, maxStringChars, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > maxStringChars ? `${value.slice(0, maxStringChars)}...[truncated]` : value;
  }
  if (typeof value !== "object") return value;
  if (depth >= 6) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 32).map((item) => boundValueForHook(item, maxStringChars, depth + 1, seen));
    }

    const out = {};
    const entries = Object.entries(value).slice(0, 40);
    for (const [key, item] of entries) {
      out[key] = boundValueForHook(item, maxStringChars, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * @typedef {{
 *   runId: string;
 *   timestamp: string;
 *   event: string;
 *   ruleId: string;
 *   ruleName: string;
 *   matcher: string;
 *   onFailure: string;
 *   target: string;
 *   ok: boolean;
 *   status: string;
 *   exitCode: number | null;
 *   signal: string | null;
 *   timedOut: boolean;
 *   blocked: boolean;
 *   durationMs: number;
 *   stdout: string;
 *   stderr: string;
 *   stdoutTruncated: boolean;
 *   stderrTruncated: boolean;
 *   error: string | null;
 *   reason: string | null;
 * }} HookExecutionEntry
 *
 * @typedef {{
 *   event: string;
 *   executed: number;
 *   matchedCount: number;
 *   blocked: boolean;
 *   reason: string | null;
 *   results: HookExecutionEntry[];
 *   error?: string | null;
 * }} HookBridgeRunOutcome
 */

/**
 * 构建空执行（no-op）返回对象，保证无配置或无启用规则时返回值结构一致。
 *
 * @param {string} event
 * @returns {HookBridgeRunOutcome}
 */
export function createNoopHookResult(event) {
  return {
    event,
    executed: 0,
    matchedCount: 0,
    blocked: false,
    reason: null,
    results: []
  };
}

/**
 * 对用户提示词生成长度受控且经过密钥脱敏的摘要载荷（严禁用于改写 systemPrompt）。
 *
 * @param {unknown} promptText
 * @param {number} [maxChars]
 */
export function summarizePromptText(promptText, maxChars = DEFAULT_PROMPT_SUMMARY_CHARS) {
  const { text, length, truncated } = truncateText(promptText, maxChars);
  return {
    promptSummary: redactSensitiveValue(text),
    promptLength: length,
    promptTruncated: truncated
  };
}

/**
 * 对工具入参做长度裁剪与密钥脱敏，避免明文凭据或超大文本流入 Hook 进程或日志。
 *
 * @param {unknown} toolInput
 * @param {{ maxStringChars?: number }} [options]
 */
export function sanitizeHookToolInput(toolInput, options = {}) {
  const maxStringChars =
    Number.isInteger(options.maxStringChars) && options.maxStringChars > 0
      ? options.maxStringChars
      : DEFAULT_INPUT_STRING_CHARS;
  if (toolInput === undefined) return {};
  const redacted = redactSensitiveValue(toolInput);
  return boundValueForHook(redacted, maxStringChars);
}

/**
 * 抽取并脱敏 ToolResultEvent.content 文本摘要（自动跳过图片二进制数据）。
 *
 * @param {unknown} content
 * @param {number} [maxChars]
 */
export function summarizeToolResultContent(content, maxChars = DEFAULT_RESULT_SUMMARY_CHARS) {
  let rawText = "";
  if (typeof content === "string") {
    rawText = content;
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      } else if (block.type === "image") {
        parts.push("[image]");
      }
    }
    rawText = parts.join("\n");
  } else if (content !== null && content !== undefined) {
    try {
      rawText = JSON.stringify(content);
    } catch {
      rawText = String(content);
    }
  }

  const { text, length, truncated } = truncateText(rawText, maxChars);
  return {
    contentSummary: redactSensitiveValue(text),
    contentLength: length,
    contentTruncated: truncated
  };
}

function resolveEffectiveHomeDir({ homeDir, env }) {
  if (typeof homeDir === "string" && homeDir.trim()) {
    return path.resolve(homeDir.trim());
  }
  const activeEnv = env ?? process.env;
  if (typeof activeEnv?.EQUAXIS_HOME === "string" && activeEnv.EQUAXIS_HOME.trim()) {
    return path.resolve(activeEnv.EQUAXIS_HOME.trim());
  }
  return os.homedir();
}

function statConfigFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return { exists: false, mtimeMs: 0, sig: "missing" };
    }
    return {
      exists: true,
      mtimeMs: st.mtimeMs,
      sig: `${st.mtimeMs}:${st.size}:${st.ctimeMs}`
    };
  } catch {
    return { exists: false, mtimeMs: 0, sig: "missing" };
  }
}

/**
 * 创建面向 Agent 运行时主循环的惰性 Hooks 桥接器。
 *
 * 设计要点：
 * - 构造与空配置场景零重初始化开销：两份配置文件均不存在时仅执行轻量 stat 检查并立即返回 no-op，
 *   绝不提前创建 `.pi/runtime/hooks-log.jsonl` 或实例化子进程执行引擎；
 * - 基于 `<homeDir>/.equaxis/hooks.json` 与 `<cwd>/.pi/hooks.json` 的存在性与 `mtimeMs` 等文件签名
 *   实现轻量缓存与自动热重载；
 * - 全程零 stdout 输出，保障 `--mode rpc` 与 `minimal` 模式协议流零污染。
 *
 * @param {{
 *   cwd?: string;
 *   homeDir?: string;
 *   globalConfigPath?: string;
 *   projectConfigPath?: string;
 *   logFile?: string;
 *   env?: Record<string, string | undefined>;
 *   envAllowlist?: string[];
 *   maxLogEntries?: number;
 *   maxOutputBytes?: number;
 *   spawnImpl?: Function;
 *   killProcessTreeImpl?: Function;
 *   onLog?: (entry: any) => void;
 *   onError?: (error: Error, meta: { phase: string; event?: string; cwd: string }) => void;
 * }} [options]
 */
export function createRuntimeHooksBridge(options = {}) {
  let activeCwd = path.resolve(String(options.cwd ?? process.cwd()));
  let homeDirOverride = options.homeDir;
  let globalConfigOverride = options.globalConfigPath;
  let projectConfigOverride = options.projectConfigPath;
  let logFileOverride = options.logFile;
  let envOverride = options.env;

  let engine = null;
  let cachedSignature = null;
  let cachedFilesSig = null;
  let cachedSkipProject = false;
  let cachedHasEnabled = false;
  let cachedEnabledEvents = new Set();
  let cachedError = null;
  let disposed = false;
  let lastProjectBlockedByTrust = false;
  const requireWorkspaceTrust = options.requireWorkspaceTrust !== false;
  const failClosedOnConfigError = options.failClosedOnConfigError !== false;
  const trustFileOverride = options.trustFile;
  const trustEvaluator = typeof options.trustEvaluator === "function" ? options.trustEvaluator : isWorkspaceTrusted;

  const stats = {
    loads: 0,
    cacheHits: 0,
    runs: 0,
    trustBlockedLoads: 0
  };

  function clearCachedEngine() {
    engine = null;
    cachedSignature = null;
    cachedFilesSig = null;
    cachedSkipProject = false;
    cachedHasEnabled = false;
    cachedEnabledEvents = new Set();
    cachedError = null;
  }

  function resolvePaths(overrideCwd) {
    const cwd = overrideCwd ? path.resolve(String(overrideCwd)) : activeCwd;
    const env = envOverride ?? process.env;
    const homeDir = resolveEffectiveHomeDir({ homeDir: homeDirOverride, env });
    const globalPath = globalConfigOverride
      ? path.resolve(globalConfigOverride)
      : globalHooksConfigPath(homeDir);
    const projectPath = projectConfigOverride
      ? path.resolve(projectConfigOverride)
      : projectHooksConfigPath(cwd);
    const logFile = logFileOverride
      ? path.resolve(cwd, logFileOverride)
      : defaultHooksLogPath(cwd);
    return { cwd, homeDir, env, globalPath, projectPath, logFile };
  }

  function configure(nextOptions = {}) {
    disposed = false;
    let changed = false;
    if (nextOptions.cwd !== undefined) {
      const nextCwd = path.resolve(String(nextOptions.cwd || process.cwd()));
      if (nextCwd !== activeCwd) {
        activeCwd = nextCwd;
        changed = true;
      }
    }
    if (nextOptions.homeDir !== undefined && nextOptions.homeDir !== homeDirOverride) {
      homeDirOverride = nextOptions.homeDir;
      changed = true;
    }
    if (nextOptions.globalConfigPath !== undefined && nextOptions.globalConfigPath !== globalConfigOverride) {
      globalConfigOverride = nextOptions.globalConfigPath;
      changed = true;
    }
    if (nextOptions.projectConfigPath !== undefined && nextOptions.projectConfigPath !== projectConfigOverride) {
      projectConfigOverride = nextOptions.projectConfigPath;
      changed = true;
    }
    if (nextOptions.logFile !== undefined && nextOptions.logFile !== logFileOverride) {
      logFileOverride = nextOptions.logFile;
      changed = true;
    }
    if (nextOptions.env !== undefined && nextOptions.env !== envOverride) {
      envOverride = nextOptions.env;
      changed = true;
    }
    if (changed) {
      clearCachedEngine();
    }
    return resolvePaths();
  }

  function ensureActiveEngine(event, overrideCwd) {
    const paths = resolvePaths(overrideCwd);
    const globalStat = statConfigFile(paths.globalPath);
    const projectStat =
      path.resolve(paths.globalPath) === path.resolve(paths.projectPath)
        ? { exists: false, mtimeMs: 0, sig: "same-as-global" }
        : statConfigFile(paths.projectPath);

    // 两份配置均不存在时零开销直接返回 no-op，不创建任何目录或日志文件
    if (!globalStat.exists && !projectStat.exists) {
      lastProjectBlockedByTrust = false;
      clearCachedEngine();
      return { ready: false, error: null, projectHooksBlockedByTrust: false, paths };
    }

    const filesSig = `${paths.globalPath}=${globalStat.sig}|${paths.projectPath}=${projectStat.sig}|${paths.logFile}`;

    // 配置签名未变、未跳过项目钩子且当前事件无已启用规则时，跳过信任复检与引擎执行
    if (
      filesSig === cachedFilesSig &&
      !cachedError &&
      !cachedSkipProject &&
      (!cachedHasEnabled || !cachedEnabledEvents.has(event))
    ) {
      stats.cacheHits += 1;
      lastProjectBlockedByTrust = false;
      return { ready: false, error: null, projectHooksBlockedByTrust: false, paths };
    }

    let skipProject = false;
    if (projectStat.exists && requireWorkspaceTrust) {
      const trustRes = trustEvaluator(paths.cwd, {
        homeDir: paths.homeDir,
        env: paths.env,
        ...(trustFileOverride ? { trustFile: trustFileOverride } : {})
      });
      if (!trustRes?.trusted) {
        skipProject = true;
      }
    }
    lastProjectBlockedByTrust = skipProject;

    const signature = `${filesSig}|skipProject=${skipProject ? 1 : 0}`;
    if (signature === cachedSignature) {
      stats.cacheHits += 1;
      if (skipProject) stats.trustBlockedLoads += 1;
      if (cachedError) {
        return { ready: false, error: cachedError, projectHooksBlockedByTrust: skipProject, paths };
      }
      if (!cachedHasEnabled || !engine || !cachedEnabledEvents.has(event)) {
        return { ready: false, error: null, projectHooksBlockedByTrust: skipProject, paths };
      }
      return { ready: true, error: null, projectHooksBlockedByTrust: skipProject, paths };
    }

    // 配置文件首次加载或 mtime/尺寸变化时执行轻量热重载
    stats.loads += 1;
    if (skipProject) stats.trustBlockedLoads += 1;
    let loaded;
    try {
      loaded = loadHooksConfig(paths.cwd, {
        homeDir: paths.homeDir,
        globalConfigPath: paths.globalPath,
        projectConfigPath: paths.projectPath,
        skipProject
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      engine = null;
      cachedSignature = signature;
      cachedFilesSig = filesSig;
      cachedSkipProject = skipProject;
      cachedHasEnabled = false;
      cachedEnabledEvents = new Set();
      cachedError = message;
      if (typeof options.onError === "function") {
        try {
          options.onError(error instanceof Error ? error : new Error(message), {
            phase: "load_config",
            event,
            cwd: paths.cwd
          });
        } catch (callbackError) {
          console.warn(
            `[hooks-bridge] onError callback failed: ${callbackError instanceof Error ? callbackError.message : String(callbackError)}`
          );
        }
      }
      return { ready: false, error: message, projectHooksBlockedByTrust: skipProject, paths };
    }

    const enabledRules = Array.isArray(loaded.hooks) ? loaded.hooks.filter((rule) => rule.enabled) : [];
    const enabledEvents = new Set(enabledRules.map((rule) => rule.event));
    const hasEnabled = enabledRules.length > 0;
    if (!hasEnabled) {
      engine = null;
      cachedSignature = signature;
      cachedFilesSig = filesSig;
      cachedSkipProject = skipProject;
      cachedHasEnabled = false;
      cachedEnabledEvents = enabledEvents;
      cachedError = null;
      return { ready: false, error: null, projectHooksBlockedByTrust: skipProject, paths };
    }

    const nextConfigDoc = { version: loaded.version, hooks: loaded.hooks };
    if (engine && engine.cwd === paths.cwd && engine.logFile === paths.logFile) {
      engine.setConfig(nextConfigDoc);
    } else {
      engine = createHooksEngine({
        cwd: paths.cwd,
        homeDir: paths.homeDir,
        globalConfigPath: paths.globalPath,
        projectConfigPath: paths.projectPath,
        config: nextConfigDoc,
        logFile: paths.logFile,
        maxLogEntries: options.maxLogEntries,
        maxOutputBytes: options.maxOutputBytes,
        env: paths.env,
        envAllowlist: options.envAllowlist,
        spawnImpl: options.spawnImpl,
        killProcessTreeImpl: options.killProcessTreeImpl,
        onLog: options.onLog
      });
    }

    cachedSignature = signature;
    cachedFilesSig = filesSig;
    cachedSkipProject = skipProject;
    cachedHasEnabled = true;
    cachedEnabledEvents = enabledEvents;
    cachedError = null;
    return { ready: enabledEvents.has(event), error: null, projectHooksBlockedByTrust: skipProject, paths };
  }

  /**
   * 惰性执行指定生命周期事件的 Hooks 规则。
   *
   * @param {"SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "SessionShutdown"} event
   * @param {Record<string, any>} [context]
   * @param {{ cwd?: string; signal?: AbortSignal; failClosedOnConfigError?: boolean }} [callOptions]
   * @returns {Promise<HookBridgeRunOutcome>}
   */
  async function runEvent(event, context = {}, callOptions = {}) {
    if (!VALID_HOOK_EVENTS.has(event)) {
      throw new Error(`Invalid hook lifecycle event "${String(event)}" (expected: ${HOOK_LIFECYCLE_EVENTS.join(", ")})`);
    }
    if (disposed) {
      return createNoopHookResult(event);
    }

    if (callOptions?.cwd) {
      const nextCwd = path.resolve(String(callOptions.cwd));
      if (nextCwd !== activeCwd) {
        activeCwd = nextCwd;
        clearCachedEngine();
      }
    }

    const signal = callOptions?.signal ?? context?.signal;
    const state = ensureActiveEngine(event, callOptions?.cwd);
    if (!state.ready || !engine) {
      const base = createNoopHookResult(event);
      if (state.projectHooksBlockedByTrust) {
        base.projectHooksBlockedByTrust = true;
      }
      if (state.error) {
        const shouldFailClosed =
          event === "PreToolUse" &&
          (callOptions?.failClosedOnConfigError ?? failClosedOnConfigError);
        if (shouldFailClosed) {
          return {
            ...base,
            blocked: true,
            reason: `Hooks configuration is invalid (PreToolUse fail-closed): ${state.error}`,
            error: state.error,
            configError: true
          };
        }
        return { ...base, error: state.error, configError: true };
      }
      return base;
    }

    stats.runs += 1;
    const rawContext = isPlainObject(context) ? context : {};
    const { signal: _ignoredSignal, ...contextWithoutSignal } = rawContext;
    const sanitizedContext = redactSensitiveValue({
      ...contextWithoutSignal,
      cwd: rawContext.cwd ?? state.paths.cwd
    });

    const outcome = await engine.runEvent(event, sanitizedContext, signal ? { signal } : undefined);
    return {
      event: outcome.event,
      executed: outcome.results.length,
      matchedCount: outcome.matchedCount,
      blocked: Boolean(outcome.blocked),
      ...(outcome.aborted ? { aborted: true } : {}),
      reason: outcome.reason ?? null,
      ...(state.projectHooksBlockedByTrust ? { projectHooksBlockedByTrust: true } : {}),
      results: outcome.results
    };
  }

  function hasConfig(overrideCwd) {
    const paths = resolvePaths(overrideCwd);
    const globalStat = statConfigFile(paths.globalPath);
    const projectStat =
      path.resolve(paths.globalPath) === path.resolve(paths.projectPath)
        ? { exists: false }
        : statConfigFile(paths.projectPath);
    return {
      anyExists: globalStat.exists || projectStat.exists,
      globalExists: globalStat.exists,
      projectExists: projectStat.exists,
      globalPath: paths.globalPath,
      projectPath: paths.projectPath,
      logFile: paths.logFile
    };
  }

  function getLogs(filter = {}) {
    return engine ? engine.getLogs(filter) : [];
  }

  function getStats() {
    const paths = resolvePaths();
    return {
      loads: stats.loads,
      cacheHits: stats.cacheHits,
      runs: stats.runs,
      active: Boolean(engine),
      disposed,
      lastProjectBlockedByTrust,
      trustBlockedLoads: stats.trustBlockedLoads,
      cwd: paths.cwd,
      globalConfigPath: paths.globalPath,
      projectConfigPath: paths.projectPath,
      logFile: paths.logFile
    };
  }

  function dispose() {
    disposed = true;
    clearCachedEngine();
  }

  return {
    runEvent,
    configure,
    hasConfig,
    getLogs,
    getStats,
    dispose
  };
}

/**
 * 压缩 Hooks 执行条目数组，供遥测 trace 与阻断审计载荷复用。
 *
 * @param {HookExecutionEntry[]} results
 */
export function summarizeHookResults(results) {
  if (!Array.isArray(results)) return [];
  return results.map((item) => ({
    runId: item.runId,
    ruleId: item.ruleId,
    ruleName: item.ruleName,
    status: item.status,
    ok: item.ok,
    blocked: item.blocked,
    timedOut: item.timedOut,
    exitCode: item.exitCode,
    durationMs: item.durationMs,
    ...(item.reason ? { reason: String(item.reason).slice(0, 240) } : {})
  }));
}

/**
 * 创建面向 `reliability-harness` 扩展主循环的生命周期 Hooks 适配器，
 * 统一封装懒加载桥接、上下文脱敏摘要、审计 trace、UI warn 提示与 `PreToolUse` 阻断响应，
 * 同时保持零 stdout 输出及扩展主入口文件精简。
 *
 * @param {{
 *   getDefaultCwd: () => string;
 *   trace: (ctx: any, event: string, data?: Record<string, any>) => void;
 *   blockToolCall: (ctx: any, event: any, classification: any, risk: string, reason: string, extra?: Record<string, any>) => { block: true; reason: string };
 *   blockedRisk?: string;
 * }} options
 */
export function createHarnessHooksRunner(options) {
  const { getDefaultCwd, trace, blockToolCall, blockedRisk = "blocked" } = options;
  /** @type {ReturnType<typeof createRuntimeHooksBridge> | null} */
  let bridge = null;
  const promptedUntrustedCwds = new Set();
  let lastNotifiedConfigError = null;
  const trustConfirmTimeoutMs =
    Number.isFinite(Number(options.trustConfirmTimeoutMs)) && Number(options.trustConfirmTimeoutMs) > 0
      ? Math.floor(Number(options.trustConfirmTimeoutMs))
      : DEFAULT_TRUST_CONFIRM_TIMEOUT_MS;

  const resolveCwd = (ctx) => ctx?.cwd || getDefaultCwd();
  const ensureBridge = (targetCwd) => {
    if (!bridge) {
      bridge = createRuntimeHooksBridge({
        cwd: targetCwd,
        requireWorkspaceTrust: options.requireWorkspaceTrust,
        failClosedOnConfigError: options.failClosedOnConfigError,
        trustFile: options.trustFile
      });
    } else if (targetCwd) {
      bridge.configure({ cwd: targetCwd });
    }
    return bridge;
  };

  /**
   * @param {any} ctx
   * @param {"SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "SessionShutdown"} hookEvent
   * @param {Record<string, any>} context
   * @param {string} hookCwd
   * @param {Record<string, any>} [extraTrace]
   * @param {{ signal?: AbortSignal }} [runOptions]
   * @returns {Promise<HookBridgeRunOutcome>}
   */
  async function run(ctx, hookEvent, context, hookCwd, extraTrace = {}, runOptions = {}) {
    const signal = runOptions?.signal ?? ctx?.signal;
    const callOpts = { cwd: hookCwd, ...(signal ? { signal } : {}) };
    try {
      let outcome = await ensureBridge(hookCwd).runEvent(hookEvent, context, callOpts);
      if (outcome.projectHooksBlockedByTrust) {
        const trustKey = normalizeWorkspaceTrustPath(hookCwd).storageKey;
        if (!promptedUntrustedCwds.has(trustKey)) {
          promptedUntrustedCwds.add(trustKey);
          const argv = process.argv.slice(2);
          const isRpcMode = options.isRpcMode ?? argv.some((a, i) => a === "--mode=rpc" || (a === "--mode" && argv[i + 1] === "rpc"));
          if (!isRpcMode && ctx?.hasUI && typeof ctx?.ui?.confirm === "function") {
            const hookConfigHint = fs.existsSync(path.join(hookCwd, ".equaxis", "hooks.json"))
              ? ".equaxis/hooks.json"
              : ".pi/hooks.json";
            const confirmOutcome = await confirmUntrustedWorkspaceWithTimeout(
              ctx,
              "Equaxis 工作区信任确认",
              `工作区 ${hookCwd} 包含项目级 ${hookConfigHint}，首次启用前需确认信任；拒绝将继续跳过项目钩子。是否信任此工作区？`,
              { signal, timeoutMs: trustConfirmTimeoutMs }
            );
            if (confirmOutcome.approved) {
              trustWorkspace(hookCwd, {
                source: "cli-ui-confirm",
                ...(options.trustFile ? { trustFile: options.trustFile } : {})
              });
              trace(ctx, "workspace_trusted", { kind: "trust", cwd: hookCwd, hookEvent });
              outcome = await ensureBridge(hookCwd).runEvent(hookEvent, context, callOpts);
            } else {
              trace(ctx, "hooks_untrusted_workspace_denied", {
                kind: "hooks",
                hookEvent,
                cwd: hookCwd,
                ...(confirmOutcome.timedOut ? { timedOut: true } : {}),
                ...(confirmOutcome.aborted ? { aborted: true } : {}),
                ...(confirmOutcome.error ? { error: confirmOutcome.error } : {}),
                ...extraTrace
              });
              ctx.ui.notify?.(`已按安全策略跳过未受信工作区 ${hookCwd} 的项目级 Hooks。`, "warning");
            }
          } else {
            trace(ctx, "hooks_blocked_untrusted_workspace", { kind: "hooks", hookEvent, cwd: hookCwd, ...(isRpcMode ? { rpcMode: true } : {}), ...extraTrace });
            if (isRpcMode && ctx?.hasUI) ctx.ui.notify?.(`已按安全策略跳过未受信工作区 ${hookCwd} 的项目级 Hooks。`, "warning");
          }
        }
      }
      if (outcome.error) {
        if (ctx) {
          trace(ctx, "hooks_config_error", {
            kind: "hooks",
            hookEvent,
            blocked: Boolean(outcome.blocked),
            error: outcome.error,
            ...extraTrace
          });
          if (ctx.hasUI && lastNotifiedConfigError !== outcome.error) {
            lastNotifiedConfigError = outcome.error;
            ctx.ui.notify?.(`Hooks config error (${hookEvent}): ${outcome.error}`, "error");
          }
        }
      } else {
        lastNotifiedConfigError = null;
      }
      if (outcome.executed > 0) {
        if (ctx) {
          trace(ctx, "hooks_executed", {
            kind: "hooks",
            hookEvent,
            executed: outcome.executed,
            blocked: outcome.blocked,
            results: summarizeHookResults(outcome.results),
            ...extraTrace
          });
        }
        if (!outcome.blocked && ctx?.hasUI) {
          const warnEntry = outcome.results.find((item) => !item.ok && item.onFailure === "warn");
          if (warnEntry?.reason) {
            ctx.ui.notify(`Hook warning (${hookEvent}): ${warnEntry.reason}`, "warning");
          }
        }
      }
      return outcome;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (ctx) {
        trace(ctx, "hooks_runtime_error", { kind: "hooks", hookEvent, error: msg, ...extraTrace });
      }
      return createNoopHookResult(hookEvent);
    }
  }

  return {
    /**
     * @param {any} event
     * @param {any} ctx
     * @param {{ harnessMode?: string; profile?: string; permissionMode?: string | null; signal?: AbortSignal }} [meta]
     */
    async onSessionStart(event, ctx, meta = {}) {
      const hookCwd = resolveCwd(ctx);
      await run(ctx, "SessionStart", {
        cwd: hookCwd,
        sessionId: ctx?.sessionManager?.getSessionId?.() ?? undefined,
        reason: event?.reason,
        ...(meta.harnessMode ? { harnessMode: meta.harnessMode } : {}),
        ...(meta.profile ? { profile: meta.profile } : {}),
        ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {}),
        ...(event?.previousSessionFile ? { previousSessionFile: event.previousSessionFile } : {})
      }, hookCwd, {}, { signal: meta.signal ?? event?.signal ?? ctx?.signal });
    },

    /**
     * @param {any} event
     * @param {any} ctx
     * @param {{ promptText?: string; permissionMode?: string | null; signal?: AbortSignal }} [meta]
     */
    async onBeforeAgentStart(event, ctx, meta = {}) {
      const hookCwd = resolveCwd(ctx);
      await run(ctx, "UserPromptSubmit", {
        cwd: hookCwd,
        sessionId: ctx?.sessionManager?.getSessionId?.() ?? undefined,
        messageType: event?.messageType,
        ...summarizePromptText(meta.promptText ?? ""),
        ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {})
      }, hookCwd, {}, { signal: meta.signal ?? event?.signal ?? ctx?.signal });
    },

    /**
     * @param {any} ctx
     * @param {any} event
     * @param {unknown} rawInput
     * @param {{ risk: string; reason: string } | null} [classification]
     */
    async onPreToolUse(ctx, event, rawInput, classification = null) {
      const hookCwd = resolveCwd(ctx);
      const outcome = await run(ctx, "PreToolUse", {
        cwd: hookCwd,
        sessionId: ctx?.sessionManager?.getSessionId?.() ?? undefined,
        toolCallId: event?.toolCallId,
        toolName: event?.toolName,
        target: event?.toolName,
        toolInput: sanitizeHookToolInput(rawInput),
        risk: classification?.risk ?? "low"
      }, hookCwd, { toolCallId: event?.toolCallId, toolName: event?.toolName }, { signal: event?.signal ?? ctx?.signal });
      if (!outcome.blocked) return undefined;
      const reason = outcome.reason ?? "blocked by PreToolUse hook";
      return blockToolCall(
        ctx,
        event,
        classification ?? { risk: blockedRisk, reason },
        blockedRisk,
        reason,
        {
          source: "hooks",
          hookEvent: "PreToolUse",
          ...(outcome.configError ? { configError: outcome.error } : {}),
          hooks: summarizeHookResults(outcome.results)
        }
      );
    },

    /**
     * @param {any} ctx
     * @param {any} event
     * @param {unknown} content
     * @param {boolean} isError
     * @param {number | null} [durationMs]
     */
    async onPostToolUse(ctx, event, content, isError, durationMs = null) {
      const hookCwd = resolveCwd(ctx);
      await run(ctx, "PostToolUse", {
        cwd: hookCwd,
        sessionId: ctx?.sessionManager?.getSessionId?.() ?? undefined,
        toolCallId: event?.toolCallId,
        toolName: event?.toolName,
        target: event?.toolName,
        isError: Boolean(isError),
        durationMs,
        ...summarizeToolResultContent(content)
      }, hookCwd, { toolCallId: event?.toolCallId, toolName: event?.toolName }, { signal: event?.signal ?? ctx?.signal });
    },

    /**
     * @param {any} event
     * @param {any} ctx
     */
    async onSessionShutdown(event, ctx) {
      const hookCwd = resolveCwd(ctx);
      try {
        await run(ctx, "SessionShutdown", {
          cwd: hookCwd,
          sessionId: ctx?.sessionManager?.getSessionId?.() ?? undefined,
          reason: event?.reason ?? "quit",
          ...(event?.targetSessionFile ? { targetSessionFile: event.targetSessionFile } : {})
        }, hookCwd, {}, { signal: event?.signal ?? ctx?.signal });
      } finally {
        bridge?.dispose();
        bridge = null;
      }
    }
  };
}
