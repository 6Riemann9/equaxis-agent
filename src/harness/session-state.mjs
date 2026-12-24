import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidSpanId, isValidTraceId, redactSensitiveValue } from "#observability";
import { withFileLeaseSync } from "#protocol/file-lease";
import { TRACE_ENV_KEYS } from "#protocol/telemetry";
import {
  checkpointIdFor,
  confirmCheckpointMutation,
  createCheckpoint as persistCheckpoint,
  hashText,
  listCheckpoints,
  pruneCheckpoints,
  restoreCheckpoint
} from "#sandbox/workspace-guard";
import { RISK, containsSecretLikeInput } from "../policy.mjs";
import { loadEquaxisConfig } from "../equaxis-config.mjs";
import {
  GOAL_STATE_SCHEMA_VERSION,
  createGoal,
  goalStatePath,
  loadGoalState,
  openGates,
  saveGoalState,
  shouldRunGoal
} from "../goal-state.mjs";
import { handleBudgetCommand } from "./budget-guard.mjs";

const COMPACT_BODY_KEYS = new Set([
  "content",
  "text",
  "body",
  "oldText",
  "newText",
  "old_text",
  "new_text",
  "old_str",
  "new_str",
  "file_text",
  "insert_text",
  "patch",
  "diff"
]);

/**
 * 按工具白名单抽取轻量元数据摘要（剥离 write/edit/memory 大段正文），
 * 且不在入队前提前脱敏，留待 TelemetryHub 按 redactionMode 单次执行脱敏与命中统计。
 */
function compactToolInput(event, redact = false) {
  if (redact) return "[REDACTED]";
  const toolName = String(event?.toolName ?? "").toLowerCase();
  const input = event?.input && typeof event.input === "object" && !Array.isArray(event.input) ? event.input : {};

  if (toolName === "write" || toolName === "edit") {
    const out = {};
    if (typeof input.path === "string") out.path = input.path;
    if (typeof input.content === "string") out.contentBytes = Buffer.byteLength(input.content, "utf8");
    if (typeof input.oldText === "string") out.oldTextBytes = Buffer.byteLength(input.oldText, "utf8");
    if (typeof input.newText === "string") out.newTextBytes = Buffer.byteLength(input.newText, "utf8");
    return out;
  }

  if (toolName === "read") {
    const out = {};
    if (typeof input.path === "string") out.path = input.path;
    if (input.offset !== undefined) out.offset = input.offset;
    if (input.limit !== undefined) out.limit = input.limit;
    return out;
  }

  if (toolName === "bash" || toolName === "powershell") {
    const out = {};
    if (typeof input.command === "string") out.command = input.command.slice(0, 240);
    if (input.timeout !== undefined) out.timeout = input.timeout;
    return out;
  }

  if (toolName === "memory") {
    const out = {};
    if (typeof input.command === "string") out.command = input.command;
    if (typeof input.path === "string") out.path = input.path;
    if (typeof input.file_text === "string") out.fileBytes = Buffer.byteLength(input.file_text, "utf8");
    if (typeof input.insert_line === "number") out.insert_line = input.insert_line;
    return out;
  }

  if (toolName === "web_search") {
    const out = {};
    if (typeof input.query === "string") out.query = input.query.slice(0, 200);
    if (input.maxResults !== undefined) out.maxResults = input.maxResults;
    if (input.fetchTop !== undefined) out.fetchTop = input.fetchTop;
    return out;
  }

  if (toolName === "web_crawl") {
    const out = {};
    if (typeof input.url === "string") out.url = input.url.slice(0, 240);
    if (Array.isArray(input.urls)) out.urlsCount = input.urls.length;
    if (input.maxPages !== undefined) out.maxPages = input.maxPages;
    if (input.depth !== undefined) out.depth = input.depth;
    return out;
  }

  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (COMPACT_BODY_KEYS.has(k)) {
      if (typeof v === "string") out[`${k}Bytes`] = Buffer.byteLength(v, "utf8");
      continue;
    }
    if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v)) out[`${k}Count`] = v.length;
  }
  return out;
}

function capabilityForTool(toolName) {
  const name = String(toolName ?? "").toLowerCase();
  if (["read", "grep", "grep_batch", "find", "ls"].includes(name)) return "workspace-read";
  if (["write", "edit"].includes(name)) return "workspace-write";
  if (name === "bash") return "shell-exec";
  if (name.startsWith("web_") || ["search", "crawl", "scrape"].includes(name)) return "web";
  if (name === "memory" || name.startsWith("memory_")) return "memory";
  return name || "tool";
}

function buildEvalSnapshot(state) {
  const toolCalls = Number(state?.toolCalls ?? 0);
  const failedCalls = Number(state?.failedCalls ?? 0);
  const blockedCalls = Number(state?.blockedCalls ?? 0);
  const turns = Number(state?.turnCount ?? 0);
  const successRate = toolCalls > 0 ? Number(((toolCalls - failedCalls) / toolCalls).toFixed(4)) : 1;
  return {
    mode: state?.mode ?? "enforce",
    turns,
    toolCalls,
    failedCalls,
    blockedCalls,
    successRate
  };
}

export { buildEvalSnapshot, capabilityForTool, compactToolInput };

export const STATE_ENTRY = "equaxis-reliability-state";

export function isHarnessMode(value) {
  return value === "enforce" || value === "audit" || value === "off";
}

