import type {
  TraceAnalysisFinding,
  TraceAnalysisResult,
  TraceLlmExchange,
  TraceLlmPayloadsResult,
  TraceRunSummary,
  TraceStepItem,
  TraceTranscriptResult,
  TraceTranscriptToolCall,
  TraceTranscriptTurnOutput
} from "../../shared/protocol.js";
import {
  SLOW_TOOL_MS,
  SLOW_LLM_MS,
  TURN_TOOL_START_EVENTS,
  TURN_TOOL_END_EVENTS,
  parseTimestampMs
} from "./shared.js";
import {
  firstNonEmptyLineClipped,
  formatDurationCompact,
  isHumanOrCoordWaitTool,
  isInteractiveExploreTool,
  extractToolDedupSignature,
  extractStepRawArguments,
  isEmptyObjectArgs,
  detectLeakedToolXmlSnippets,
  describeThinkingRequestParam,
  extractExchangeReasoningTokens
} from "./trace-analysis-helpers.js";

/**
 * 纯函数执行零成本本地 Trace 规则诊断（耗时/缓存拆解、错误聚类、循环检测、慢调用瓶颈、Prefix 骤降、拦截中止、成本提示、伪工具 XML 泄露、思考通道缺失与潜在语义假绿检测）。
 */
export function analyzeTraceLocally(
  trace: TraceRunSummary,
  transcript?: TraceTranscriptResult | null,
  payloads?: TraceLlmPayloadsResult | TraceLlmExchange[] | null
): TraceAnalysisResult {
  const effectiveTranscript = transcript?.found ? transcript : null;
  const exchanges: TraceLlmExchange[] = Array.isArray(payloads)
    ? payloads
    : payloads?.found && Array.isArray(payloads.exchanges)
      ? payloads.exchanges
      : [];

  // 1. 去重汇总工具执行步与 LLM 响应步，按轮次精确计算 TTFT + 流式吐字耗时拆解
  interface DedupToolStep {
    order: number;
    step: TraceStepItem;
    toolName: string;
    durationMs: number;
    queueWaitMs: number;
    isError: boolean;
    priority: number;
  }

  const toolByCallId = new Map<string, DedupToolStep>();
  const anonToolSteps: DedupToolStep[] = [];
  const toolRawArgsByCallId = new Map<string, string>();
  const seenLlmSpanIds = new Set<string>();
  let ttftSum = 0;
  let computedStreamingLlmMs = 0;
  let turnEndFallbackLlmMs = 0;
  const slowLlmSteps: TraceStepItem[] = [];
  const blockedSteps: TraceStepItem[] = [];
  const abortSteps: TraceStepItem[] = [];
  const prefixDropSteps: TraceStepItem[] = [];
  const compactionSteps: TraceStepItem[] = [];
  const loopStopSteps: TraceStepItem[] = [];
  const nonToolErrorSteps: TraceStepItem[] = [];
  let minPrefixRatio = Number.POSITIVE_INFINITY;

  // 按轮次记录步骤 ID 与报错状态，便于诊断项精准锚定时间线节点
  const turnStepIdsByIndex = new Map<number, string[]>();
  const turnHasStepErrorByIndex = new Map<number, boolean>();
  const stepIdBySpanId = new Map<string, string>();
  const stepIdByPayloadRecordId = new Map<string, string>();
  const recordTurnStep = (turnIdx: number, stepId: string) => {
    let list = turnStepIdsByIndex.get(turnIdx);
    if (!list) {
      list = [];
      turnStepIdsByIndex.set(turnIdx, list);
    }
    if (!list.includes(stepId)) list.push(stepId);
  };

  if (effectiveTranscript) {
    for (const [callId, io] of Object.entries(effectiveTranscript.toolIoByCallId ?? {})) {
      if (typeof io?.argumentsText === "string" && io.argumentsText.trim()) {
        toolRawArgsByCallId.set(callId, io.argumentsText);
      }
    }
  }
  for (const ex of exchanges) {
    for (const tc of ex.output?.toolCalls ?? []) {
      if (tc.id && !toolRawArgsByCallId.has(tc.id) && typeof tc.argumentsText === "string" && tc.argumentsText.trim()) {
        toolRawArgsByCallId.set(tc.id, tc.argumentsText);
      }
    }
  }

  // 每轮 LLM 流式窗口状态机：turn_start(或 provider_response - ttft) → 首个工具时间戳(或 turn_end)
  let turnActive = false;
  let turnStartMs = 0;
  let turnProviderReqStartMs = 0;
  let turnLastProviderRespMs = 0;
  let turnTtftMs = 0;
  let turnExplicitToolStartMs = 0;
  let turnFallbackToolStartMs = 0;
  let turnEndMs = 0;
  let turnLastTsMs = 0;
  let activeTurnIndex = -1;
  let nextSyntheticTurnIndex = 0;

  const resetTurnWindow = () => {
    turnActive = false;
    turnStartMs = 0;
    turnProviderReqStartMs = 0;
    turnLastProviderRespMs = 0;
    turnTtftMs = 0;
    turnExplicitToolStartMs = 0;
    turnFallbackToolStartMs = 0;
    turnEndMs = 0;
    turnLastTsMs = 0;
  };

  const flushTurnWindow = () => {
    if (!turnActive) return;
    const llmStartMs =
      turnStartMs > 0 && turnProviderReqStartMs > 0
        ? Math.max(turnStartMs, turnProviderReqStartMs)
        : turnStartMs > 0
          ? turnStartMs
          : turnProviderReqStartMs;
    const firstToolMs =
      turnExplicitToolStartMs > 0 ? turnExplicitToolStartMs : turnFallbackToolStartMs;
    const llmEndMs =
      firstToolMs > 0
        ? firstToolMs
        : turnEndMs > 0
          ? turnEndMs
          : turnLastProviderRespMs > 0
            ? turnLastProviderRespMs
            : turnLastTsMs;
    if (llmStartMs > 0 && llmEndMs >= llmStartMs) {
      computedStreamingLlmMs += Math.max(turnTtftMs, llmEndMs - llmStartMs);
    } else if (turnTtftMs > 0) {
      computedStreamingLlmMs += turnTtftMs;
    }
    resetTurnWindow();
  };

  let orderCounter = 0;
  for (const step of trace.steps) {
    const tsMs = parseTimestampMs(step.timestamp);
    if (step.spanId && !stepIdBySpanId.has(step.spanId)) {
      stepIdBySpanId.set(step.spanId, step.id);
    }
    if (step.llmPayloadRecordId && !stepIdByPayloadRecordId.has(step.llmPayloadRecordId)) {
      stepIdByPayloadRecordId.set(step.llmPayloadRecordId, step.id);
    }

    if (step.toolCallId && !toolRawArgsByCallId.has(step.toolCallId)) {
      const rawArgs = extractStepRawArguments(step);
      if (rawArgs) toolRawArgsByCallId.set(step.toolCallId, rawArgs);
    }
    if (step.isBlocked) blockedSteps.push(step);
    if (step.event === "abort_requested" || step.status === "aborted") abortSteps.push(step);
    if (step.event === "loop_stop_triggered") loopStopSteps.push(step);
    if (step.event === "session_compact" || Boolean(step.compactionEntryId)) compactionSteps.push(step);

    if (step.event === "prefix_stability" || step.kind === "prefix") {
      if (typeof step.stableRatio === "number" && Number.isFinite(step.stableRatio)) {
        if (step.stableRatio < minPrefixRatio) minPrefixRatio = step.stableRatio;
        if (step.stableRatio < 0.85) prefixDropSteps.push(step);
      }
    }

    if (step.event === "turn_start") {
      flushTurnWindow();
      turnActive = true;
      turnStartMs = tsMs;
      turnLastTsMs = tsMs;
      activeTurnIndex =
        typeof step.turnIndex === "number" && Number.isFinite(step.turnIndex)
          ? Math.round(step.turnIndex)
          : nextSyntheticTurnIndex;
      nextSyntheticTurnIndex = Math.max(nextSyntheticTurnIndex, activeTurnIndex + 1);
      recordTurnStep(activeTurnIndex, step.id);
    } else if (
      step.event === "provider_response" ||
      step.event === "after_provider_response" ||
      step.event === "llm_response"
    ) {
      const spanKey = step.spanId?.trim();
      if (!spanKey || !seenLlmSpanIds.has(spanKey)) {
        if (spanKey) seenLlmSpanIds.add(spanKey);
        const ttft = typeof step.durationMs === "number" && step.durationMs > 0 ? step.durationMs : 0;
        if (ttft > 0) {
          ttftSum += ttft;
          if (ttft >= SLOW_LLM_MS) slowLlmSteps.push(step);
        }
        // 兼容历史无 turn_start 的日志：首个 provider_response 开启隐式轮次，工具后再次响应则切入下一轮
        if (!turnActive) {
          turnActive = true;
          activeTurnIndex = nextSyntheticTurnIndex;
          nextSyntheticTurnIndex += 1;
        } else if (turnStartMs === 0 && (turnExplicitToolStartMs > 0 || turnFallbackToolStartMs > 0)) {
          flushTurnWindow();
          turnActive = true;
          activeTurnIndex = nextSyntheticTurnIndex;
          nextSyntheticTurnIndex += 1;
        }
        turnTtftMs += ttft;
        if (tsMs > 0) {
          if (ttft > 0 && turnProviderReqStartMs === 0) {
            turnProviderReqStartMs = Math.max(0, tsMs - ttft);
          }
          if (tsMs > turnLastProviderRespMs) turnLastProviderRespMs = tsMs;
          if (tsMs > turnLastTsMs) turnLastTsMs = tsMs;
        }
        if (activeTurnIndex >= 0) recordTurnStep(activeTurnIndex, step.id);
      }
    } else if (step.event === "turn_end") {
      const resolvedTurnIdx =
        typeof step.turnIndex === "number" && Number.isFinite(step.turnIndex)
          ? Math.round(step.turnIndex)
          : activeTurnIndex;
      if (resolvedTurnIdx >= 0) recordTurnStep(resolvedTurnIdx, step.id);
      if (turnActive) {
        if (tsMs > 0) {
          turnEndMs = tsMs;
          if (tsMs > turnLastTsMs) turnLastTsMs = tsMs;
        }
        flushTurnWindow();
      }
      if (typeof step.durationMs === "number" && step.durationMs > 0) {
        turnEndFallbackLlmMs += step.durationMs;
        if (step.durationMs >= SLOW_LLM_MS && seenLlmSpanIds.size === 0) {
          slowLlmSteps.push(step);
        }
      }
    } else if (turnActive && tsMs > 0) {
      if (tsMs > turnLastTsMs) turnLastTsMs = tsMs;
      if (TURN_TOOL_START_EVENTS.has(step.event)) {
        if (turnExplicitToolStartMs === 0 || tsMs < turnExplicitToolStartMs) {
          turnExplicitToolStartMs = tsMs;
        }
      } else if (TURN_TOOL_END_EVENTS.has(step.event)) {
        let candidateStartMs = tsMs;
        if (
          step.event === "tool_result" ||
          step.event === "tool_exec_end" ||
          step.event === "tool_execution_end"
        ) {
          const toolDur = Math.max(0, step.execDurationMs ?? step.durationMs ?? 0);
          const floorMs = turnLastProviderRespMs > 0 ? turnLastProviderRespMs : turnStartMs;
          candidateStartMs =
            floorMs > 0 ? Math.max(floorMs, tsMs - toolDur) : Math.max(0, tsMs - toolDur);
        }
        if (candidateStartMs > 0 && (turnFallbackToolStartMs === 0 || candidateStartMs < turnFallbackToolStartMs)) {
          turnFallbackToolStartMs = candidateStartMs;
        }
      }
    }

    if (activeTurnIndex >= 0 && step.isError && !step.isBlocked) {
      turnHasStepErrorByIndex.set(activeTurnIndex, true);
    }

    const isToolCompletion =
      step.event === "tool_result" ||
      (step.kind === "tool" && (step.event === "tool_execution_end" || step.event === "tool_exec_end"));

    if (isToolCompletion) {
      orderCounter += 1;
      const toolName = step.toolName || "unknown";
      const priority = step.event === "tool_result" ? 2 : 1;
      const dur = Math.max(0, step.execDurationMs ?? step.durationMs ?? 0);
      const qWait = Math.max(0, step.queueWaitMs ?? 0);
      if (step.toolCallId) {
        const prev = toolByCallId.get(step.toolCallId);
        if (!prev || priority >= prev.priority) {
          toolByCallId.set(step.toolCallId, {
            order: prev?.order ?? orderCounter,
            step,
            toolName,
            durationMs: dur || prev?.durationMs || 0,
            queueWaitMs: qWait || prev?.queueWaitMs || 0,
            isError: step.isError,
            priority
          });
        }
      } else {
        anonToolSteps.push({
          order: orderCounter,
          step,
          toolName,
          durationMs: dur,
          queueWaitMs: qWait,
          isError: step.isError,
          priority
        });
      }
    } else if (step.isError && !step.isBlocked) {
      nonToolErrorSteps.push(step);
    }
  }
  flushTurnWindow();

  const orderedTools = [...toolByCallId.values(), ...anonToolSteps].sort((a, b) => a.order - b.order);
  const toolDurationMs = orderedTools.reduce((sum, item) => sum + item.durationMs, 0);
  const totalQueueWaitMs = orderedTools.reduce((sum, item) => sum + item.queueWaitMs, 0);
  let llmDurationMs = Math.max(ttftSum, computedStreamingLlmMs);
  if (llmDurationMs === 0 && turnEndFallbackLlmMs > 0) {
    llmDurationMs = Math.max(0, turnEndFallbackLlmMs - toolDurationMs);
  }
  const totalDurationMs = Math.max(0, Math.round(trace.durationMs || 0));
  if (totalDurationMs > 0 && llmDurationMs + toolDurationMs > totalDurationMs) {
    llmDurationMs =
      toolDurationMs <= totalDurationMs
        ? Math.max(0, totalDurationMs - toolDurationMs)
        : Math.min(llmDurationMs, totalDurationMs);
  }
  const overheadDurationMs =
    totalDurationMs >= llmDurationMs + toolDurationMs
      ? Math.max(0, totalDurationMs - llmDurationMs - toolDurationMs)
      : Math.max(0, totalQueueWaitMs);

  const promptTokenPool =
    (trace.usage?.inputTokens ?? 0) +
    (trace.usage?.cacheReadTokens ?? 0) +
    (trace.usage?.cacheCreationTokens ?? 0);
  const cacheHitRate =
    promptTokenPool > 0
      ? Number(Math.min(1, Math.max(0, (trace.usage?.cacheReadTokens ?? 0) / promptTokenPool)).toFixed(4))
      : null;

  const breakdown = {
    totalDurationMs,
    llmDurationMs: Math.round(llmDurationMs),
    toolDurationMs: Math.round(toolDurationMs),
    overheadDurationMs: Math.round(overheadDurationMs),
    totalTokens: trace.usage?.totalTokens ?? 0,
    cacheHitRate,
    costUsd: trace.costUsd ?? 0
  };

  const findings: TraceAnalysisFinding[] = [];

  // 2. 规则 1：失败工具聚类与具体报错
  const failedClusters = new Map<
    string,
    { count: number; stepIds: string[]; samples: string[] }
  >();
  for (const item of orderedTools) {
    if (!item.isError || item.step.isBlocked) continue;
    let bucket = failedClusters.get(item.toolName);
    if (!bucket) {
      bucket = { count: 0, stepIds: [], samples: [] };
      failedClusters.set(item.toolName, bucket);
    }
    bucket.count += 1;
    bucket.stepIds.push(item.step.id);
    const ioErr =
      item.step.toolCallId && effectiveTranscript?.toolIoByCallId[item.step.toolCallId]?.resultText;
    const sample =
      firstNonEmptyLineClipped(item.step.reason, 180) ||
      firstNonEmptyLineClipped(ioErr || undefined, 180);
    if (sample && bucket.samples.length < 2 && !bucket.samples.includes(sample)) {
      bucket.samples.push(sample);
    }
  }

  for (const [toolName, cluster] of [...failedClusters.entries()].sort((a, b) => b[1].count - a[1].count)) {
    const sampleText = cluster.samples.length > 0 ? `；典型报错：${cluster.samples.join(" / ")}` : "";
    findings.push({
      id: `error-tool-${toolName}`,
      severity: "critical",
      category: "error",
      title: `工具 ${toolName} 执行失败（${cluster.count} 次）`,
      detail: `本次运行中工具 ${toolName} 共失败 ${cluster.count} 次${sampleText}。`,
      suggestion: `检查 ${toolName} 的入参路径/命令语法、运行环境依赖及前置状态，必要时将其固化为回归用例验证修复效果。`,
      stepIds: cluster.stepIds
    });
  }

  if (failedClusters.size === 0 && (trace.status === "error" || nonToolErrorSteps.length > 0)) {
    const errReason =
      firstNonEmptyLineClipped(trace.failureSummary, 200) ||
      firstNonEmptyLineClipped(nonToolErrorSteps[0]?.reason, 200) ||
      "检测到非工具类运行错误";
    findings.push({
      id: "error-runtime",
      severity: "critical",
      category: "error",
      title: "模型或运行期异常中断",
      detail: `Trace 最终状态为 error：${errReason}。`,
      suggestion: "检查模型提供商连通性、HTTP 状态码、上下文长度与扩展策略日志，必要时切换备用模型重跑验证。",
      ...(nonToolErrorSteps.length > 0 ? { stepIds: nonToolErrorSteps.map((s) => s.id) } : {})
    });
  }

  // 3. 规则 2：被拦截 / 审批拒绝 / 中止
  if (blockedSteps.length > 0 || trace.blockedCalls > 0 || trace.status === "blocked") {
    const blockedCount = Math.max(blockedSteps.length, trace.blockedCalls);
    const blockedNames = [...new Set(blockedSteps.map((s) => s.toolName || s.event).filter(Boolean))].slice(0, 4);
    const blockedSample = firstNonEmptyLineClipped(blockedSteps.find((s) => s.reason)?.reason, 160);
    findings.push({
      id: "policy-blocked",
      severity: trace.status === "blocked" ? "critical" : "warn",
      category: "error",
      title: `操作被权限或安全策略拦截（${blockedCount} 次）`,
      detail: `触发拦截的步骤：${blockedNames.join("、") || "policy"}${blockedSample ? `（原因：${blockedSample}）` : ""}。`,
      suggestion: "核查当前权限模式（plan/default/auto）、审批决策与命令白名单配置，确认是否为预期安全防线拦截。",
      ...(blockedSteps.length > 0 ? { stepIds: blockedSteps.map((s) => s.id) } : {})
    });
  }

  if (trace.status === "aborted") {
    findings.push({
      id: "run-aborted",
      severity: "warn",
      category: "error",
      title: "任务中途被中止（aborted）",
      detail: "本次运行在正常收敛前被用户或系统中止，可能存在未完成的中间修改或工具调用。",
      suggestion: "检查中止前最后一步工具/模型输出，必要时使用 Checkpoint 或重跑功能重新执行。",
      ...(abortSteps.length > 0 ? { stepIds: abortSteps.map((s) => s.id) } : {})
    });
  }

  // 4. 规则 3：同一工具连续重复调用 / 重试循环（≥3 次；交互探索类工具降噪）
  interface ToolStreak {
    toolName: string;
    count: number;
    errors: number;
    maxConsecutiveErrors: number;
    hasDuplicateArgs: boolean;
    stepIds: string[];
  }
  const streakSource: Array<{ toolName: string; stepId?: string; isError: boolean; argsSig: string }> =
    orderedTools.length > 0
      ? orderedTools.map((t) => {
          const rawArgs =
            (t.step.toolCallId ? toolRawArgsByCallId.get(t.step.toolCallId) : "") ||
            extractStepRawArguments(t.step);
          return {
            toolName: t.toolName,
            stepId: t.step.id,
            isError: t.isError,
            argsSig: extractToolDedupSignature(t.toolName, rawArgs)
          };
        })
      : trace.toolSequence.map((name) => ({ toolName: name, isError: false, argsSig: "" }));

  const loopStreaks: ToolStreak[] = [];
  let curTool = "";
  let curCount = 0;
  let curErrors = 0;
  let curConsecErr = 0;
  let curMaxConsecErr = 0;
  let curArgsSigs: string[] = [];
  let curStepIds: string[] = [];
  const flushStreak = () => {
    if (curTool && curCount >= 3) {
      const nonEmptySigs = curArgsSigs.filter(Boolean);
      const hasDuplicateArgs = nonEmptySigs.length >= 2 && new Set(nonEmptySigs).size < nonEmptySigs.length;
      loopStreaks.push({
        toolName: curTool,
        count: curCount,
        errors: curErrors,
        maxConsecutiveErrors: curMaxConsecErr,
        hasDuplicateArgs,
        stepIds: [...curStepIds]
      });
    }
    curTool = "";
    curCount = 0;
    curErrors = 0;
    curConsecErr = 0;
    curMaxConsecErr = 0;
    curArgsSigs = [];
    curStepIds = [];
  };
  for (const item of streakSource) {
    if (item.toolName === curTool) {
      curCount += 1;
      if (item.isError) {
        curErrors += 1;
        curConsecErr += 1;
        if (curConsecErr > curMaxConsecErr) curMaxConsecErr = curConsecErr;
      } else {
        curConsecErr = 0;
      }
      curArgsSigs.push(item.argsSig);
      if (item.stepId) curStepIds.push(item.stepId);
    } else {
      flushStreak();
      curTool = item.toolName;
      curCount = 1;
      curErrors = item.isError ? 1 : 0;
      curConsecErr = item.isError ? 1 : 0;
      curMaxConsecErr = curConsecErr;
      curArgsSigs = [item.argsSig];
      curStepIds = item.stepId ? [item.stepId] : [];
    }
  }
  flushStreak();

  // 按 toolName 合并同类循环，优先保留带失败/重复参数的最长连续段
  const bestStreakByTool = new Map<string, ToolStreak>();
  const streakPriority = (s: ToolStreak): number =>
    (s.maxConsecutiveErrors >= 2 ? 1000 : 0) + (s.hasDuplicateArgs ? 500 : 0) + s.errors * 50 + s.count;
  for (const streak of loopStreaks) {
    const prev = bestStreakByTool.get(streak.toolName);
    if (!prev || streakPriority(streak) > streakPriority(prev)) {
      bestStreakByTool.set(streak.toolName, streak);
    }
  }

  const suspiciousLoopStreaks: ToolStreak[] = [];
  let emittedLoopFinding = false;
  for (const streak of bestStreakByTool.values()) {
    const loopStopForTool = loopStopSteps.some((s) => !s.toolName || s.toolName === streak.toolName);
    const interactive = isInteractiveExploreTool(streak.toolName);
    if (interactive) {
      const hasConsecutiveErrors = streak.maxConsecutiveErrors >= 2;
      if (streak.hasDuplicateArgs || hasConsecutiveErrors || loopStopForTool) {
        suspiciousLoopStreaks.push(streak);
        emittedLoopFinding = true;
        const reasonTag =
          streak.hasDuplicateArgs && hasConsecutiveErrors
            ? "存在相同参数重复且伴随连续失败"
            : streak.hasDuplicateArgs
              ? "存在相同参数重复提交"
              : hasConsecutiveErrors
                ? `伴随连续 ${streak.maxConsecutiveErrors} 次失败`
                : "触发循环熔断";
        findings.push({
          id: `loop-${streak.toolName}`,
          severity: "critical",
          category: "loop",
          title: `检测到交互/探索工具 ${streak.toolName} 疑似死循环（${streak.count} 次）`,
          detail: `模型连续 ${streak.count} 次调用 ${streak.toolName}，且${reasonTag}。`,
          suggestion: `检查 ${streak.toolName} 重复提交的相同参数或连续失败报错，补充明确目标与退出条件避免原地重试。`,
          ...(streak.stepIds.length > 0 ? { stepIds: streak.stepIds } : {})
        });
      } else if (streak.count >= 6 && streak.errors === 0) {
        findings.push({
          id: `loop-explore-${streak.toolName}`,
          severity: "info",
          category: "loop",
          title: `多步连续探索操作：${streak.toolName}（${streak.count} 次）`,
          detail: `模型连续执行了 ${streak.count} 次不同参数的 ${streak.toolName} 操作且全部成功（属于正常交互验证或逐步检索，非死循环）。`,
          suggestion: "若探索轮次偏多，可考虑提供更聚焦的文件路径或合并批量检查以节省耗时。",
          ...(streak.stepIds.length > 0 ? { stepIds: streak.stepIds } : {})
        });
      }
      continue;
    }

    suspiciousLoopStreaks.push(streak);
    emittedLoopFinding = true;
    const isSevere = streak.count >= 5 || streak.errors > 0 || loopStopForTool;
    findings.push({
      id: `loop-${streak.toolName}`,
      severity: isSevere ? "critical" : "warn",
      category: "loop",
      title: `检测到工具 ${streak.toolName} 连续重复调用（${streak.count} 次）`,
      detail: `模型连续 ${streak.count} 次调用 ${streak.toolName}${streak.errors > 0 ? `（其中 ${streak.errors} 次失败）` : ""}，疑似陷入无效重试或探索循环。`,
      suggestion: `核查 ${streak.toolName} 连续入参是否在原地打转，考虑补充更明确的上下文约束或改用批量查询/定向读取工具。`,
      ...(streak.stepIds.length > 0 ? { stepIds: streak.stepIds } : {})
    });
  }
  if (!emittedLoopFinding && loopStopSteps.length > 0) {
    findings.push({
      id: "loop-guard-triggered",
      severity: "critical",
      category: "loop",
      title: "触发 Reliability 循环熔断（loop_stop_triggered）",
      detail: `本次运行触发了 ${loopStopSteps.length} 次循环保护熔断。`,
      suggestion: "查看触发熔断前的工具参数与返回结果，避免模型反复提交等价失败操作。",
      stepIds: loopStopSteps.map((s) => s.id)
    });
  }

  // 5. 规则 4：慢调用瓶颈（≥1s 执行类工具或 ≥15s LLM；ask_user / swarm_wait 归类为中性人工/协同等待 info）
  const slowExecTools = orderedTools
    .filter((item) => item.durationMs >= SLOW_TOOL_MS && !isHumanOrCoordWaitTool(item.toolName))
    .sort((a, b) => b.durationMs - a.durationMs);
  const slowWaitTools = orderedTools
    .filter((item) => item.durationMs >= SLOW_TOOL_MS && isHumanOrCoordWaitTool(item.toolName))
    .sort((a, b) => b.durationMs - a.durationMs);

  if (slowExecTools.length > 0) {
    const topSlow = slowExecTools
      .slice(0, 3)
      .map((item) => `${item.toolName} (${formatDurationCompact(item.durationMs)})`)
      .join("、");
    const maxQWait = slowExecTools.reduce((m, item) => Math.max(m, item.queueWaitMs), 0);
    findings.push({
      id: "latency-slow-tools",
      severity: "warn",
      category: "latency",
      title: `存在慢工具调用瓶颈（${slowExecTools.length} 次 ≥1s）`,
      detail: `最慢工具：${topSlow}${maxQWait >= 500 ? `；其中排队等待峰值达 ${formatDurationCompact(maxQWait)}` : ""}。`,
      suggestion: "缩小命令扫描范围或拆分并行只读查询；若排队耗时偏高，可检查并发审批阻塞或沙箱启动开销。",
      stepIds: slowExecTools.map((t) => t.step.id)
    });
  }

  if (slowWaitTools.length > 0) {
    const totalWaitMs = slowWaitTools.reduce((sum, item) => sum + item.durationMs, 0);
    const hasAskUser = slowWaitTools.some((item) => item.toolName.toLowerCase().includes("ask_user"));
    const hasSwarmWait = slowWaitTools.some((item) => item.toolName.toLowerCase().includes("swarm_wait"));
    const waitKindLabel =
      hasAskUser && hasSwarmWait
        ? "等待用户输入与 Swarm Worker 协同"
        : hasAskUser
          ? "等待用户输入"
          : "等待 Swarm Worker 协同";
    const waitDetails = slowWaitTools
      .slice(0, 3)
      .map((item) => `${item.toolName} (${formatDurationCompact(item.durationMs)})`)
      .join("、");
    findings.push({
      id: "latency-wait-tools",
      severity: "info",
      category: "latency",
      title: `包含人工/协同等待耗时（${waitKindLabel}，共 ${formatDurationCompact(totalWaitMs)}）`,
      detail: `${waitDetails} 属于${waitKindLabel}的正常挂起时间，非工具性能故障，不计入慢工具告警。`,
      suggestion: "评估纯执行性能时可将上述人工/协同等待时间剔除后再对比耗时。",
      stepIds: slowWaitTools.map((t) => t.step.id)
    });
  }

  if (slowLlmSteps.length > 0) {
    const maxLlm = slowLlmSteps.reduce((m, s) => Math.max(m, s.durationMs ?? 0), 0);
    findings.push({
      id: "latency-slow-llm",
      severity: "warn",
      category: "latency",
      title: `模型响应耗时偏高（${slowLlmSteps.length} 次 ≥15s）`,
      detail: `共 ${slowLlmSteps.length} 次模型调用超过 15s，峰值响应耗时 ${formatDurationCompact(maxLlm)}。`,
      suggestion: "检查上下文体积是否过大、思考预算（thinking level）是否偏高，或切换响应更快的模型槽位。",
      stepIds: slowLlmSteps.map((s) => s.id)
    });
  }

  // 6. 规则 5：Prefix 稳定率骤降（<0.85）
  const effectiveMinPrefix = Number.isFinite(minPrefixRatio)
    ? minPrefixRatio
    : (trace.prefixAvgRatio ?? 1);
  if (prefixDropSteps.length > 0 || (trace.prefixAvgRatio !== null && trace.prefixAvgRatio < 0.85)) {
    const avgPct = trace.prefixAvgRatio !== null ? `${(trace.prefixAvgRatio * 100).toFixed(1)}%` : "—";
    const minPct = `${(effectiveMinPrefix * 100).toFixed(1)}%`;
    findings.push({
      id: "prefix-instability",
      severity: "warn",
      category: "prefix",
      title: `Prompt Prefix 稳定率偏低（均值 ${avgPct}，最低 ${minPct}）`,
      detail: "前缀稳定率低于 85%，会导致 LLM KV Cache 频繁失效，显著抬高输入 Token 成本与首字延迟（TTFT）。",
      suggestion: "排查是否在中途动态变更系统提示词、工具列表或注入了易变时间戳内容，尽量保持前段上下文稳定。",
      ...(prefixDropSteps.length > 0 ? { stepIds: prefixDropSteps.map((s) => s.id) } : {})
    });
  }

  // 7. 规则 6：上下文压缩与大上下文压力
  if (compactionSteps.length > 0) {
    findings.push({
      id: "context-compaction",
      severity: compactionSteps.length >= 2 ? "warn" : "info",
      category: "context",
      title: `任务期间触发上下文压缩（${compactionSteps.length} 次）`,
      detail: `本次运行内发生 ${compactionSteps.length} 次 session_compact，可能造成早期细节或代码片段被摘要折损。`,
      suggestion: "避免在单次工具调用中输出超大日志，复杂任务建议按子目标分阶段推进或提前定向读取关键行段。",
      stepIds: compactionSteps.map((s) => s.id)
    });
  } else if ((trace.usage?.inputTokens ?? 0) + (trace.usage?.cacheReadTokens ?? 0) >= 120_000) {
    findings.push({
      id: "context-large-input",
      severity: "info",
      category: "context",
      title: "上下文输入体积较大（≥120k tokens）",
      detail: `累计输入与缓存读取达 ${((trace.usage.inputTokens + trace.usage.cacheReadTokens) / 1000).toFixed(1)}k tokens。`,
      suggestion: "关注上下文信噪比，适时开启新会话或主动压缩以维持推理准确率。"
    });
  }

  // 8. 规则 7：高成本 / 低缓存命中提示
  if (breakdown.costUsd >= 0.1) {
    findings.push({
      id: "cost-high",
      severity: breakdown.costUsd >= 0.5 ? "warn" : "info",
      category: "cost",
      title: `单次任务费用偏高（$${breakdown.costUsd.toFixed(4)}）`,
      detail: `本次运行总费用 $${breakdown.costUsd.toFixed(4)}，总 Token ${breakdown.totalTokens}（LLM 调用 ${trace.llmCalls} 次）。`,
      suggestion: "检查是否存在多余轮次或高价模型执行简单检索步骤，可将探索/校验任务分流至轻量模型。"
    });
  }

  if (
    trace.llmCalls >= 2 &&
    cacheHitRate !== null &&
    cacheHitRate < 0.3 &&
    promptTokenPool >= 4000
  ) {
    findings.push({
      id: "cost-low-cache-hit",
      severity: cacheHitRate < 0.15 ? "warn" : "info",
      category: "cost",
      title: `Prompt Cache 命中率偏低（${(cacheHitRate * 100).toFixed(1)}%）`,
      detail: `多轮调用（${trace.llmCalls} 次 LLM）下缓存命中率仅 ${(cacheHitRate * 100).toFixed(1)}%，存在重复计费空间。`,
      suggestion: "检查 Prefix 稳定性与单轮间隔时间，减少中途变更指令前缀或频繁切换模型。"
    });
  }

  // 9. 规则 8：潜在「语义假绿」提醒（0 工具报错但无有效文本回复、或存在大量重试/隐藏错误）
  if (trace.status === "ok" && trace.toolErrors === 0) {
    const hasActivity = trace.turnCount > 0 || trace.llmCalls > 0 || trace.toolCalls > 0;
    const missingFinalReply =
      Boolean(effectiveTranscript) &&
      hasActivity &&
      !(effectiveTranscript?.finalReply && effectiveTranscript.finalReply.trim().length > 0);
    const zeroOutputNoTranscript =
      !effectiveTranscript && trace.llmCalls > 0 && (trace.usage?.outputTokens ?? 0) === 0;

    if (missingFinalReply || zeroOutputNoTranscript) {
      findings.push({
        id: "quality-false-green-empty-reply",
        severity: "warn",
        category: "quality",
        title: "潜在语义假绿：任务无报错但缺少有效最终回复",
        detail: missingFinalReply
          ? "遥测记录 0 工具报错且状态为 ok，但本地会话中未检测到非空的模型最终文本回复，任务可能未真正交付结果。"
          : "遥测记录 0 工具报错且状态为 ok，但模型输出 Token 为 0，建议核查实际会话内容。",
        suggestion: "展开本地会话原文或将其保存为带快照的回归用例，人工确认输出完整性与验收断言。"
      });
    }

    const transcriptHiddenErrors = effectiveTranscript
      ? Object.entries(effectiveTranscript.toolIoByCallId).filter(([, io]) => io?.isError === true)
      : [];
    if (transcriptHiddenErrors.length > 0) {
      findings.push({
        id: "quality-false-green-hidden-tool-error",
        severity: "warn",
        category: "quality",
        title: `潜在语义假绿：会话中存在 ${transcriptHiddenErrors.length} 条工具错误标记`,
        detail: "遥测汇总显示 0 工具报错，但本地会话 toolResult 中存在 isError=true 的工具返回。",
        suggestion: "对照 Span 时间线与工具原始输出，确认错误是否被模型忽略或吞没。"
      });
    }

    const totalByNonInteractiveTool = new Map<string, number>();
    for (const item of streakSource) {
      if (isInteractiveExploreTool(item.toolName)) continue;
      totalByNonInteractiveTool.set(item.toolName, (totalByNonInteractiveTool.get(item.toolName) ?? 0) + 1);
    }
    const maxSingleNonInteractiveCalls = Math.max(0, ...totalByNonInteractiveTool.values());
    if (suspiciousLoopStreaks.length > 0 || (maxSingleNonInteractiveCalls >= 5 && trace.turnCount >= 5)) {
      const peakCalls = Math.max(
        maxSingleNonInteractiveCalls,
        ...suspiciousLoopStreaks.map((s) => s.count)
      );
      findings.push({
        id: "quality-false-green-heavy-retry",
        severity: "warn",
        category: "quality",
        title: "潜在语义假绿：0 工具报错但存在高频重复调用/重试",
        detail: `尽管工具未显式报错，但任务经历了 ${trace.turnCount} 轮与疑似重复重试（单工具最高 ${peakCalls} 次），存在绕圈或低效收敛风险。`,
        suggestion: "复盘中间每轮模型的 Thinking 与工具入参，确认最终结论是否真正满足用户意图。"
      });
    }
  }

  // 9b. 规则 9 & 10：伪工具 XML 标签泄露 / 空参数调用检测 + 思考通道异常缺失检测
  interface InspectedTurn {
    turnIndex: number;
    text: string;
    thinking: string;
    toolCalls: Array<{ id?: string; name: string; argumentsText?: string; isError?: boolean }>;
    toolResults: Array<{ toolCallId?: string; toolName?: string; isError?: boolean }>;
    params?: Record<string, unknown>;
    usage?: Record<string, unknown>;
    hasExchangeOutput: boolean;
    outputError?: string;
    stopReason?: string;
    stepIds: string[];
  }

  const extraToolNames = new Set<string>(trace.toolSequence);
  for (const item of orderedTools) {
    if (item.toolName) extraToolNames.add(item.toolName);
  }
  for (const ex of exchanges) {
    for (const name of ex.toolNames ?? []) {
      if (name) extraToolNames.add(name);
    }
  }

  const transcriptTurnByIndex = new Map<number, TraceTranscriptTurnOutput>();
  for (const tOut of effectiveTranscript?.turnOutputs ?? []) {
    transcriptTurnByIndex.set(tOut.turnIndex, tOut);
  }
  const transcriptAssistantCallById = new Map<string, TraceTranscriptToolCall>();
  for (const msg of effectiveTranscript?.messages ?? []) {
    if (msg.role === "assistant" && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (tc.id) transcriptAssistantCallById.set(tc.id, tc);
      }
    }
  }

  const collectTurnStepIds = (turnIdx: number, ex?: TraceLlmExchange): string[] => {
    const ids: string[] = [];
    const addId = (id: string | undefined) => {
      if (id && !ids.includes(id)) ids.push(id);
    };
    if (ex?.recordId) addId(stepIdByPayloadRecordId.get(ex.recordId));
    if (ex?.spanId) addId(stepIdBySpanId.get(ex.spanId));
    for (const id of turnStepIdsByIndex.get(turnIdx) ?? []) addId(id);
    return ids;
  };

  const inspectedTurns: InspectedTurn[] = [];
  if (exchanges.length > 0) {
    for (let idx = 0; idx < exchanges.length; idx += 1) {
      const ex = exchanges[idx];
      const turnIdx =
        typeof ex.turnIndex === "number" && Number.isFinite(ex.turnIndex)
          ? Math.round(ex.turnIndex)
          : idx;
      const tOut =
        transcriptTurnByIndex.get(turnIdx) ??
        (effectiveTranscript?.turnOutputs?.length === exchanges.length
          ? effectiveTranscript.turnOutputs[idx]
          : undefined);
      const text = ex.output?.text ?? tOut?.text ?? "";
      const thinking = ex.output?.thinking ?? tOut?.thinking ?? "";
      const toolCalls: InspectedTurn["toolCalls"] =
        ex.output?.toolCalls && ex.output.toolCalls.length > 0
          ? ex.output.toolCalls.map((tc) => ({
              ...(tc.id ? { id: tc.id } : {}),
              name: tc.name,
              argumentsText: tc.argumentsText
            }))
          : (tOut?.toolCallIds ?? []).map((callId) => {
              const fromMsg = transcriptAssistantCallById.get(callId);
              const fromIo = effectiveTranscript?.toolIoByCallId[callId];
              const fromStep = toolByCallId.get(callId);
              return {
                id: callId,
                name: fromMsg?.name ?? fromStep?.toolName ?? "unknown",
                argumentsText: fromMsg?.argumentsText ?? fromIo?.argumentsText ?? toolRawArgsByCallId.get(callId),
                ...(fromMsg?.isError !== undefined
                  ? { isError: fromMsg.isError }
                  : fromIo?.isError !== undefined
                    ? { isError: fromIo.isError }
                    : {})
              };
            });
      inspectedTurns.push({
        turnIndex: turnIdx,
        text,
        thinking,
        toolCalls,
        toolResults: ex.output?.toolResults ?? [],
        params: ex.params,
        usage: ex.output?.usage as Record<string, unknown> | undefined,
        hasExchangeOutput: Boolean(ex.output),
        outputError: ex.output?.error,
        stopReason: ex.stopReason,
        stepIds: collectTurnStepIds(turnIdx, ex)
      });
    }
  } else if (effectiveTranscript) {
    if (effectiveTranscript.turnOutputs && effectiveTranscript.turnOutputs.length > 0) {
      for (const tOut of effectiveTranscript.turnOutputs) {
        const toolCalls: InspectedTurn["toolCalls"] = (tOut.toolCallIds ?? []).map((callId) => {
          const fromMsg = transcriptAssistantCallById.get(callId);
          const fromIo = effectiveTranscript.toolIoByCallId[callId];
          const fromStep = toolByCallId.get(callId);
          return {
            id: callId,
            name: fromMsg?.name ?? fromStep?.toolName ?? "unknown",
            argumentsText: fromMsg?.argumentsText ?? fromIo?.argumentsText ?? toolRawArgsByCallId.get(callId),
            ...(fromMsg?.isError !== undefined
              ? { isError: fromMsg.isError }
              : fromIo?.isError !== undefined
                ? { isError: fromIo.isError }
                : {})
          };
        });
        inspectedTurns.push({
          turnIndex: tOut.turnIndex,
          text: tOut.text ?? "",
          thinking: tOut.thinking ?? "",
          toolCalls,
          toolResults: [],
          hasExchangeOutput: false,
          stepIds: collectTurnStepIds(tOut.turnIndex)
        });
      }
    } else {
      const assistantMsgs = effectiveTranscript.messages.filter((m) => m.role === "assistant");
      if (assistantMsgs.length > 0) {
        assistantMsgs.forEach((msg, idx) => {
          inspectedTurns.push({
            turnIndex: idx,
            text: msg.text ?? "",
            thinking: msg.thinking ?? "",
            toolCalls: (msg.toolCalls ?? []).map((tc) => ({
              id: tc.id,
              name: tc.name,
              argumentsText: tc.argumentsText,
              ...(tc.isError !== undefined ? { isError: tc.isError } : {})
            })),
            toolResults: [],
            hasExchangeOutput: false,
            stepIds: collectTurnStepIds(idx)
          });
        });
      } else if (effectiveTranscript.finalReply) {
        inspectedTurns.push({
          turnIndex: 0,
          text: effectiveTranscript.finalReply,
          thinking: "",
          toolCalls: [],
          toolResults: [],
          hasExchangeOutput: false,
          stepIds: collectTurnStepIds(0)
        });
      }
    }
  }

  const isTurnToolCallError = (
    turn: InspectedTurn,
    tc: InspectedTurn["toolCalls"][number]
  ): boolean => {
    if (tc.isError === true) return true;
    if (tc.id) {
      if (turn.toolResults.some((tr) => tr.toolCallId === tc.id && tr.isError === true)) return true;
      if (effectiveTranscript?.toolIoByCallId[tc.id]?.isError === true) return true;
      if (toolByCallId.get(tc.id)?.isError === true) return true;
    } else if (turn.toolResults.some((tr) => tr.toolName === tc.name && tr.isError === true)) {
      return true;
    }
    return false;
  };

  // 规则 9：伪工具 XML 标签泄露 / 空参数 {} 工具调用失败检测
  const leakedTurnIndices = new Set<number>();
  const leakedTurnNumbers: number[] = [];
  const leakedSnippetSamples: string[] = [];
  let totalLeakMatchCount = 0;
  let hasEmptyArgsFailure = false;
  const emptyFailToolNames: string[] = [];
  const leakedStepIds: string[] = [];

  for (const turn of inspectedTurns) {
    const snippets = detectLeakedToolXmlSnippets(turn.text, extraToolNames);
    if (snippets.length === 0) continue;

    leakedTurnIndices.add(turn.turnIndex);
    if (!leakedTurnNumbers.includes(turn.turnIndex)) leakedTurnNumbers.push(turn.turnIndex);
    totalLeakMatchCount += snippets.length;
    for (const snip of snippets) {
      if (leakedSnippetSamples.length < 2 && !leakedSnippetSamples.includes(snip)) {
        leakedSnippetSamples.push(snip);
      }
    }
    for (const sid of turn.stepIds) {
      if (!leakedStepIds.includes(sid)) leakedStepIds.push(sid);
    }

    for (const tc of turn.toolCalls) {
      const argsText = tc.argumentsText ?? (tc.id ? toolRawArgsByCallId.get(tc.id) : undefined);
      if (!isEmptyObjectArgs(argsText)) continue;
      if (!isTurnToolCallError(turn, tc)) continue;
      hasEmptyArgsFailure = true;
      if (tc.name && !emptyFailToolNames.includes(tc.name)) {
        emptyFailToolNames.push(tc.name);
      }
      const toolStepId = tc.id ? toolByCallId.get(tc.id)?.step.id : undefined;
      if (toolStepId && !leakedStepIds.includes(toolStepId)) {
        leakedStepIds.push(toolStepId);
      }
    }
  }

  if (leakedTurnNumbers.length > 0) {
    const turnsLabel = leakedTurnNumbers.map((n) => `Turn ${n}`).join("、");
    const sampleText =
      leakedSnippetSamples.length > 0 ? `（泄露片段：${leakedSnippetSamples.join("；")}）` : "";
    const emptyFailSuffix = hasEmptyArgsFailure
      ? `，且同轮伴随工具 ${emptyFailToolNames.join("、") || "tool"} 收到空参数 {} 调用失败`
      : "";
    findings.push({
      id: "quality-leaked-tool-xml",
      severity: hasEmptyArgsFailure ? "critical" : "warn",
      category: "quality",
      title: hasEmptyArgsFailure
        ? `模型输出泄露伪工具 XML 标签并伴随空参数 {} 调用失败（${turnsLabel}）`
        : `模型可见回复泄露伪工具 XML 标签（${turnsLabel}）`,
      detail: `在 ${turnsLabel} 检测到 ${totalLeakMatchCount} 处伪工具 XML 标签泄入模型可见文本${sampleText}${emptyFailSuffix}，表明模型 Function Calling 结构化输出出现退化。`,
      suggestion:
        "检查该轮发包上下文消息格式（如角色交替、历史记忆注入与工具 Schema 定义），或切换 Function Calling 更稳定的模型后回归验证。",
      ...(leakedStepIds.length > 0 ? { stepIds: leakedStepIds } : {})
    });
  }

  // 规则 10：思考通道异常缺失检测（请求显式开启思考参数但实际返回 thinking 为空且 reasoning token 为 0）
  const thinkingRequestedTurns = inspectedTurns
    .map((turn) => ({
      turn,
      paramDesc: turn.hasExchangeOutput ? describeThinkingRequestParam(turn.params) : null
    }))
    .filter((entry): entry is { turn: InspectedTurn; paramDesc: string } => Boolean(entry.paramDesc));

  if (thinkingRequestedTurns.length > 0) {
    const anyTurnProducedThinking = thinkingRequestedTurns.some(
      ({ turn }) => turn.thinking.trim().length > 0
    );
    const missingThinkingEntries: Array<{
      turnIndex: number;
      paramDesc: string;
      hadLeak: boolean;
      hadError: boolean;
      stepIds: string[];
    }> = [];

    for (const { turn, paramDesc } of thinkingRequestedTurns) {
      if (turn.thinking.trim().length > 0) continue;
      const reasoningTokens = extractExchangeReasoningTokens(turn.usage);
      const isMissing =
        reasoningTokens === 0 || (reasoningTokens === null && anyTurnProducedThinking);
      if (!isMissing) continue;

      const hadLeak = leakedTurnIndices.has(turn.turnIndex);
      const hadToolErr =
        turn.toolCalls.some((tc) => isTurnToolCallError(turn, tc)) ||
        turn.toolResults.some((tr) => tr.isError === true);
      const hadError =
        Boolean(turn.outputError) ||
        turn.stopReason === "error" ||
        hadToolErr ||
        turnHasStepErrorByIndex.get(turn.turnIndex) === true;

      missingThinkingEntries.push({
        turnIndex: turn.turnIndex,
        paramDesc,
        hadLeak,
        hadError,
        stepIds: turn.stepIds
      });
    }

    if (missingThinkingEntries.length > 0) {
      const anomalyEntries = missingThinkingEntries.filter((e) => e.hadLeak || e.hadError);
      const hasAnomaly = anomalyEntries.length > 0;
      const turnsLabel = missingThinkingEntries.map((e) => `Turn ${e.turnIndex}`).join("、");
      const paramDesc = missingThinkingEntries[0].paramDesc;
      const missingStepIds: string[] = [];
      for (const entry of missingThinkingEntries) {
        for (const sid of entry.stepIds) {
          if (!missingStepIds.includes(sid)) missingStepIds.push(sid);
        }
      }

      if (hasAnomaly) {
        const anomalyTurnsLabel = anomalyEntries.map((e) => `Turn ${e.turnIndex}`).join("、");
        const hadAnyLeak = anomalyEntries.some((e) => e.hadLeak);
        const hadAnyErr = anomalyEntries.some((e) => e.hadError);
        const anomalyReason =
          hadAnyLeak && hadAnyErr
            ? "伪工具 XML 标签泄露与工具/运行错误"
            : hadAnyLeak
              ? "伪工具 XML 标签泄露"
              : "工具或运行错误";
        findings.push({
          id: "quality-missing-thinking",
          severity: "warn",
          category: "quality",
          title: `思考通道异常缺失（${turnsLabel}，伴随异常）`,
          detail: `请求已显式开启思考参数（${paramDesc}），但 ${turnsLabel} 实际返回 thinking 为空且 reasoning token 为 0，且在 ${anomalyTurnsLabel} 同轮伴随${anomalyReason}。`,
          suggestion: `检查 ${anomalyTurnsLabel} 的上下文格式与上游模型网关对 ${paramDesc} 的支持情况，确认是否因思考通道被跳过导致首轮输出或工具调用失真。`,
          ...(missingStepIds.length > 0 ? { stepIds: missingStepIds } : {})
        });
      } else {
        findings.push({
          id: "quality-missing-thinking",
          severity: "info",
          category: "quality",
          title: `部分轮次跳过思考通道（${turnsLabel}）`,
          detail: `请求已显式开启思考参数（${paramDesc}），但 ${turnsLabel} 实际返回 thinking 为空且 reasoning token 为 0；本轮执行未发生报错或标签泄露，属于中性排查提示。`,
          suggestion: "若需确保每轮均保留完整思考链，可排查模型网关是否对简单轮次自适应跳过思考，或核对模型推理参数配置。",
          ...(missingStepIds.length > 0 ? { stepIds: missingStepIds } : {})
        });
      }
    }
  }

  // 按严重级别排序（critical -> warn -> info）
  const severityRank: Record<TraceAnalysisFinding["severity"], number> = {
    critical: 0,
    warn: 1,
    info: 2
  };
  findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  // 10. 计算 0–100 健康分、评级与一句话摘要
  let score = 100;
  let criticalIdx = 0;
  let warnIdx = 0;
  let qualityWarnIdx = 0;
  let infoIdx = 0;
  for (const f of findings) {
    if (f.severity === "critical") {
      score -= criticalIdx === 0 ? 32 : 16;
      criticalIdx += 1;
    } else if (f.severity === "warn") {
      if (f.category === "quality") {
        score -= qualityWarnIdx === 0 ? 22 : 12;
        qualityWarnIdx += 1;
      } else {
        score -= warnIdx < 3 ? 12 : 6;
      }
      warnIdx += 1;
    } else {
      // 人工/协同等待、正常多步探索提示与无异常跳过思考提示属于中性信息，不扣减健康分
      if (
        f.id === "latency-wait-tools" ||
        f.id.startsWith("loop-explore-") ||
        f.id === "quality-missing-thinking"
      ) {
        continue;
      }
      score -= infoIdx < 3 ? 3 : 1;
      infoIdx += 1;
    }
  }
  if (trace.toolErrors > 1) {
    score -= Math.min(20, (trace.toolErrors - 1) * 5);
  }
  const healthScore = Math.max(0, Math.min(100, Math.round(score)));

  const hasCritical = findings.some((f) => f.severity === "critical");
  const grade: TraceAnalysisResult["grade"] =
    trace.status === "error" || trace.status === "blocked" || hasCritical || healthScore < 50
      ? "failed"
      : trace.status === "aborted" || healthScore < 80
        ? "degraded"
        : "healthy";

  const critCount = findings.filter((f) => f.severity === "critical").length;
  const warnCount = findings.filter((f) => f.severity === "warn").length;
  const cacheLabel = cacheHitRate !== null ? `，缓存命中 ${(cacheHitRate * 100).toFixed(0)}%` : "";

  let summary: string;
  if (grade === "failed") {
    const primaryTitle = findings[0]?.title ?? trace.failureSummary ?? "运行异常";
    summary = `运行异常（${healthScore} 分）：检出 ${critCount} 项严重问题${warnCount > 0 ? `与 ${warnCount} 项告警` : ""}，首要问题：${primaryTitle}。`;
  } else if (grade === "degraded") {
    const topTitles = findings
      .filter((f) => f.severity !== "info")
      .slice(0, 2)
      .map((f) => f.title)
      .join("；");
    summary = `运行存在性能或质量隐患（${healthScore} 分）：检出 ${warnCount} 项告警${topTitles ? `（${topTitles}）` : ""}，总耗时 ${formatDurationCompact(totalDurationMs)}。`;
  } else {
    const hintSuffix = warnCount > 0 ? `（含 ${warnCount} 项轻微优化提示）` : "";
    summary = `运行健康（${healthScore} 分）：${trace.turnCount} 轮执行、${trace.toolCalls} 次工具全部通过，总耗时 ${formatDurationCompact(totalDurationMs)}${cacheLabel}${hintSuffix}。`;
  }

  return {
    traceId: trace.traceId,
    runId: trace.runId ?? trace.traceId,
    healthScore,
    grade,
    summary,
    breakdown,
    findings,
    generatedAt: new Date().toISOString()
  };
}
