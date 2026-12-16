import fs from "node:fs";
import path from "node:path";
import type {
  LocalLlmIoMode,
  ObservabilityPersistMinLevel,
  OtlpEditableConfig,
  PermissionMode,
  TraceRegressionCase,
  TraceRunStatus,
  TraceRunSummary,
  TraceTokenUsage,
  TraceToolMetricsRow,
  TraceTranscriptResult,
  TraceTranscriptTurnOutput
} from "../../shared/protocol.js";
import type { AgentBridge } from "../agent-bridge.js";
import type { EquaxisServices } from "../equaxis-services.js";

export const BLOCKED_EVENTS = new Set([
  "tool_blocked",
  "loop_stop_triggered",
  "approval_denied",
  "approval_denied_rephrase",
  "approval_timeout",
  "approval_cancelled",
  "tool_validation_failed",
  "fork_blocked"
]);

export const MAX_TRACES_RETURNED = 500;
export const MAX_EVENTS_SAFETY_CAP = 200_000;
export const MAX_STEPS_PER_TRACE = 2000;
export const MAX_REGRESSION_CASES = 100;
export const SLOW_TOOL_MS = 1000;
export const SLOW_LLM_MS = 15_000;
export const DEFAULT_REPLAY_TIMEOUT_MS = 180_000;
export const MIN_REPLAY_TIMEOUT_MS = 2_000;
export const MAX_REPLAY_TIMEOUT_MS = 300_000;
export const DEEP_AI_ANALYSIS_TIMEOUT_MS = 45_000;
export const REGRESSIONS_FILE_NAME = "trace-regressions.json";
export const EVAL_SNAPSHOTS_DIR_NAME = "eval-snapshots";
export const ALLOWED_REPLAY_MODES = new Set<PermissionMode>(["plan", "dontAsk", "default", "acceptEdits", "auto"]);
export const ALLOWED_PERSIST_MIN_LEVELS = new Set<ObservabilityPersistMinLevel>(["debug", "info", "warn", "error"]);
export const ALLOWED_LOCAL_LLM_IO_MODES = new Set<LocalLlmIoMode>(["off", "redacted", "raw"]);
export const LLM_PAYLOAD_TIME_WINDOW_MS = 8_000;
export const DEFAULT_MAX_CONTENT_BYTES = 16_384;
export const MIN_MAX_CONTENT_BYTES = 512;
export const MAX_MAX_CONTENT_BYTES = 65_536;
export const SAFE_CASE_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
export const HUMAN_OR_COORD_WAIT_TOOLS = new Set(["ask_user", "swarm_wait"]);
export const EXPLORATION_LOOP_TOOLS = new Set([
  "browser_action",
  "browser",
  "ego_browser",
  "read",
  "grep",
  "rg",
  "ls",
  "find",
  "glob",
  "list_dir",
  "find_by_name",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "web_search",
  "web_crawl",
  "web_fetch",
  "memory_search",
  "code_graph",
  "ask_user",
  "swarm_wait"
]);
export const TURN_TOOL_START_EVENTS = new Set([
  "tool_allowed",
  "approval_requested",
  "tool_exec_start",
  "sandbox_exec"
]);
export const TURN_TOOL_END_EVENTS = new Set([
  "tool_result",
  "tool_exec_end",
  "tool_execution_end",
  "tool_blocked",
  "tool_validation_failed"
]);
export const KNOWN_LEAKED_TOOL_NAMES = [
  "web_search",
  "web_crawl",
  "web_fetch",
  "bash",
  "read",
  "edit",
  "write",
  "multi_edit",
  "memory",
  "grep",
  "find",
  "ls",
  "ask_user",
  "todo_write",
  "browser_action",
  "task_update",
  "task_list",
  "tool_search",
  "swarm",
  "swarm_wait",
  "read_board",
  "post_message"
];
export const OTLP_CAPTURED_CONTENT_KEYS = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "gen_ai.output.reasoning"
]);

export interface OtlpContentCaptureConfig {
  capturePrompts: boolean;
  captureResponses: boolean;
  captureTools: boolean;
  captureThinking: boolean;
  maxContentBytes: number;
}

export interface RawTelemetryEvent {
  version?: number;
  timestamp?: string;
  source?: string;
  cwd?: string;
  event?: string;
  level?: string;
  kind?: string;
  status?: string;
  durationMs?: number;
  target?: string;
  pid?: number;
  sessionId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  data?: Record<string, any>;
}

