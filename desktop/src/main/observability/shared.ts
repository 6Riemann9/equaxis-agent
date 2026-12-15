import fs from "node:fs";
import path from "node:path";
import type {
  LocalLlmIoMode,
  ObservabilityPersistMinLevel,
  OtlpEditableConfig,
  PermissionMode,
  TraceRegressionCase,
  TraceTokenUsage,
  TraceToolMetricsRow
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
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as { cases?: unknown };
    if (!Array.isArray(raw?.cases)) return [];
    return raw.cases.filter(
      (item): item is TraceRegressionCase =>
        Boolean(item && typeof item === "object" && typeof (item as TraceRegressionCase).id === "string")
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
