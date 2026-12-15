/**
 * 观测与记忆中心（Trace 回归、Span 时间线、OTel/OTLP 适配与回归用例）协议类型。
 */

import type { PermissionMode } from "./governance.js";

export type ObservabilitySection = "traces" | "otel" | "memory" | "harness";

export type ObservabilityPersistMinLevel = "debug" | "info" | "warn" | "error";

export type LocalLlmIoMode = "off" | "redacted" | "raw";

export type TraceRunStatus = "ok" | "error" | "blocked" | "aborted";

export interface TraceTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}

export interface TraceToolMetricsRow {
  toolName: string;
  calls: number;
  errors: number;
  avgLatencyMs: number;
}

export interface TraceStepItem {
  id: string;
  seq: number;
  timestamp: string;
  event: string;
  source: string;
  kind: string;
  level: string;
  status: string;
  isError: boolean;
  isBlocked: boolean;
  spanId?: string;
  parentSpanId?: string;
  depth: number;
  durationMs: number | null;
  queueWaitMs: number | null;
  execDurationMs: number | null;
  toolName?: string;
  toolCallId?: string;
  provider?: string;
  model?: string;
  httpStatus?: number;
  risk?: string;
  capability?: string;
  reason?: string;
  turnIndex?: number;
  costUsd?: number;
  stableRatio?: number | null;
  messageEntryId?: string;
  toolResultEntryIds?: string[];
  systemPromptSha?: string;
  llmPayloadRecordId?: string;
  compactionEntryId?: string;
  firstKeptEntryId?: string;
  dataPreview?: string;
}

export interface TraceRunSummary {
  /** 单次任务运行稳定标识（基于首事件不可变锚点与内容指纹，在首事件保留的前提下不随后续事件追加或无关轮次增删转移） */
  runId?: string;
  /** 兼容早期锚点规则生成的别名（用于历史书签在无冲突时精确回查） */
  legacyRunIds?: string[];
  /** 同一 traceId 拆分出多轮任务时的展示顺序号（1-based，仅辅助展示，禁止用于 ID 查询） */
  runIndex?: number;
  /** 同一 traceId 在截断前是否已存在多轮运行（防止返回窗口截断至单条后裸 traceId 误命中） */
  hasSiblingRuns?: boolean;
  traceId: string;
  sessionId?: string;
  /** 跨项目汇总视图中标识该 Trace 所属项目路径与名称 */
  projectCwd?: string;
  projectName?: string;
  objective: string;
  provider?: string;
  model?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: TraceRunStatus;
  eventCount: number;
  turnCount: number;
  llmCalls: number;
  toolCalls: number;
  toolErrors: number;
  blockedCalls: number;
  slowToolCalls: number;
  maxToolLatencyMs: number | null;
  avgToolLatencyMs: number | null;
  p95ToolLatencyMs: number | null;
  costUsd: number;
  usage: TraceTokenUsage;
  prefixAvgRatio: number | null;
  toolSequence: string[];
  /** 该次运行在本地会话 JSONL 中关联的精确 entryId 指针列表（由 turn_end / session_compact 锚定） */
  entryIds?: string[];
  failureSummary?: string;
  steps: TraceStepItem[];
}

export interface TracePathStepDiff {
  index: number;
  baselineTool: string | null;
  candidateTool: string | null;
  baselineStatus?: string;
  candidateStatus?: string;
  changed: boolean;
}

export interface TraceDiffSummary {
  baselineTraceId: string;
  candidateTraceId: string;
  baselineModel?: string;
  candidateModel?: string;
  baselineStatus: TraceRunStatus;
  candidateStatus: TraceRunStatus;
  successRateBaseline: number | null;
  successRateCandidate: number | null;
  successRateDelta: number | null;
  toolCallsDelta: number;
  toolErrorsDelta: number;
  blockedCallsDelta: number;
  durationMsDelta: number;
  costUsdDelta: number;
  totalTokensDelta: number;
  cacheReadTokensDelta: number;
  prefixRatioDelta: number | null;
  pathIdentical: boolean;
  pathSteps: TracePathStepDiff[];
}