export interface ObservabilityPkgModule {
  computeMetricsSnapshot: (events: RawTelemetryEvent[]) => {
    totalEvents: number;
    errorCount: number;
    blockedCount: number;
    toolCalls: number;
    toolErrors: number;
    toolSuccessRate: number;
    avgToolLatencyMs: number;
    p95ToolLatencyMs: number;
    llmCalls: number;
    costUsd: number;
    usage: TraceTokenUsage;
    prefixStability: {
      samples: number;
      avgRatio: number;
      minRatio: number;
      lastRatio: number;
    };
    byTool: Record<string, { calls: number; errors: number; avgLatencyMs: number }>;
  };
  openProjectTelemetryReadOnly: (opts: {
    cwd?: string;
    storage?: string;
    rootDir?: string;
    env?: NodeJS.ProcessEnv;
    limit?: number;
    includeArchives?: boolean;
  }) => {
    dir: string;
    filePath: string;
    exists: boolean;
    sizeBytes: number;
    events: RawTelemetryEvent[];
    metrics: {
      totalEvents: number;
      errorCount: number;
      blockedCount: number;
      toolCalls: number;
      toolErrors: number;
      toolSuccessRate: number;
      avgToolLatencyMs: number;
      p95ToolLatencyMs: number;
      llmCalls: number;
      costUsd: number;
      usage: TraceTokenUsage;
      prefixStability: {
        samples: number;
        avgRatio: number;
        minRatio: number;
        lastRatio: number;
      };
      byTool: Record<string, { calls: number; errors: number; avgLatencyMs: number }>;
    };
  };
  resolveExtendedOtlpConfig: (
    config?: Record<string, unknown>,
    env?: NodeJS.ProcessEnv
  ) => {
    active: boolean;
    validUrl: boolean;
    tracesUrl: string;
    metricsUrl: string;
    logsUrl: string;
    serviceName: string;
    serviceVersion: string;
    headers: Record<string, string>;
    flushIntervalMs: number;
    maxBatchSize: number;
    timeoutMs: number;
    contentCapture?: OtlpContentCaptureConfig;
  };
  normalizeOtlpContentCapture?: (raw?: Record<string, unknown>) => OtlpContentCaptureConfig;
  buildOtlpTracesPayload: (
    spans: Array<Record<string, unknown>>,
    opts?: {
      serviceName?: string;
      serviceVersion?: string;
      redactionMode?: string;
      contentCapture?: OtlpContentCaptureConfig;
    }
  ) => Record<string, unknown>;
  createOtlpHttpExporter: (opts: {
    config?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    serviceVersion?: string;
    redactionMode?: string;
    contentCapture?: OtlpContentCaptureConfig;
    maxBatchSize?: number;
    maxRetries?: number;
    timeoutMs?: number;
  }) => {
    active: boolean;
    enqueueSpan: (span: Record<string, unknown>) => boolean;
    flush: () => Promise<{ ok: boolean; active: boolean; exported: number; error?: string }>;
    shutdown: () => Promise<{ ok: boolean; active: boolean; exported: number; error?: string }>;
    stats: () => {
      active: boolean;
      tracesUrl: string;
      exported: number;
      errors: number;
      lastError: string | null;
    };
  };
  stripSourceBodyAndRedact: (
    value: unknown,
    opts?: { mode?: string; contentCapture?: OtlpContentCaptureConfig }
  ) => {
    value: unknown;
    stats: { total: number; stripped: number; byRule: Record<string, number> };
  };
  redactWithStats: (
    value: unknown,
    opts?: { mode?: string }
  ) => {
    value: any;
    stats: { total: number; byRule: Record<string, number> };
  };
  generateTraceId: () => string;
  generateSpanId: () => string;
  isValidTraceId: (id: unknown) => boolean;
  isValidSpanId: (id: unknown) => boolean;
  resolveGitCommonRoot: (cwd: string) => string;
  readTraceLlmPayloads?: (opts: {
    dir: string;
    traceId: string;
    sessionId?: string;
  }) => {
    found: boolean;
    traceId: string;
    mode?: string;
    systemPrompts?: Record<string, any>;
    exchanges?: Array<Record<string, any>>;
  };
}

export interface EquaxisConfigPkgModule {
  DEFAULT_EQUAXIS_CONFIG: Record<string, any>;
  loadEquaxisConfigLayers: (
    cwd: string,
    opts?: { globalConfigPath?: string }
  ) => {
    defaults: Record<string, any>;
    bundled: Record<string, any>;
    global: Record<string, any>;
    project: Record<string, any>;
    effective: Record<string, any>;
    globalPath: string;
    projectPath: string;
    projectReadPath: string;
  };
  mergeConfig: (base: Record<string, any>, layer: Record<string, any>) => Record<string, any>;
  migrateEquaxisConfig: (raw: Record<string, any>, configPath?: string) => Record<string, any>;
  validateEquaxisConfig: (raw: Record<string, any>, configPath?: string) => Record<string, any>;
}

export interface ObservabilityServiceContext {
  repoRoot: string;
  settingsFile: string;
  services: EquaxisServices;
  agentBridge: AgentBridge;
  piAgentHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export function emptyUsage(): TraceTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0
  };
}