export function initialHarnessState(mode) {
  return {
    mode,
    phase: "idle",
    turnCount: 0,
    toolCalls: 0,
    blockedCalls: 0,
    approvedCalls: 0,
    failedCalls: 0,
    toolCallsThisTurn: 0,
    highRiskCallsThisTurn: 0,
    lastRisk: /** @type {string} */ (RISK.LOW),
    mission: { objective: "", startedAt: "", turns: 0, lastOutcome: "none", status: "idle" },
    failedCallsAtTurnStart: 0,
    batchApprovedTurn: false,
    costBrakeTriggered: false,
    costBrakeEventEmitted: false,
    costBaselineUsd: 0,
    costLimitOverrideUsd: null,
    costWarnedThresholds: [], costBrakeNoticeSent: false,
    costWarned: false
  };
}

export function persistedHarnessState(state) {
  return {
    mode: state.mode,
    phase: state.phase,
    turnCount: state.turnCount,
    toolCalls: state.toolCalls,
    blockedCalls: state.blockedCalls,
    approvedCalls: state.approvedCalls,
    failedCalls: state.failedCalls,
    lastRisk: state.lastRisk,
    mission: state.mission ? { ...state.mission } : { objective: "", startedAt: "", turns: 0, lastOutcome: "none", status: "idle" },
    costBrakeTriggered: state.costBrakeTriggered,
    costBrakeEventEmitted: Boolean(state.costBrakeEventEmitted),
    costBaselineUsd: Number(state.costBaselineUsd ?? 0) || 0,
    ...(typeof state.costLimitOverrideUsd === "number" && state.costLimitOverrideUsd > 0
      ? { costLimitOverrideUsd: state.costLimitOverrideUsd }
      : {}),
    costWarnedThresholds: Array.isArray(state.costWarnedThresholds) ? [...state.costWarnedThresholds] : [],
    costBrakeNoticeSent: state.costBrakeNoticeSent,
    costWarned: state.costWarned
  };
}

export function restoreHarnessState(ctx, configuredMode) {
  const latest = ctx.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === STATE_ENTRY)
    .pop();

  const fallbackMode = isHarnessMode(configuredMode) ? configuredMode : "enforce";
  const base = initialHarnessState(fallbackMode);
  if (!latest?.data) return base;

  const restoredMode = isHarnessMode(latest.data.mode) ? latest.data.mode : fallbackMode;
  return {
    ...base,
    ...latest.data,
    mode: restoredMode,
    phase: "idle",
    toolCallsThisTurn: 0,
    highRiskCallsThisTurn: 0,
    failedCallsAtTurnStart: 0,
    batchApprovedTurn: false,
    costBrakeTriggered: latest.data.costBrakeTriggered ?? false,
    costBrakeEventEmitted: latest.data.costBrakeEventEmitted ?? latest.data.costBrakeTriggered ?? false,
    costBaselineUsd: Number(latest.data.costBaselineUsd ?? 0) || 0,
    costLimitOverrideUsd:
      typeof latest.data.costLimitOverrideUsd === "number" && latest.data.costLimitOverrideUsd > 0
        ? latest.data.costLimitOverrideUsd
        : null,
    costWarnedThresholds: latest.data.costWarnedThresholds ?? (latest.data.costWarned ? [0.8] : []),
    costBrakeNoticeSent: latest.data.costBrakeNoticeSent ?? false,
    costWarned: latest.data.costWarned ?? false,
    mission: latest.data.mission ?? { objective: "", startedAt: "", turns: 0, lastOutcome: "none", status: "idle" }
  };
}

export function currentModelFromContext(ctx) {
  const model = ctx?.model;
  return {
    provider: model?.provider ?? "unknown",
    id: model?.id ?? "unknown"
  };
}

const EQUAXIS_CONTROL_BLOCK_RE = /<(equaxis_[a-z0-9_]+)\b[^>]*>[\s\S]*?<\/\1>/gi;
const EQUAXIS_UNCLOSED_CONTROL_TAIL_RE = /<equaxis_[a-z0-9_]+\b[^>]*>[\s\S]*$/gi;

/**
 * 剥离 `<equaxis_*>` 内部控制注入块及随之附带的 `User request:` 包装前缀，还原干净的用户任务文本。
 *
 * @param {string} promptText
 * @returns {string}
 */
export function stripEquaxisControlTags(promptText) {
  const raw = String(promptText ?? "");
  let cleaned = raw
    .replace(EQUAXIS_CONTROL_BLOCK_RE, "\n")
    .replace(EQUAXIS_UNCLOSED_CONTROL_TAIL_RE, "");
  if (cleaned !== raw) {
    cleaned = cleaned.replace(/^\s*User request:\s*/i, "");
  }
  return cleaned.trim();
}

const TRIVIAL_CONTINUATION_PROMPT_RE =
  /^(?:retry|continue|go\s+on|proceed|resume|ok|okay|yes|yep|sure|done|next|继续|重试|再试(?:一下|一次)?|好的|好|可以|嗯|行|开始(?:吧)?|继续吧|没问题|是的|对)[!！。.~～?？]*$/i;

export function updateMissionFromPrompt(state, promptText) {
  const stripped = stripEquaxisControlTags(promptText);
  if (!stripped) return;
  let objective = stripped;
  if (containsSecretLikeInput({ content: promptText }) || containsSecretLikeInput({ content: stripped })) {
    const redacted = redactSensitiveValue(stripped);
    const safeStr = typeof redacted === "string" ? redacted.trim() : "";
    objective = !safeStr || containsSecretLikeInput({ content: safeStr }) ? "[redacted task]" : safeStr;
  }
  objective = objective.slice(0, 160);
  if (!objective) return;
  if (state.mission?.objective && TRIVIAL_CONTINUATION_PROMPT_RE.test(objective)) {
    state.mission.status = "active";
    return;
  }
  if (objective !== state.mission.objective) {
    state.mission.objective = objective;
    state.mission.startedAt = new Date().toISOString();
    state.mission.status = "active";
  }
}