export interface TraceRegressionCase {
  id: string;
  name: string;
  sourceTraceId: string;
  sourceSessionId?: string;
  projectCwd?: string;
  prompt: string;
  baselineModel?: string;
  baselineStatus: TraceRunStatus;
  baselineToolCalls: number;
  baselineToolErrors: number;
  baselineDurationMs: number;
  baselineCostUsd: number;
  baselineToolSequence: string[];
  failureSummary?: string;
  expectedMaxFailures: number;
  expectedMaxLatencyMs?: number;
  notes?: string;
  snapshotId?: string;
  hasSnapshot?: boolean;
  snapshotRedactedCount?: number;
  baselineUserPrompt?: string;
  baselineFinalReply?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TraceRegressionSnapshot {
  version: number;
  caseId: string;
  sourceTraceId: string;
  sourceRunId?: string;
  sourceSessionId?: string;
  projectCwd?: string;
  capturedAt: string;
  redactedCount: number;
  redactionByRule?: Record<string, number>;
  matchMode?: "pointer" | "tree-window" | "memory-transcript" | "llm-payload";
  userPrompt?: string;
  finalReply?: string;
  messages: TraceTranscriptMessage[];
  toolIoByCallId: Record<
    string,
    { argumentsText?: string; resultText?: string; isError?: boolean }
  >;
  turnOutputs?: TraceTranscriptTurnOutput[];
}

export interface OtlpSignalStatus {
  enabled: boolean;
  endpointOrigin?: string;
  configuredUrl?: string;
}

export interface OtlpEditableConfig {
  enabled: boolean;
  endpoint: string;
  tracesEndpoint: string;
  serviceName: string;
  flushIntervalMs: number;
  maxBatchSize: number;
  timeoutMs: number;
  headerKeys: string[];
  localContentLink: boolean;
  persistMinLevel: ObservabilityPersistMinLevel;
  captureLocalLlmIo: LocalLlmIoMode;
  capturePrompts: boolean;
  captureResponses: boolean;
  captureTools: boolean;
  captureThinking: boolean;
  maxContentBytes: number;
}

export interface OtlpConfigSnapshot {
  active: boolean;
  validUrl: boolean;
  configSource: "env" | "project" | "global" | "default";
  envOverrideActive: boolean;
  envSignals: string[];
  serviceName: string;
  serviceVersion: string;
  redactionMode: string;
  storage: string;
  telemetryFile: string;
  localContentLink: boolean;
  persistMinLevel: ObservabilityPersistMinLevel;
  captureLocalLlmIo: LocalLlmIoMode;
  capturePrompts: boolean;
  captureResponses: boolean;
  captureTools: boolean;
  captureThinking: boolean;
  maxContentBytes: number;
  traces: OtlpSignalStatus;
  metrics: OtlpSignalStatus;
  logs: OtlpSignalStatus;
  flushIntervalMs: number;
  maxBatchSize: number;
  timeoutMs: number;
  /** 仅返回 Header 名称列表（绝不明文回传密钥值） */
  headerKeys: string[];
  globalConfigPath: string;
  projectConfigPath: string;
  globalEditable: OtlpEditableConfig;
  projectEditable: OtlpEditableConfig;
}

export interface OtlpConfigSaveInput {
  cwd: string;
  scope: "global" | "project";
  enabled: boolean;
  endpoint: string;
  tracesEndpoint?: string;
  serviceName: string;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  timeoutMs?: number;
  /** 本机是否联查本地会话原文（默认 true） */
  localContentLink?: boolean;
  /** 本机遥测采集粒度（默认 "info"） */
  persistMinLevel?: ObservabilityPersistMinLevel;
  /** 本机每轮模型完整输入输出采集模式（默认 "redacted"，仅写本机不外发） */
  captureLocalLlmIo?: LocalLlmIoMode;
  /** OTLP 远端导出四维独立开关（默认全 false） */
  capturePrompts?: boolean;
  captureResponses?: boolean;
  captureTools?: boolean;
  captureThinking?: boolean;
  /** 远端单字段截断字节上限（默认 16384，范围 512..65536） */
  maxContentBytes?: number;
  /** 新增或更新的 Header 键值对（与已有保留项合并） */
  upsertHeaders?: Record<string, string>;
  /** 需要删除的 Header 键名 */
  removeHeaderKeys?: string[];
}

export interface OtlpExportActionInput {
  cwd: string;
  mode: "preview" | "test" | "push";
  traceId?: string;
}

export interface OtlpExportActionResult {
  ok: boolean;
  mode: "preview" | "test" | "push";
  active: boolean;
  tracesUrl?: string;
  spanCount: number;
  exported: number;
  durationMs: number;
  redactionStats?: {
    total: number;
    stripped: number;
  };
  payloadPreview?: string;
  error?: string;
}

export interface ObservabilityTracesResult {
  cwd: string;
  telemetryFile: string;
  exists: boolean;
  sizeBytes: number;
  totalEvents: number;
  /** 本次汇总覆盖的项目数（单项目模式为 1，全部项目模式为实际有遥测或已扫描的项目数） */
  projectCount?: number;
  metrics: {
    totalEvents: number;
    errorCount: number;
    blockedCount: number;
    toolCalls: number;
    toolErrors: number;
    toolSuccessRate: number | null;
    avgToolLatencyMs: number | null;
    p95ToolLatencyMs: number | null;
    llmCalls: number;
    costUsd: number;
    usage: TraceTokenUsage;
    prefixStability: {
      samples: number;
      avgRatio: number | null;
      minRatio: number | null;
      lastRatio: number | null;
    };
    byTool: TraceToolMetricsRow[];
  };
  otlp: {
    active: boolean;
    serviceName: string;
    tracesOrigin?: string;
    metricsOrigin?: string;
    logsOrigin?: string;
    redactionMode: string;
    envOverrideActive: boolean;
  };
  traces: TraceRunSummary[];
  regressions: TraceRegressionCase[];
  generatedAt: string;
}

export interface TraceReplayInput {
  cwd: string;
  baselineTraceId?: string;
  prompt: string;
  provider?: string;
  model?: string;
  permissionMode?: PermissionMode;
  timeoutMs?: number;
}

export interface TraceReplayResult {
  ok: boolean;
  sessionId: string;
  sessionPath?: string;
  baselineTraceId?: string;
  newTraceId?: string;
  durationMs: number;
  costUsd: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  newTrace?: TraceRunSummary;
  diff?: TraceDiffSummary;
  error?: string;
}

export interface TraceRegressionSaveInput {
  cwd: string;
  traceId: string;
  name: string;
  prompt: string;
  expectedMaxFailures?: number;
  expectedMaxLatencyMs?: number;
  notes?: string;
}

export interface TraceTranscriptInput {
  cwd: string;
  sessionId: string;
  startedAt?: string;
  endedAt?: string;
  objective?: string;
  entryIds?: string[];
}

export interface TraceTranscriptTurnOutput {
  turnIndex: number;
  timestamp: string;
  entryId?: string;
  thinking?: string;
  text?: string;
  model?: string;
  toolCallIds: string[];
}

export interface TraceTranscriptToolCall {
  id: string;
  name: string;
  argumentsText: string;
  resultText?: string;
  isError?: boolean;
}

export interface TraceTranscriptMessage {
  id: string;
  role: "user" | "assistant" | "toolResult";
  timestamp: string;
  text?: string;
  thinking?: string;
  toolCalls?: TraceTranscriptToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  model?: string;
}

export interface TraceTranscriptResult {
  found: boolean;
  disabledByPolicy?: boolean;
  sessionId: string;
  source?: "session" | "memory-transcript" | "llm-payload";
  matchMode?: "pointer" | "tree-window" | "memory-transcript" | "llm-payload";
  userPrompt?: string;
  finalReply?: string;
  messages: TraceTranscriptMessage[];
  turnOutputs?: TraceTranscriptTurnOutput[];
  /** 按 toolCallId 索引的工具入参/输出摘要，供 Span 时间线内联展示 */
  toolIoByCallId: Record<
    string,
    { argumentsText?: string; resultText?: string; isError?: boolean }
  >;
}

export interface TraceLlmPayloadToolCall {
  id?: string;
  name: string;
  argumentsText: string;
}

export interface TraceLlmPayloadToolResult {
  toolCallId?: string;
  toolName?: string;
  text?: string;
  isError?: boolean;
}

export interface TraceLlmPayloadMessage {
  index: number;
  role: string;
  text?: string;
  thinking?: string;
  toolCalls?: TraceLlmPayloadToolCall[];
  toolCallId?: string;
  toolName?: string;
  rawChars: number;
}

export interface TraceLlmSystemPromptRef {
  sha256: string;
  chars: number;
  text: string;
  redactedCount: number;
  mode?: LocalLlmIoMode;
  timestamp?: string;
}

export interface TraceLlmExchangeOutput {
  thinking?: string;
  text?: string;
  toolCalls?: TraceLlmPayloadToolCall[];
  toolResults?: TraceLlmPayloadToolResult[];
  usage?: Partial<TraceTokenUsage> & Record<string, unknown>;
  error?: string;
}

export interface TraceLlmExchange {
  recordId: string;
  sessionId?: string;
  spanId?: string;
  turnIndex?: number;
  timestamp: string;
  provider?: string;
  model?: string;
  mode: LocalLlmIoMode;
  durationMs?: number;
  httpStatus?: number;
  stopReason?: string;
  systemPromptSha?: string;
  systemPromptChars: number;
  messageCount: number;
  /** 相对于上一轮请求的新增输入消息起始下标（便于 UI 一键切「仅看本轮新增 / 完整上下文」） */
  newMessageStartIndex: number;
  totalChars: number;
  toolCount: number;
  toolNames: string[];
  params?: Record<string, unknown>;
  inputMessages: TraceLlmPayloadMessage[];
  output?: TraceLlmExchangeOutput;
  redactedCount: number;
}

export interface TraceLlmPayloadsInput {
  cwd: string;
  traceId: string;
  sessionId?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface TraceLlmPayloadsResult {
  found: boolean;
  disabledByPolicy?: boolean;
  traceId: string;
  mode?: LocalLlmIoMode;
  systemPrompts: Record<string, TraceLlmSystemPromptRef>;
  exchanges: TraceLlmExchange[];
}

export type TraceAnalysisSeverity = "critical" | "warn" | "info";
export type TraceAnalysisCategory =
  | "error"
  | "loop"
  | "latency"
  | "cost"
  | "prefix"
  | "context"
  | "quality";

export interface TraceAnalysisFinding {
  id: string;
  severity: TraceAnalysisSeverity;
  category: TraceAnalysisCategory;
  title: string;
  detail: string;
  suggestion: string;
  stepIds?: string[];
}

export interface TraceAnalysisInput {
  cwd: string;
  traceId: string;
  deepAi?: boolean;
  provider?: string;
  model?: string;
}

export interface TraceAnalysisResult {
  traceId: string;
  runId: string;
  healthScore: number;
  grade: "healthy" | "degraded" | "failed";
  summary: string;
  breakdown: {
    totalDurationMs: number;
    llmDurationMs: number;
    toolDurationMs: number;
    overheadDurationMs: number;
    totalTokens: number;
    cacheHitRate: number | null;
    costUsd: number;
  };
  findings: TraceAnalysisFinding[];
  aiDiagnosis?: {
    ok: boolean;
    model?: string;
    content?: string;
    durationMs: number;
    redactedCount: number;
    error?: string;
  };
  generatedAt: string;
}
