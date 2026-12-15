/**
 * Equaxis 可观测性主进程服务门面：按职责拆分为 shared、聚合、Transcript、Payload、OTLP/回放与智能诊断子模块。
 */
export type { RawTelemetryEvent, ObservabilityServiceContext } from "./observability/shared.js";
export { aggregateTracesFromEvents, computeTraceDiff, findTraceRunById } from "./observability/trace-aggregation.js";
export {
  listObservabilityTraces,
  saveTraceRegressionCase,
  deleteTraceRegressionCase,
  getTraceRegressionSnapshot,
  getOtlpConfigSnapshot,
  saveOtlpConfig,
  exportOtlpTraces,
  replayTraceTask
} from "./observability/traces-and-otlp.js";
export { extractTraceTranscriptFromEntries, getTraceTranscript } from "./observability/transcript.js";
export { computeNewMessageStartIndex, getTraceLlmPayloads } from "./observability/llm-payloads.js";
export { analyzeTraceLocally } from "./observability/trace-analysis.js";
export { analyzeObservabilityTrace } from "./observability/deep-diagnosis.js";