/**
 * 再次进入执行轮（自动重试 agent.continue、Compaction 续跑或 settle 前续跑均绕过 before_agent_start）时恢复任务为活跃态。
 * @param {Record<string, any>} state
 */
export function reactivateMissionForRun(state) {
  if (state?.mission?.objective && state.mission.status !== "active") {
    state.mission.status = "active";
  }
}

/**
 * 检查当前会话分支中是否包含针对指定失败助手消息的 `context_edit(replacement: null)` 抹除记录（Pi `abortRetry()` 真实标记）。
 * @param {unknown} branch
 * @param {unknown} targetEntryId
 * @returns {boolean}
 */
export function isAssistantEntryOmittedInBranch(branch, targetEntryId) {
  if (!Array.isArray(branch) || typeof targetEntryId !== "string" || !targetEntryId.trim()) {
    return false;
  }
  const target = targetEntryId.trim();
  return branch.some(
    (entry) => entry && entry.type === "context_edit" && entry.targetId === target && entry.replacement === null
  );
}

/**
 * 综合 `agent_settled.aborted`、Compaction 失败标记与 `abortRetry()` 分支抹除记录判定最终是否中止。
 * @param {{ eventAborted?: boolean, compactionFailed?: boolean, lastFailedTurnEntryId?: string, branch?: unknown }} opts
 * @returns {boolean}
 */
export function resolveEffectiveSettledAborted({
  eventAborted = false,
  compactionFailed = false,
  lastFailedTurnEntryId,
  branch
} = {}) {
  if (Boolean(eventAborted)) return true;
  if (Boolean(compactionFailed)) return false;
  if (lastFailedTurnEntryId && isAssistantEntryOmittedInBranch(branch, lastFailedTurnEntryId)) {
    return true;
  }
  return false;
}

/**
 * 整轮交互最终结算时收口 aborted 状态（覆盖退避重试或拦截期间收到用户中止的场景）。
 * @param {Record<string, any>} state
 * @param {boolean} aborted
 */
export function settleMissionOnAgentSettled(state, aborted) {
  if (!aborted || !state?.mission?.objective) return;
  if (
    state.mission.status === "active" ||
    state.mission.status === "completed" ||
    state.mission.status === "failed" ||
    state.mission.status === "blocked"
  ) {
    state.mission.status = "aborted";
  }
}

const DEFAULT_SNAPSHOT_CHECKPOINT_KEEP = 100;