export function addUsage(target: TraceTokenUsage, src: Record<string, unknown> | undefined): void {
  if (!src || typeof src !== "object") return;
  const input = Number(src.inputTokens ?? src.input ?? 0);
  const output = Number(src.outputTokens ?? src.output ?? 0);
  const cacheRead = Number(src.cacheReadTokens ?? src.cacheRead ?? 0);
  const cacheCreation = Number(src.cacheCreationTokens ?? src.cacheCreation ?? src.cacheWrite ?? 0);
  const total = Number(src.totalTokens ?? input + output + cacheRead + cacheCreation);
  if (Number.isFinite(input) && input > 0) target.inputTokens += input;
  if (Number.isFinite(output) && output > 0) target.outputTokens += output;
  if (Number.isFinite(cacheRead) && cacheRead > 0) target.cacheReadTokens += cacheRead;
  if (Number.isFinite(cacheCreation) && cacheCreation > 0) target.cacheCreationTokens += cacheCreation;
  if (Number.isFinite(total) && total > 0) target.totalTokens += total;
}

export function maxUsage(target: TraceTokenUsage, src: Record<string, unknown> | undefined): void {
  if (!src || typeof src !== "object") return;
  const input = Number(src.inputTokens ?? src.input ?? 0);
  const output = Number(src.outputTokens ?? src.output ?? 0);
  const cacheRead = Number(src.cacheReadTokens ?? src.cacheRead ?? 0);
  const cacheCreation = Number(src.cacheCreationTokens ?? src.cacheCreation ?? src.cacheWrite ?? 0);
  const total = Number(src.totalTokens ?? input + output + cacheRead + cacheCreation);
  if (Number.isFinite(input) && input > target.inputTokens) target.inputTokens = input;
  if (Number.isFinite(output) && output > target.outputTokens) target.outputTokens = output;
  if (Number.isFinite(cacheRead) && cacheRead > target.cacheReadTokens) target.cacheReadTokens = cacheRead;
  if (Number.isFinite(cacheCreation) && cacheCreation > target.cacheCreationTokens) target.cacheCreationTokens = cacheCreation;
  if (Number.isFinite(total) && total > target.totalTokens) target.totalTokens = total;
}

export function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function extractModelMeta(data: Record<string, any>): { provider?: string; model?: string } {
  if (data.model && typeof data.model === "object") {
    const provider = typeof data.model.provider === "string" ? data.model.provider.trim() : "";
    const id = typeof data.model.id === "string" ? data.model.id.trim() : "";
    return {
      ...(provider ? { provider } : {}),
      ...(id ? { model: id } : {})
    };
  }
  const provider = typeof data.provider === "string" ? data.provider.trim() : "";
  const model = typeof data.model === "string" ? data.model.trim() : "";
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {})
  };
}

export function buildCompactDataPreview(data: Record<string, any> | undefined): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const keys = Object.keys(data);
  if (keys.length === 0) return undefined;
  try {
    const raw = JSON.stringify(data);
    return raw.length > 800 ? `${raw.slice(0, 797)}...` : raw;
  } catch {
    return undefined;
  }
}

export function computeSpanDepthMap(events: RawTelemetryEvent[]): Map<string, number> {
  const parentBySpan = new Map<string, string>();
  for (const ev of events) {
    const spanId = typeof ev.spanId === "string" ? ev.spanId.trim() : "";
    const parentSpanId = typeof ev.parentSpanId === "string" ? ev.parentSpanId.trim() : "";
    if (spanId && parentSpanId && spanId !== parentSpanId && !parentBySpan.has(spanId)) {
      parentBySpan.set(spanId, parentSpanId);
    }
  }
  const depthCache = new Map<string, number>();
  const resolveDepth = (spanId: string): number => {
    const cached = depthCache.get(spanId);
    if (cached !== undefined) return cached;
    const visited = new Set<string>();
    let depth = 0;
    let cursor: string | undefined = spanId;
    while (cursor && depth < 6) {
      if (visited.has(cursor)) break;
      visited.add(cursor);
      const parent = parentBySpan.get(cursor);
      if (!parent) break;
      depth += 1;
      cursor = parent;
    }
    depthCache.set(spanId, depth);
    return depth;
  };
  for (const spanId of parentBySpan.keys()) {
    resolveDepth(spanId);
  }
  return depthCache;
}

export function readRegressionsFileSafe(filePath: string): TraceRegressionCase[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as { cases?: unknown };
    if (!Array.isArray(raw?.cases)) return [];
    return raw.cases.filter(
      (item): item is TraceRegressionCase =>
        Boolean(
          item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            typeof (item as TraceRegressionCase).id === "string" &&
            (item as TraceRegressionCase).id.trim().length > 0
        )
    );
  } catch {
    return [];
  }
}

export function toToolMetricsRows(
  byTool: Record<string, { calls: number; errors: number; avgLatencyMs: number }> | undefined
): TraceToolMetricsRow[] {
  if (!byTool || typeof byTool !== "object") return [];
  return Object.entries(byTool)
    .map(([toolName, row]) => ({
      toolName,
      calls: Number(row?.calls ?? 0),
      errors: Number(row?.errors ?? 0),
      avgLatencyMs: Number(row?.avgLatencyMs ?? 0)
    }))
    .sort((a, b) => b.calls - a.calls || b.avgLatencyMs - a.avgLatencyMs);
}

export function globalConfigPathFromContext(ctx: ObservabilityServiceContext): string {
  return path.join(path.dirname(ctx.settingsFile), "config.json");
}

export function readJsonObjectOrEmpty(filePath: string): Record<string, any> {
  if (!fs.existsSync(filePath)) return {};
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as Record<string, any>;
}

export function normalizePersistMinLevel(
  raw: unknown,
  fallback: ObservabilityPersistMinLevel = "info"
): ObservabilityPersistMinLevel {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase() as ObservabilityPersistMinLevel;
    if (ALLOWED_PERSIST_MIN_LEVELS.has(lower)) return lower;
  }
  return fallback;
}

export function normalizeLocalLlmIoMode(
  raw: unknown,
  fallback: LocalLlmIoMode = "redacted"
): LocalLlmIoMode {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase() as LocalLlmIoMode;
    if (ALLOWED_LOCAL_LLM_IO_MODES.has(lower)) return lower;
  }
  return fallback;
}

export function normalizeMaxContentBytes(raw: unknown, fallback = DEFAULT_MAX_CONTENT_BYTES): number {
  const num = typeof raw === "number" ? Math.round(raw) : typeof raw === "string" && raw.trim() ? Number(raw.trim()) : Number.NaN;
  if (Number.isInteger(num) && num >= MIN_MAX_CONTENT_BYTES && num <= MAX_MAX_CONTENT_BYTES) {
    return num;
  }
  return fallback;
}

export function parseEnvToggle(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v) return undefined;
  if (["1", "true", "yes", "on", "all", "content_only", "span_and_event"].includes(v)) return true;
  if (["0", "false", "no", "off", "none"].includes(v)) return false;
  return undefined;
}

export function resolveEffectiveContentCapture(
  otlpCfgLayer: Record<string, any> | undefined,
  resolvedOtlp: Record<string, any> | undefined,
  env: NodeJS.ProcessEnv
): OtlpContentCaptureConfig {
  const fromResolved = resolvedOtlp?.contentCapture;
  if (fromResolved && typeof fromResolved === "object") {
    return {
      capturePrompts: Boolean(fromResolved.capturePrompts ?? false),
      captureResponses: Boolean(fromResolved.captureResponses ?? false),
      captureTools: Boolean(fromResolved.captureTools ?? false),
      captureThinking: Boolean(fromResolved.captureThinking ?? false),
      maxContentBytes: normalizeMaxContentBytes(fromResolved.maxContentBytes, DEFAULT_MAX_CONTENT_BYTES)
    };
  }
  const otelGlobal = parseEnvToggle(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT);
  const envPrompts = parseEnvToggle(env.EQUAXIS_OTLP_CAPTURE_PROMPTS);
  const envResponses = parseEnvToggle(env.EQUAXIS_OTLP_CAPTURE_RESPONSES);
  const envTools = parseEnvToggle(env.EQUAXIS_OTLP_CAPTURE_TOOLS);
  const envThinking = parseEnvToggle(env.EQUAXIS_OTLP_CAPTURE_THINKING);
  const envMaxBytes = env.EQUAXIS_OTLP_CONTENT_MAX_BYTES?.trim();

  return {
    capturePrompts: envPrompts ?? otelGlobal ?? Boolean(otlpCfgLayer?.capturePrompts ?? false),
    captureResponses: envResponses ?? otelGlobal ?? Boolean(otlpCfgLayer?.captureResponses ?? false),
    captureTools: envTools ?? Boolean(otlpCfgLayer?.captureTools ?? false),
    captureThinking: envThinking ?? Boolean(otlpCfgLayer?.captureThinking ?? false),
    maxContentBytes: normalizeMaxContentBytes(
      envMaxBytes || otlpCfgLayer?.maxContentBytes,
      DEFAULT_MAX_CONTENT_BYTES
    )
  };
}

export function assertValidCaseId(rawId: unknown): string {
  const clean = String(rawId ?? "").trim();
  if (!clean || !SAFE_CASE_ID_RE.test(clean) || clean.includes("..")) {
    throw new Error("Invalid regression caseId");
  }
  return clean;
}

export function clipPreviewText(raw: string | undefined, maxChars = 480): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