export function sanitizeDiagnosticPath(filePath, projectRoot) {
  const raw = String(filePath ?? "").trim();
  if (!raw) return "";
  const root = projectRoot ? path.resolve(String(projectRoot)) : "";
  if (root) {
    const rel = path.relative(root, path.resolve(root, raw)).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return redactSensitiveValue(path.basename(raw) || raw);
}

/**
 * 根据本轮失败/中止信息归纳标准化错误类别。
 * @param {{ errorMessage?: string, stopReason?: string, outcome?: string, deltaFailed?: number }} [opts]
 */
export function classifyTurnErrorClass(opts = {}) {
  const { errorMessage, stopReason, outcome, deltaFailed = 0 } = opts;
  const cleanStop = String(stopReason ?? "").trim().toLowerCase();
  const cleanOutcome = String(outcome ?? "").trim().toLowerCase();
  const msg = typeof errorMessage === "string" ? errorMessage.trim() : "";
  if (cleanStop === "aborted" || cleanOutcome === "aborted") return "aborted";
  if (cleanOutcome === "blocked") return "policy_blocked";
  if (msg) {
    if (/timeout|timed?\s*out|etimedout|abort_err/i.test(msg)) return "timeout";
    if (/econnrefused|enotfound|enetunreach|econnreset|fetch failed|socket|network/i.test(msg)) {
      return "network_error";
    }
    if (/rate\s*limit|429|quota|overloaded|503|502|500|provider|api\s*error/i.test(msg)) {
      return "provider_error";
    }
    if (/eacces|eperm|permission|forbidden|unauthorized|401|403/i.test(msg)) {
      return "permission_error";
    }
    if (cleanOutcome === "failed" || cleanStop === "error") return "runtime_error";
  }
  if (cleanStop === "error") return "provider_error";
  if (cleanOutcome === "failed" || deltaFailed > 0) return "tool_error";
  return undefined;
}

function keyStateFingerprint(snapshot) {
  return JSON.stringify({
    mode: snapshot.mode,
    blockedCalls: snapshot.blockedCalls,
    approvedCalls: snapshot.approvedCalls,
    failedCalls: snapshot.failedCalls,
    lastRisk: snapshot.lastRisk,
    costBrakeTriggered: snapshot.costBrakeTriggered,
    costBrakeEventEmitted: Boolean(snapshot.costBrakeEventEmitted),
    costBaselineUsd: snapshot.costBaselineUsd,
    costLimitOverrideUsd: snapshot.costLimitOverrideUsd ?? null,
    costWarnedThresholds: snapshot.costWarnedThresholds,
    costBrakeNoticeSent: snapshot.costBrakeNoticeSent,
    costWarned: snapshot.costWarned,
    missionObjective: snapshot.mission?.objective ?? "",
    missionStatus: snapshot.mission?.status ?? "idle",
    missionLastOutcome: snapshot.mission?.lastOutcome ?? "none"
  });
}

const PI_RUNTIME_NOT_INITIALIZED_MSG =
  "Extension runtime not initialized. Action methods cannot be called during extension loading.";

/**
 * 节流 + 关键字段脏值比对控制器：减少逐轮无实质变化的 `equaxis-reliability-state` 冗余落盘。
 * @param {{ append?: (snapshot: Record<string, any>) => void, throttleTurns?: number }} [opts]
 */
export function createStatePersistController(opts = {}) {
  const { append, throttleTurns = 5 } = opts;
  const interval = Number.isInteger(throttleTurns) && throttleTurns >= 1 ? throttleTurns : 5;
  let lastFullJson = "";
  let lastKeyJson = "";
  let lastSavedTurn = 0;
  let dirty = false;

  const maybeSave = (state, { force = false } = {}) => {
    const snap = persistedHarnessState(state);
    const fullJson = JSON.stringify(snap);
    if (fullJson === lastFullJson) {
      dirty = false;
      return false;
    }
    const keyJson = keyStateFingerprint(snap);
    const currentTurn = Number(snap.turnCount ?? 0) || 0;
    const shouldWrite =
      force ||
      keyJson !== lastKeyJson ||
      currentTurn - lastSavedTurn >= interval;
    if (!shouldWrite) {
      dirty = true;
      return false;
    }
    try {
      append?.(snap);
    } catch (err) {
      // 无 session 的离机加载/测试未绑定 ExtensionRunner 时，仅放行 Pi 官方未初始化异常精确签名
      if (err instanceof Error && err.message === PI_RUNTIME_NOT_INITIALIZED_MSG) {
        return false;
      }
      throw err;
    }
    lastFullJson = fullJson;
    lastKeyJson = keyJson;
    lastSavedTurn = currentTurn;
    dirty = false;
    return true;
  };

  return {
    maybeSave,
    flushIfDirty: (state) => {
      if (dirty) return maybeSave(state, { force: true });
      if (!lastFullJson) return false;
      return JSON.stringify(persistedHarnessState(state)) !== lastFullJson
        ? maybeSave(state, { force: true })
        : false;
    },
    reset: (restoredState) => {
      dirty = false;
      if (restoredState) {
        const snap = persistedHarnessState(restoredState);
        lastFullJson = JSON.stringify(snap);
        lastKeyJson = keyStateFingerprint(snap);
        lastSavedTurn = Number(snap.turnCount ?? 0) || 0;
      } else {
        lastFullJson = "";
        lastKeyJson = "";
        lastSavedTurn = 0;
      }
    }
  };
}

export function snapshotToolCheckpoint({ event, ctx, state, config, projectRoot, trace }) {
  let firstTargetPath = "";
  try {
    const { toolName, input = {}, toolCallId } = event;
    if (config.checkpoints?.enabled === false || !(["write","edit","multi_edit"].includes(toolName) ||
      (toolName === "ast_rename" && input.apply === true))) return;
    const targets = [input.path];
    if (toolName === "multi_edit" && Array.isArray(input.files)) targets.push(...input.files.map(f => f.path));
    if (toolName === "ast_rename" && input.scope === "workspace") targets.push(...Object.keys(input.expectedHashes ?? {}));
    const seenFiles = new Set();
    const files = [];
    for (const rawTarget of targets) {
      if (typeof rawTarget !== "string" || !rawTarget.trim()) continue;
      const abs = path.resolve(ctx.cwd, rawTarget);
      const dedupKey = process.platform === "win32" ? abs.toLowerCase() : abs;
      if (seenFiles.has(dedupKey)) continue;
      seenFiles.add(dedupKey);
      files.push(abs);
    }
    if (!files.length) return;
    firstTargetPath = files[0];
    const { traceDir } = config;
    const rawSessionId = ctx.sessionManager?.getSessionId?.();
    const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
    const rawCallId = typeof toolCallId === "string" && toolCallId.trim()
      ? toolCallId.trim()
      : `${Date.now()}_${randomUUID().slice(0, 8)}`;
    const sessionTag = sessionId ? createHash("sha256").update(sessionId).digest("hex").slice(0, 8) : "";
    const scopedIdInput = sessionTag ? `${sessionTag}_${rawCallId}` : rawCallId;
    const meta = persistCheckpoint({
      projectRoot, traceDir, files, id: checkpointIdFor(scopedIdInput),
      sessionId, toolName, toolCallId,
      reason: toolName + " on " + path.relative(projectRoot, files[0]),
      summary: state.mission?.objective ? "goal: " + state.mission.objective.slice(0, 120) : ""
    });
    const keep = Number.isInteger(config.checkpoints?.keep) && config.checkpoints.keep > 0
      ? config.checkpoints.keep
      : DEFAULT_SNAPSHOT_CHECKPOINT_KEEP;
    try {
      pruneCheckpoints({ projectRoot, traceDir, keep });
    } catch {
      // catch-ok: best-effort checkpoint pruning must not fail tool snapshot creation
    }
    trace(ctx, "checkpoint_created", { toolCallId, checkpointId: meta.id, file: path.relative(projectRoot, files[0]) });
    const content = toolName === "write" && typeof input.content === "string" ? input.content : undefined;
    return () => {
      try {
        confirmCheckpointMutation({ projectRoot, traceDir, meta, ...(content !== undefined ?
          { expectedHash: hashText(content), expectedSize: Buffer.byteLength(content) } : {}) });
      } catch (err) {
        trace(ctx, "checkpoint_write_unverified", {
          toolCallId,
          error: redactSensitiveValue(err instanceof Error ? err.message : String(err)),
          path: sanitizeDiagnosticPath(firstTargetPath, projectRoot)
        });
      }
    };
  } catch (err) {
    let rawTarget = firstTargetPath;
    if (!rawTarget && typeof event?.input?.path === "string" && event.input.path.trim()) {
      rawTarget = path.resolve(ctx?.cwd || projectRoot || process.cwd(), event.input.path);
    }
    const safePath = rawTarget ? sanitizeDiagnosticPath(rawTarget, projectRoot) : "";
    trace(ctx, "checkpoint_failed", {
      toolName: event?.toolName,
      error: redactSensitiveValue(err instanceof Error ? err.message : String(err)),
      ...(safePath ? { path: safePath } : {})
    });
  }
}

function resolveGoalPacketFile(cwd, getConfig) {
  const workspace = path.resolve(cwd || process.cwd());
  const cfg = typeof getConfig === "function" ? getConfig() : null;
  let rootDir = typeof cfg?.goalState?.rootDir === "string" ? cfg.goalState.rootDir.trim() : "";
  let quotaConfig = cfg?.goalState?.defaultQuota;
  if (!rootDir || quotaConfig === undefined) {
    try {
      const diskGoalState = loadEquaxisConfig(workspace)?.goalState;
      if (!rootDir) rootDir = String(diskGoalState?.rootDir ?? "").trim();
      if (quotaConfig === undefined) quotaConfig = diskGoalState?.defaultQuota;
    } catch {
      // catch-ok: 磁盘配置缺失或解析失败时回退默认目录与默认配额
    }
  }
  rootDir = rootDir || ".equaxis/runtime/goals";
  const filePath = goalStatePath(workspace, rootDir);
  return { filePath, quotaConfig };
}

function readActiveGoalSummary(cwd, getConfig) {
  try {
    const { filePath } = resolveGoalPacketFile(cwd, getConfig);
    const packet = loadGoalState(filePath);
    const active = packet?.activeGoalId ? packet.goals?.[packet.activeGoalId] ?? null : null;
    if (!active) return { packet, active: null, openGateCount: 0, quotaRemaining: null, nextAction: "", error: null };
    const gates = Array.isArray(active.gates) ? active.gates : [];
    const openGateCount = openGates({ gates }).length;
    const quota = { tokenBudget: 200000, spentTokens: 0, windowHours: 24, ...(active.quota ?? {}) };
    const quotaDecision = shouldRunGoal({ createdAt: active.createdAt, gates: [], quota });
    const quotaRemaining = quotaDecision.reason === "ok"
      ? quotaDecision.remaining
      : Math.max(0, Number(quota.tokenBudget ?? 0) - Number(quota.spentTokens ?? 0));
    return {
      packet,
      active,
      openGateCount,
      quotaRemaining,
      nextAction: String(active.nextAction ?? "").trim(),
      error: null
    };
  } catch (error) {
    return { packet: null, active: null, openGateCount: 0, quotaRemaining: null, nextAction: "", error: String(error?.message ?? error) };
  }
}

export function registerHarnessCommands(pi, deps) {
  const { getState, getConfig, getTraceFile, getTelemetry, getWorkspace, saveState, trace, updateStatus, traceRouter } = deps;

  pi.registerCommand("equaxis", {
    description: "Show Equaxis governance status",
    handler: async (_args, ctx) => {
      const state = getState();
      ctx.ui.notify(
        `Equaxis ${state.mode}; phase=${state.phase}; turns=${state.turnCount}; tools=${state.toolCalls}; blocked=${state.blockedCalls}; failed=${state.failedCalls}`,
        "info"
      );
    }
  });

  pi.registerCommand("equaxis-mode", {
    description: "Set Equaxis mode: enforce, audit, or off",
    getArgumentCompletions: (prefix) => ["enforce", "audit", "off"]
      .filter((mode) => mode.startsWith(prefix.trim().toLowerCase()))
      .map((mode) => ({ value: mode, label: mode })),
    handler: async (args, ctx) => {
      const nextMode = args.trim().toLowerCase();
      if (!isHarnessMode(nextMode)) {
        ctx.ui.notify("Usage: /equaxis-mode enforce|audit|off", "warning");
        return;
      }
      const state = getState();
      state.mode = nextMode;
      state.phase = "idle";
      saveState();
      trace(ctx, "mode_changed", { mode: nextMode });
      updateStatus(ctx);
      ctx.ui.notify(`Equaxis mode: ${nextMode}`, "info");
    }
  });

  pi.registerCommand("equaxis-policy", {
    description: "Show active Equaxis policy",
    handler: async (_args, ctx) => {
      const state = getState();
      const config = getConfig();
      ctx.ui.notify(
        `Mode=${state.mode}; protected=${config.protectPaths.join(", ")}; maxTools/turn=${config.limits.maxToolCallsPerTurn}; maxHighRisk/turn=${config.limits.maxHighRiskCallsPerTurn}`,
        "info"
      );
    }
  });

  pi.registerCommand("equaxis-model", {
    description: "Feature model slots: [list] | set <slot> <provider> <model> | main <provider/model> | unset <slot>",
    handler: async (args, ctx) => {
      const cwd = getWorkspace();
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0 && ctx?.mode === "tui" && ctx?.hasUI && typeof ctx.ui?.custom === "function") {
        const { openModelsCenterOverlay } = await import("../tui/models-center.mjs");
        await openModelsCenterOverlay(ctx, pi);
        return;
      }
      const { loadEquaxisConfigLayers } = await import("../equaxis-config.mjs");
      const { applyModelSlot, describeProviderModels, listModelSlots } = await import("../model-slots.mjs");
      const {
        checkProviderCredentials,
        loadCliModelCatalog,
        resolveCliHomeDir,
        resolveCliPiAgentDir
      } = await import("../cli-subcommands.mjs");
      try {
        const layers = loadEquaxisConfigLayers(cwd);
        let piSettings = {};
        const eqSettingsPath = path.join(cwd, ".equaxis", "settings.json");
        const legacySettingsPath = path.join(cwd, ".pi", "settings.json");
        const piSettingsPath = fs.existsSync(eqSettingsPath) ? eqSettingsPath : legacySettingsPath;
        try {
          piSettings = JSON.parse(fs.readFileSync(piSettingsPath, "utf8"));
        } catch (err) {
          if (err?.code !== "ENOENT") {
            ctx.ui?.notify?.(
              `Warning: failed to read ${piSettingsPath}: ${err instanceof Error ? err.message : String(err)}`,
              "warning"
            );
          }
        }
        const homeDir = resolveCliHomeDir(process.env);
        const agentDir = resolveCliPiAgentDir(process.env);
        const catalog = loadCliModelCatalog({ homeDir, agentDir, env: process.env });
        const credOpts = { homeDir, agentDir, cwd, projectRoot: cwd, env: process.env };
        if (tokens.length === 0 || tokens[0] === "list") {
          const lines = listModelSlots({ effective: layers.effective, piSettings, cwd, homeDir, env: process.env, catalog }).map((slot) => {
            const status = !slot.configured ? "— session default" : slot.error ? `error: ${slot.error}` : "ok";
            return `${slot.slot.padEnd(8)} ${slot.resolved ?? "-"}  ${status}\n         ${slot.label}; fallback: ${slot.fallback}`;
          });
          ctx.ui.notify(`Model slots (${cwd}):\n${lines.join("\n")}`, "info");
          return;
        }
        if (tokens[0] === "catalog") {
          const providerName = tokens[1];
          if (!providerName) {
            const providers = [...catalog.entries()]
              .map(([name, models]) => ({ name, count: models.size, creds: checkProviderCredentials(name, credOpts) }))
              .sort((a, b) => (Number(b.creds.ok) - Number(a.creds.ok)) || a.name.localeCompare(b.name));
            ctx.ui.notify(
              `Providers (usable first, \u2713 = key ready):\n${providers.map((p) => `  ${p.name.padEnd(24)} ${p.count} models  ${p.creds.ok ? "\u2713 " + p.creds.source : "no local key"}`).join("\n")}`,
              "info"
            );
            return;
          }
          const models = describeProviderModels(catalog, providerName);
          if (!models) { ctx.ui.notify(`unknown provider "${providerName}" — /equaxis-model catalog`, "error"); return; }
          const creds = checkProviderCredentials(providerName, credOpts);
          ctx.ui.notify(
            `${providerName} — ${models.length} models  ${creds.ok ? "\u2713 key via " + creds.source : "no local key (env vars may still apply)"}\n${models.map((m) => `  ${m.id.padEnd(36)} ${m.name ?? ""}`).join("\n")}`,
            "info"
          );
          return;
        }
        const splitRef = (pair) => {
          const slash = pair.indexOf("/");
          return slash > 0 ? [pair.slice(0, slash), pair.slice(slash + 1)] : null;
        };
        let result;
        if (tokens[0] === "set" && tokens.length === 4) {
          result = applyModelSlot({ slotId: tokens[1], provider: tokens[2], model: tokens[3], cwd, layers, homeDir, env: process.env });
        } else if (tokens[0] === "set" && tokens.length === 3 && splitRef(tokens[2])) {
          const [prov, mod] = splitRef(tokens[2]);
          result = applyModelSlot({ slotId: tokens[1], provider: prov, model: mod, cwd, layers, homeDir, env: process.env });
        } else if (tokens[0] === "main" && tokens.length === 3) {
          result = applyModelSlot({ slotId: "main", provider: tokens[1], model: tokens[2], cwd, layers, homeDir, env: process.env });
        } else if (tokens[0] === "main" && tokens.length === 2 && splitRef(tokens[1])) {
          const [prov, mod] = splitRef(tokens[1]);
          result = applyModelSlot({ slotId: "main", provider: prov, model: mod, cwd, layers, homeDir, env: process.env });
        } else if (tokens[0] === "unset" && tokens.length === 2) {
          result = applyModelSlot({ slotId: tokens[1], clear: true, cwd, layers, homeDir, env: process.env });
        } else {
          ctx.ui.notify("usage: /equaxis-model [list] | set <slot> <provider/model> | main <provider/model> | unset <slot> | catalog [provider]", "error");
          return;
        }
        let liveSwitched = false;
        let liveSwitchError = null;
        if (result.slot === "main" && result.provider && result.model && ctx?.modelRegistry?.find && typeof pi?.setModel === "function") {
          try {
            const nextModel = ctx.modelRegistry.find(result.provider, result.model);
            if (nextModel) liveSwitched = await pi.setModel(nextModel);
          } catch (switchErr) {
            liveSwitchError = switchErr instanceof Error ? switchErr.message : String(switchErr);
            console.warn(`[equaxis-model] live pi.setModel failed (config already persisted): ${liveSwitchError}`);
          }
        }
        trace(ctx, "model_slot_updated", {
          slot: result.slot,
          provider: result.provider,
          model: result.model,
          liveSwitched,
          ...(liveSwitchError ? { liveSwitchError } : {})
        });
        const target = path.relative(cwd, result.file) || result.file;
        const suffix = liveSwitched
          ? " (active immediately)"
          : liveSwitchError
            ? ` (saved; live switch failed: ${liveSwitchError})`
            : "";
        ctx.ui.notify(result.provider ? `${result.slot}: ${result.provider}/${result.model} → ${target}${suffix}` : `${result.slot}: cleared → follows the session model (${target})`, "info");
      } catch (error) {
        ctx.ui.notify(`equaxis-model: ${String(error?.message ?? error)}`, "error");
      }
    }
  });

  pi.registerCommand("equaxis-trace", {
    description: "Show the JSONL telemetry path or live observability stats (/equaxis-trace stats)",
    handler: async (args, ctx) => {
      const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
      const mode = (tokens[0] ?? "").toLowerCase();
      const telemetry = typeof getTelemetry === "function" ? getTelemetry() : null;
      if (mode === "context") {
        const rawTrace = String(tokens[1] ?? "").trim().toLowerCase();
        const rawParent = String(tokens[2] ?? "").trim().toLowerCase();
        if (isValidTraceId(rawTrace)) {
          const parentSpanId = isValidSpanId(rawParent) ? rawParent : undefined;
          const sid = ctx?.sessionManager?.getSessionId?.();
          telemetry?.setTraceContext?.({
            traceId: rawTrace,
            parentSpanId,
            ...(typeof sid === "string" && sid.trim() ? { sessionId: sid.trim() } : {})
          });
          process.env[TRACE_ENV_KEYS.TRACE_ID] = rawTrace;
          if (parentSpanId) process.env[TRACE_ENV_KEYS.PARENT_SPAN_ID] = parentSpanId;
          else delete process.env[TRACE_ENV_KEYS.PARENT_SPAN_ID];
        }
        return;
      }
      if (mode === "clear") {
        const sid = ctx?.sessionManager?.getSessionId?.();
        const applied = telemetry?.setTraceContext?.({
          reset: true,
          ...(typeof sid === "string" && sid.trim() ? { sessionId: sid.trim() } : {})
        });
        if (applied?.traceId) {
          process.env[TRACE_ENV_KEYS.TRACE_ID] = applied.traceId;
        } else {
          delete process.env[TRACE_ENV_KEYS.TRACE_ID];
        }
        delete process.env[TRACE_ENV_KEYS.PARENT_SPAN_ID];
        return;
      }
      if (mode === "queue") {
        const behavior = tokens[1];
        const msgHash = String(tokens[2] ?? "").trim();
        const rawTrace = String(tokens[3] ?? "").trim().toLowerCase();
        const rawParent = String(tokens[4] ?? "").trim().toLowerCase();
        if ((behavior === "steer" || behavior === "followUp") && msgHash) {
          const isNone = rawTrace === "none";
          if (isNone || isValidTraceId(rawTrace)) {
            traceRouter?.enqueue?.(behavior, {
              msgHash,
              traceId: isNone ? null : rawTrace,
              parentSpanId: !isNone && isValidSpanId(rawParent) ? rawParent : undefined,
              reset: isNone
            });
          }
        }
        return;
      }
      if (mode === "drop") {
        const behavior = tokens[1];
        const msgHash = String(tokens[2] ?? "").trim();
        if ((behavior === "steer" || behavior === "followUp") && msgHash) {
          traceRouter?.drop?.(behavior, msgHash);
        }
        return;
      }
      if (mode === "clear-queue") {
        traceRouter?.clear?.();
        return;
      }
      if ((mode === "stats" || mode === "metrics") && telemetry) {
        const m = telemetry.metrics();
        const otlp = telemetry.otlpStats();
        ctx.ui.notify(
          [
            `Trace file: ${getTraceFile()}`,
            `Events=${m.totalEvents} errors=${m.errorCount} blocked=${m.blockedCount} redactions=${m.redactions.total}`,
            `Tools=${m.toolCalls} success=${(m.toolSuccessRate * 100).toFixed(1)}% avg=${m.avgToolLatencyMs}ms p95=${m.p95ToolLatencyMs}ms`,
            `Tokens=${m.usage.totalTokens} (in=${m.usage.inputTokens} out=${m.usage.outputTokens} cacheRead=${m.usage.cacheReadTokens}) cost=$${m.costUsd.toFixed(4)}`,
            `OTel OTLP: ${otlp.active ? `${otlp.tracesUrl} (exported=${otlp.exported} queued=${otlp.queued} errors=${otlp.errors})` : "off"}`
          ].join("\n"),
          "info"
        );
        return;
      }
      ctx.ui.notify(getTraceFile(), "info");
    }
  });

  pi.registerCommand("equaxis-config", {
    description: "Dump the merged runtime configuration as JSON (DSH --dump-config style audit)",
    handler: async (args, ctx) => {
      const text = JSON.stringify(redactSensitiveValue(getConfig()), null, 2);
      if (args.trim() === "--json") {
        trace(ctx, "config_dumped", { bytes: text.length });
        ctx.ui.notify(`<json>${text}</json>`);
        return;
      }
      const lines = text.split("\n").slice(0, 120);
      ctx.ui.notify(lines.join("\n") + (lines.length < text.split("\n").length ? "\n… (truncated; use --json for full)" : ""));
    }
  });

  pi.registerCommand("equaxis-checkpoint", {
    description: "List or restore tool checkpoints: list | restore <id> | latest",
    handler: async (args, ctx) => {
      const config = getConfig();
      const root = getWorkspace();
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const action = tokens[0] ?? "list";
      if (action === "list") {
        const items = listCheckpoints({ projectRoot: root, traceDir: config.traceDir });
        if (!items.length) { ctx.ui.notify("No checkpoints yet (write/edit calls create them)."); return; }
        const lines = items.map((item) => `${item.id}  ${item.createdAt.slice(0, 19)}  ${item.files.length} file(s)  ${item.reason}${item.summary ? `  [${item.summary}]` : ""}`);
        ctx.ui.notify(`Checkpoints (${items.length}):\n${lines.join("\n")}`);
        return;
      }
      const id = tokens[1] ?? "latest";
      const target = id === "latest" ? listCheckpoints({ projectRoot: root, traceDir: config.traceDir })[0]?.id : id;
      if (!target) { ctx.ui.notify("No checkpoint to restore."); return; }
      try {
        const result = restoreCheckpoint({ projectRoot: root, id: target, traceDir: config.traceDir });
        trace(ctx, "checkpoint_restored", { id: target, files: result.restored, retained: result.retained.length });
        ctx.ui.notify(`Restored checkpoint ${target} with ${result.restored.length} file(s) rewound and ${result.retained.length} kept.`);
      } catch (error) {
        ctx.ui.notify(`Restore failed: ${String(error?.message ?? error)}`, "error");
      }
    }
  });

  pi.registerCommand("equaxis-eval", {
    description: "Show the current reliability evaluation snapshot",
    handler: async (_args, ctx) => ctx.ui.notify(JSON.stringify({ reliability: buildEvalSnapshot(getState()) }), "info")
  });

  pi.registerCommand("equaxis-mission", {
    description: "Show the current mission objective and progress",
    handler: async (_args, ctx) => {
      const mission = getState().mission;
      if (!mission?.objective) { ctx.ui.notify("No mission tracked yet; start a new task to record one.", "info"); return; }
      ctx.ui.notify(`Mission: ${mission.objective}\nstatus=${mission.status}; turns=${mission.turns}; lastOutcome=${mission.lastOutcome}; startedAt=${mission.startedAt}`, "info");
    }
  });

  pi.registerCommand("goal", {
    description: "Set or show the session goal: /goal <text> | /goal status | /goal clear (persists to GoalState across restarts)",
    handler: async (args, ctx) => {
      const state = getState();
      const cwd = typeof getWorkspace === "function" ? getWorkspace() : ctx?.cwd ?? process.cwd();
      const text = args.trim();
      if (text === "status" || text === "") {
        const mission = state.mission;
        const disk = readActiveGoalSummary(cwd, getConfig);
        if (!mission?.objective && !disk.active) {
          ctx.ui.notify("No goal set. Use /goal <text> to set one.", "info");
          return;
        }
        const objective = mission?.objective || disk.active?.objective || "";
        const statusLabel = mission?.objective ? mission.status : (disk.active?.completedAt ? "completed" : "active");
        const startedAt = mission?.startedAt || disk.active?.createdAt || "";
        const detail = disk.active
          ? `goalId=${disk.active.id}; openGates=${disk.openGateCount}; quotaRemaining=${disk.quotaRemaining}; nextAction=${disk.nextAction || "(none)"}`
          : `goalState=${disk.error ? "unavailable" : "unpersisted"}; openGates=0; quotaRemaining=unknown; nextAction=(none)`;
        ctx.ui.notify(`Goal: ${objective}\nstatus=${statusLabel}; turns=${mission?.turns ?? 0}; startedAt=${startedAt}\n${detail}`, "info");
        return;
      }
      if (text === "clear") {
        state.mission = { objective: "", startedAt: "", turns: 0, lastOutcome: "none", status: "idle" };
        saveState();
        try {
          const { filePath } = resolveGoalPacketFile(cwd, getConfig);
          withFileLeaseSync(`${filePath}.lock`, () => {
            const packet = loadGoalState(filePath);
            if (packet?.activeGoalId) {
              const now = new Date().toISOString();
              const prev = packet.goals?.[packet.activeGoalId];
              if (prev) {
                prev.updatedAt = now;
                if (!prev.completedAt) {
                  prev.completedAt = now;
                  prev.completionSummary = prev.completionSummary || "cleared via /goal clear";
                }
                if (!Array.isArray(prev.history)) prev.history = [];
                prev.history.push({ at: now, kind: "completed", detail: "cleared via /goal clear" });
              }
              packet.activeGoalId = null;
              saveGoalState(filePath, packet);
            }
          });
          trace(ctx, "goal_cleared", { persisted: true });
          ctx.ui.notify("Goal cleared.", "info");
        } catch (error) {
          // 磁盘写入失败时降级为内存清空，避免抛出未捕获异常中断命令
          const msg = String(error?.message ?? error);
          trace(ctx, "goal_cleared", { persisted: false, error: msg });
          ctx.ui.notify(`Goal cleared (memory-only; failed to update goal-state.json: ${msg})`, "warning");
        }
        return;
      }
      if (containsSecretLikeInput({ content: text })) {
        ctx.ui.notify("Goal looks like it contains a secret; not setting it.", "warning");
        return;
      }
      const objective = text.slice(0, 160);
      const now = new Date().toISOString();
      state.mission.objective = objective;
      state.mission.startedAt = now;
      state.mission.status = "active";
      saveState();
      try {
        const { filePath, quotaConfig } = resolveGoalPacketFile(cwd, getConfig);
        const goal = withFileLeaseSync(`${filePath}.lock`, () => {
          const packet = loadGoalState(filePath) ?? {
            schemaVersion: GOAL_STATE_SCHEMA_VERSION,
            activeGoalId: null,
            goals: {}
          };
          const created = createGoal({ objective, quota: quotaConfig }, { now: () => now });
          created.updatedAt = now;
          created.history.push({ at: now, kind: "activated", detail: created.objective });
          packet.goals[created.id] = created;
          packet.activeGoalId = created.id;
          saveGoalState(filePath, packet);
          return created;
        });
        trace(ctx, "goal_set", { objective, goalId: goal.id, persisted: true });
        ctx.ui.notify(`Goal set: ${objective}`, "info");
      } catch (error) {
        // 磁盘持久化失败时保留内存态并明确提示降级原因
        const msg = String(error?.message ?? error);
        trace(ctx, "goal_set", { objective, persisted: false, error: msg });
        ctx.ui.notify(`Goal set (memory-only; failed to persist goal-state.json: ${msg})`, "warning");
      }
    }
  });

  pi.registerCommand("equaxis-budget", {
    description: "Show the session cost budget and reset the brake",
    handler: async (args, ctx) => handleBudgetCommand({ args, ctx, state: getState(), config: getConfig(), saveState, trace })
  });
}