export function extractEditableOtlp(
  layer: Record<string, any> | undefined,
  defaults: Record<string, any>
): OtlpEditableConfig {
  const obs = (layer?.observability ?? {}) as Record<string, any>;
  const defObs = (defaults?.observability ?? {}) as Record<string, any>;
  const otlp = (obs.otlp ?? {}) as Record<string, any>;
  const def = (defObs.otlp ?? {}) as Record<string, any>;
  const headers = otlp.headers && typeof otlp.headers === "object" && !Array.isArray(otlp.headers) ? otlp.headers : {};
  return {
    enabled: Boolean(otlp.enabled ?? false),
    endpoint: typeof otlp.endpoint === "string" ? otlp.endpoint : "",
    tracesEndpoint: typeof otlp.tracesEndpoint === "string" ? otlp.tracesEndpoint : "",
    serviceName:
      typeof otlp.serviceName === "string" && otlp.serviceName.trim()
        ? otlp.serviceName
        : String(def.serviceName ?? "equaxis-agent"),
    flushIntervalMs:
      Number.isInteger(otlp.flushIntervalMs) && otlp.flushIntervalMs >= 200
        ? otlp.flushIntervalMs
        : Number(def.flushIntervalMs ?? 5000),
    maxBatchSize:
      Number.isInteger(otlp.maxBatchSize) && otlp.maxBatchSize >= 1
        ? otlp.maxBatchSize
        : Number(def.maxBatchSize ?? 32),
    timeoutMs:
      Number.isInteger(otlp.timeoutMs) && otlp.timeoutMs >= 200
        ? otlp.timeoutMs
        : Number(def.timeoutMs ?? 5000),
    headerKeys: Object.keys(headers).sort(),
    localContentLink:
      typeof obs.localContentLink === "boolean"
        ? obs.localContentLink
        : typeof defObs.localContentLink === "boolean"
          ? defObs.localContentLink
          : true,
    persistMinLevel: normalizePersistMinLevel(
      obs.persistMinLevel,
      normalizePersistMinLevel(defObs.persistMinLevel, "info")
    ),
    captureLocalLlmIo: normalizeLocalLlmIoMode(
      obs.captureLocalLlmIo,
      normalizeLocalLlmIoMode(defObs.captureLocalLlmIo, "redacted")
    ),
    capturePrompts: Boolean(otlp.capturePrompts ?? def.capturePrompts ?? false),
    captureResponses: Boolean(otlp.captureResponses ?? def.captureResponses ?? false),
    captureTools: Boolean(otlp.captureTools ?? def.captureTools ?? false),
    captureThinking: Boolean(otlp.captureThinking ?? def.captureThinking ?? false),
    maxContentBytes: normalizeMaxContentBytes(
      otlp.maxContentBytes,
      normalizeMaxContentBytes(def.maxContentBytes, DEFAULT_MAX_CONTENT_BYTES)
    )
  };
}

export const MAX_TRANSCRIPT_TEXT_CHARS = 12_000;
export const MAX_TRANSCRIPT_ARGS_CHARS = 4_000;

export function clipTranscriptText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n… (已截断，原始长度 ${trimmed.length} 字符)`;
}

export function normalizeCompareCwd(cwdPath: string): string {
  const resolved = path.resolve(cwdPath).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function normalizeDirCompareKey(dirPath: string): string {
  const resolved = path.resolve(dirPath).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function extractEventProjectCwd(ev: RawTelemetryEvent | undefined): string | undefined {
  if (!ev || typeof ev !== "object") return undefined;
  const data = ev.data && typeof ev.data === "object" ? ev.data : {};
  for (const candidate of [ev.cwd, data.cwd, data.projectCwd, data.workspaceCwd]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

const VALID_TRACE_RUN_STATUSES = new Set<TraceRunStatus>(["ok", "error", "blocked", "aborted"]);

/**
 * 安全检查冻结快照 JSON 的实际归属项目路径（只读、耐受异常类型与损坏文件）。
 */
export function readSnapshotProjectCwdSafe(
  snapshotsDir: string,
  snapshotId: unknown
): { exists: boolean; projectCwd?: string } {
  if (typeof snapshotId !== "string") return { exists: false };
  const sid = snapshotId.trim();
  if (!sid || !SAFE_CASE_ID_RE.test(sid) || sid.includes("..")) {
    return { exists: false };
  }
  const snapPath = path.join(snapshotsDir, `${sid}.json`);
  if (!fs.existsSync(snapPath)) return { exists: false };
  try {
    const raw = JSON.parse(fs.readFileSync(snapPath, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.projectCwd === "string" && raw.projectCwd.trim()) {
      return { exists: true, projectCwd: raw.projectCwd.trim() };
    }
  } catch {
    // catch-ok: 快照解析失败时仍保留 exists=true，由上层按未知来源处理
  }
  return { exists: true };
}

export function resolveCaseOwnerCwd(
  item: Partial<TraceRegressionCase> | null | undefined,
  regressionsDir?: string
): string | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  if (typeof item.projectCwd === "string" && item.projectCwd.trim()) {
    return item.projectCwd.trim();
  }
  if (!regressionsDir) return undefined;
  const snapshotsDir = path.join(regressionsDir, EVAL_SNAPSHOTS_DIR_NAME);
  for (const cand of [item.snapshotId, item.id]) {
    const res = readSnapshotProjectCwdSafe(snapshotsDir, cand);
    if (res.projectCwd) return res.projectCwd;
  }
  return undefined;
}

/**
 * 按 24 个显式白名单字段清洗回归用例索引记录：强制脱敏文本字段，
 * 过滤非法非字符串/非数值属性，并将非法 baselineStatus 安全回落为 "error"。
 */
export function sanitizeRegressionCaseRecord(
  item: TraceRegressionCase | Record<string, unknown>,
  redactText: (raw: string) => string
): TraceRegressionCase {
  const raw = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
  const str = (val: unknown): string => (typeof val === "string" ? val : "");
  const optTrimStr = (val: unknown): string | undefined =>
    typeof val === "string" && val.trim() ? val.trim() : undefined;
  const nonNegInt = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
  const nonNegNum = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;

  const explicitCwd = optTrimStr(raw.projectCwd);
  const safeName = redactText(str(raw.name)).trim().slice(0, 120) || "redacted-case";
  const safePrompt = redactText(str(raw.prompt)).slice(0, 8000);
  const cleanNotes = str(raw.notes).trim();
  const safeNotes = cleanNotes ? redactText(cleanNotes).slice(0, 1000) : undefined;
  const rawFailure = str(raw.failureSummary);
  const safeFailure = rawFailure ? redactText(rawFailure) : undefined;
  const rawBasePrompt = str(raw.baselineUserPrompt);
  const safeBasePrompt = rawBasePrompt ? clipPreviewText(redactText(rawBasePrompt), 480) : undefined;
  const rawBaseReply = str(raw.baselineFinalReply);
  const safeBaseReply = rawBaseReply ? clipPreviewText(redactText(rawBaseReply), 480) : undefined;

  const rawSnapId = typeof raw.snapshotId === "string" ? raw.snapshotId.trim() : "";
  const safeSnapId =
    rawSnapId && SAFE_CASE_ID_RE.test(rawSnapId) && !rawSnapId.includes("..") ? rawSnapId : undefined;
  const baselineStatus: TraceRunStatus =
    typeof raw.baselineStatus === "string" && VALID_TRACE_RUN_STATUSES.has(raw.baselineStatus as TraceRunStatus)
      ? (raw.baselineStatus as TraceRunStatus)
      : "error";
  const baselineModelRaw = optTrimStr(raw.baselineModel);
  const baselineModel = baselineModelRaw ? redactText(baselineModelRaw).trim() : undefined;
  const sourceSessionId = optTrimStr(raw.sourceSessionId);
  const baselineToolSequence = Array.isArray(raw.baselineToolSequence)
    ? raw.baselineToolSequence
        .filter((tool): tool is string => typeof tool === "string" && tool.trim().length > 0)
        .map((tool) => tool.trim())
        .slice(0, 128)
    : [];
  const expectedMaxLatencyMs =
    typeof raw.expectedMaxLatencyMs === "number" && Number.isFinite(raw.expectedMaxLatencyMs) && raw.expectedMaxLatencyMs > 0
      ? Math.round(raw.expectedMaxLatencyMs)
      : undefined;
  const snapshotRedactedCount =
    typeof raw.snapshotRedactedCount === "number" && Number.isFinite(raw.snapshotRedactedCount) && raw.snapshotRedactedCount >= 0
      ? Math.floor(raw.snapshotRedactedCount)
      : undefined;

  return {
    id: str(raw.id).trim(),
    name: safeName,
    sourceTraceId: str(raw.sourceTraceId).trim(),
    ...(sourceSessionId ? { sourceSessionId } : {}),
    ...(explicitCwd ? { projectCwd: explicitCwd } : {}),
    prompt: safePrompt,
    ...(baselineModel ? { baselineModel } : {}),
    baselineStatus,
    baselineToolCalls: nonNegInt(raw.baselineToolCalls),
    baselineToolErrors: nonNegInt(raw.baselineToolErrors),
    baselineDurationMs: nonNegNum(raw.baselineDurationMs),
    baselineCostUsd: nonNegNum(raw.baselineCostUsd),
    baselineToolSequence,
    ...(safeFailure ? { failureSummary: safeFailure } : {}),
    expectedMaxFailures: nonNegInt(raw.expectedMaxFailures),
    ...(expectedMaxLatencyMs !== undefined ? { expectedMaxLatencyMs } : {}),
    ...(safeNotes ? { notes: safeNotes } : {}),
    ...(safeSnapId ? { snapshotId: safeSnapId } : {}),
    ...(typeof raw.hasSnapshot === "boolean" ? { hasSnapshot: raw.hasSnapshot } : {}),
    ...(snapshotRedactedCount !== undefined ? { snapshotRedactedCount } : {}),
    ...(safeBasePrompt ? { baselineUserPrompt: safeBasePrompt } : {}),
    ...(safeBaseReply ? { baselineFinalReply: safeBaseReply } : {}),
    createdAt: str(raw.createdAt),
    updatedAt: str(raw.updatedAt)
  };
}

function isDefaultWorkspaceTelemetryPlaceholder(rootDir: unknown): boolean {
  const rel = String(rootDir ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  return !rel || rel === ".equaxis/runtime/telemetry" || rel === ".pi/runtime/telemetry";
}

function realpathOrResolved(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync.native(abs);
    } catch {
      // catch-ok: realpath 失败时回退 path.resolve
    }
  }
  return abs;
}

/**
 * 综合判定遥测目录是否属于多项目或 Worktree 共享目录（共享目录严禁放行无明确归属来源的数据）。
 */
export function detectSharedTelemetryDirectory(opts: {
  cwd: string;
  telemetryDir: string;
  obsCfg?: Record<string, unknown>;
  linkedCount?: number;
  events: RawTelemetryEvent[];
  regressions: TraceRegressionCase[];
  obsMod: Pick<ObservabilityPkgModule, "resolveGitCommonRoot">;
}): boolean {
  if ((opts.linkedCount ?? 1) > 1) return true;
  const absCwd = path.resolve(opts.cwd);
  const cwdNorm = normalizeCompareCwd(absCwd);
  const cwdCanonical = normalizeCompareCwd(realpathOrResolved(absCwd));
  const gitCommonRoot = opts.obsMod.resolveGitCommonRoot(absCwd);
  const commonNorm = normalizeCompareCwd(realpathOrResolved(gitCommonRoot));
  if (commonNorm !== cwdCanonical) return true;

  const worktreesMetaDir = path.join(gitCommonRoot, ".git", "worktrees");
  if (fs.existsSync(worktreesMetaDir)) {
    try {
      if (fs.readdirSync(worktreesMetaDir).length > 0) return true;
    } catch {
      // catch-ok: .git/worktrees 目录不可读时忽略
    }
  }

  const rawRootDir = opts.obsCfg?.rootDir;
  if (typeof rawRootDir === "string" && rawRootDir.trim() && !isDefaultWorkspaceTelemetryPlaceholder(rawRootDir)) {
    const trimmed = rawRootDir.trim();
    const resolvedRoot =
      path.isAbsolute(trimmed) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(trimmed)
        ? path.resolve(trimmed)
        : path.resolve(absCwd, trimmed);
    const rel = path.relative(realpathOrResolved(absCwd), realpathOrResolved(resolvedRoot));
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return true;
    }
  }

  const isForeignCwd = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    const norm = normalizeCompareCwd(candidate);
    return norm !== cwdNorm && norm !== cwdCanonical;
  };

  for (const ev of opts.events) {
    if (isForeignCwd(extractEventProjectCwd(ev))) return true;
  }
  for (const reg of opts.regressions) {
    if (isForeignCwd(resolveCaseOwnerCwd(reg, opts.telemetryDir))) return true;
  }

  const snapshotsDir = path.join(opts.telemetryDir, EVAL_SNAPSHOTS_DIR_NAME);
  if (fs.existsSync(snapshotsDir)) {
    try {
      for (const name of fs.readdirSync(snapshotsDir)) {
        if (!name.endsWith(".json")) continue;
        const snapInfo = readSnapshotProjectCwdSafe(snapshotsDir, name.slice(0, -".json".length));
        if (isForeignCwd(snapInfo.projectCwd)) return true;
      }
    } catch {
      // catch-ok: eval-snapshots 目录扫描失败时忽略
    }
  }
  return false;
}

/**
 * 过滤回归列表返回集合：共享目录严格仅保留明确归属于当前项目的记录；单项目私有目录兼容保留无来源历史记录。
 */
export function filterOwnedRegressionCases(
  cases: TraceRegressionCase[],
  regressionsDir: string,
  isSharedDir: boolean,
  targetCwdNorm: string
): TraceRegressionCase[] {
  return cases.filter((item) => {
    const ownerCwd = resolveCaseOwnerCwd(item, regressionsDir);
    if (isSharedDir) return Boolean(ownerCwd && normalizeCompareCwd(ownerCwd) === targetCwdNorm);
    return !ownerCwd || normalizeCompareCwd(ownerCwd) === targetCwdNorm;
  });
}

export function buildSpansFromTraceRun(
  run: TraceRunSummary,
  obsMod: ObservabilityPkgModule,
  opts?: {
    transcript?: TraceTranscriptResult | null;
    contentCapture?: OtlpContentCaptureConfig;
  }
): Array<Record<string, unknown>> {
  const validTraceId = obsMod.isValidTraceId(run.traceId) ? run.traceId : obsMod.generateTraceId();
  const rootSpanId = obsMod.generateSpanId();
  const traceStartMs = parseTimestampMs(run.startedAt) || Date.now();
  const traceEndMs = Math.max(traceStartMs, parseTimestampMs(run.endedAt) || traceStartMs + run.durationMs);

  const capture = opts?.contentCapture;
  const transcript = opts?.transcript?.found ? opts.transcript : null;
  const anyCapture = Boolean(
    capture &&
      (capture.capturePrompts || capture.captureResponses || capture.captureTools || capture.captureThinking)
  );

  const rootContentAttrs: Record<string, unknown> = {};
  if (anyCapture && capture && transcript) {
    if (capture.capturePrompts && transcript.userPrompt) {
      rootContentAttrs["gen_ai.input.messages"] = JSON.stringify([
        { role: "user", content: transcript.userPrompt }
      ]);
    }
    if (capture.captureResponses && transcript.finalReply) {
      rootContentAttrs["gen_ai.output.messages"] = JSON.stringify([
        { role: "assistant", content: transcript.finalReply }
      ]);
    }
  }

  const spans: Array<Record<string, unknown>> = [
    {
      traceId: validTraceId,
      spanId: rootSpanId,
      name: "equaxis.task",
      kind: "SERVER",
      source: "observability-center",
      sessionId: run.sessionId ?? "",
      startedAtMs: traceStartMs,
      endedAtMs: traceEndMs,
      status: run.status === "ok" ? "ok" : run.status === "blocked" ? "blocked" : "error",
      statusMessage: run.failureSummary ?? "",
      attributes: {
        ...(run.provider ? { provider: run.provider } : {}),
        ...(run.model ? { model: run.model } : {}),
        costUsd: run.costUsd,
        usage: run.usage,
        "equaxis.trace.tool_calls": run.toolCalls,
        "equaxis.trace.tool_errors": run.toolErrors,
        ...rootContentAttrs
      }
    }
  ];

  const turnOutputs = transcript?.turnOutputs ?? [];
  const turnByEntryId = new Map<string, TraceTranscriptTurnOutput>();
  const turnByIndex = new Map<number, TraceTranscriptTurnOutput>();
  for (const item of turnOutputs) {
    if (item.entryId) turnByEntryId.set(item.entryId, item);
    turnByIndex.set(item.turnIndex, item);
  }
  const llmSeqByEvent = new Map<string, number>();

  for (const step of run.steps) {
    if (
      step.kind !== "tool" &&
      step.kind !== "llm" &&
      !step.isError &&
      !step.isBlocked &&
      step.event !== "prefix_stability"
    ) {
      continue;
    }
    const endMs = parseTimestampMs(step.timestamp) || traceEndMs;
    const durMs = step.durationMs ?? 0;
    const startMs = Math.max(0, endMs - durMs);
    const spanId = obsMod.isValidSpanId(step.spanId) ? step.spanId! : obsMod.generateSpanId();
    const parentSpanId = obsMod.isValidSpanId(step.parentSpanId) ? step.parentSpanId! : rootSpanId;

    const stepContentAttrs: Record<string, unknown> = {};
    if (anyCapture && capture && transcript) {
      if (step.kind === "llm") {
        // 按事件类型（provider_response / turn_end 等）分别计数，避免同一轮多条 LLM 事件共用序号导致跨轮错位
        const eventKey = step.event || "llm";
        const eventSeq = llmSeqByEvent.get(eventKey) ?? 0;
        const matchedTurn =
          (step.messageEntryId ? turnByEntryId.get(step.messageEntryId) : undefined) ??
          (typeof step.turnIndex === "number" ? turnByIndex.get(step.turnIndex) : undefined) ??
          turnOutputs[eventSeq];
        llmSeqByEvent.set(eventKey, eventSeq + 1);
        if (matchedTurn) {
          if (capture.capturePrompts && matchedTurn.turnIndex === 0 && transcript.userPrompt) {
            stepContentAttrs["gen_ai.input.messages"] = JSON.stringify([
              { role: "user", content: transcript.userPrompt }
            ]);
          }
          if (capture.captureResponses && matchedTurn.text) {
            stepContentAttrs["gen_ai.output.messages"] = JSON.stringify([
              { role: "assistant", content: matchedTurn.text }
            ]);
          }
          if (capture.captureThinking && matchedTurn.thinking) {
            stepContentAttrs["gen_ai.output.reasoning"] = matchedTurn.thinking;
          }
        }
      } else if (step.kind === "tool" && step.toolCallId && capture.captureTools) {
        const io = transcript.toolIoByCallId[step.toolCallId];
        if (io?.argumentsText) {
          stepContentAttrs["gen_ai.tool.call.arguments"] = io.argumentsText;
        }
        if (io?.resultText !== undefined) {
          stepContentAttrs["gen_ai.tool.call.result"] = io.resultText;
        }
      }
    }

    spans.push({
      traceId: validTraceId,
      spanId,
      parentSpanId,
      name: step.toolName ? `tool.${step.toolName}` : `${step.kind}.${step.event}`,
      kind: step.kind === "llm" ? "CLIENT" : "INTERNAL",
      source: step.source,
      sessionId: run.sessionId ?? "",
      startedAtMs: startMs,
      endedAtMs: endMs,
      status: step.isBlocked ? "blocked" : step.isError ? "error" : "ok",
      statusMessage: step.reason ?? "",
      attributes: {
        ...(step.provider ? { provider: step.provider } : {}),
        ...(step.model ? { model: step.model } : {}),
        ...(step.toolName ? { toolName: step.toolName } : {}),
        ...(step.toolCallId ? { toolCallId: step.toolCallId } : {}),
        ...(step.risk ? { risk: step.risk } : {}),
        ...(step.capability ? { capability: step.capability } : {}),
        ...(step.httpStatus !== undefined ? { "http.response.status_code": step.httpStatus } : {}),
        ...(step.queueWaitMs !== null ? { "equaxis.tool.queue_wait_ms": step.queueWaitMs } : {}),
        ...(step.execDurationMs !== null ? { "equaxis.tool.exec_duration_ms": step.execDurationMs } : {}),
        ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
        ...(step.stableRatio !== undefined && step.stableRatio !== null
          ? { "equaxis.prefix.stable_ratio": step.stableRatio }
          : {}),
        event: step.event,
        ...stepContentAttrs
      }
    });
  }

  return spans;
}
