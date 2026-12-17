import type { AskUserToolData, ChatMessage, ToolExecutionCard } from "@shared/protocol";
import type { TranslatorFn } from "./i18n";

export function sumTurnUsage(messages: readonly ChatMessage[]) {
  const result = {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0};
  let costUsd: number | undefined;
  for (const {usage} of messages) {
    if (!usage) continue;
    for (const key of Object.keys(result) as Array<keyof typeof result>) {
      result[key] += Math.max(0, Number(usage[key]) || 0);
    }
    if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
      costUsd = (costUsd ?? 0) + Math.max(0, usage.costUsd);
    }
  }
  return result.totalTokens > 0 ? { ...result, costUsd } : undefined;
}

export interface TurnWorkSummaryStats {
  commandCount: number;
  editedFileCount: number;
  createdFileCount: number;
  inspectCount: number;
  failedCount: number;
  deniedCount?: number;
  abortedCount?: number;
  diffAdded: number;
  diffRemoved: number;
  totalTools: number;
  activeToolName?: string;
}

export interface AssistantTurnGroup {
  id: string;
  messages: readonly ChatMessage[];
  processSteps: readonly ChatMessage[];
  finalMessage: ChatMessage | null;
  finalMessageIds: readonly string[];
  lastMessage: ChatMessage;
  memberMessageIds: readonly string[];
  isActive: boolean;
  hasPendingApproval: boolean;
  hasProcess: boolean;
  elapsedMs: number;
  stepCount: number;
  toolCount: number;
}

const BOOKKEEPING_TOOL_NAMES = new Set([
  "memory",
  "todo_write",
  "task_update",
  "task_list",
  "wiki_write",
  "wiki_update"
]);

/** 判断助手消息是否仅包含记忆/任务清单等后台记账类工具调用 */
export function isBookkeepingOnlyMessage(msg: ChatMessage): boolean {
  if (!Array.isArray(msg.tools) || msg.tools.length === 0) return false;
  return msg.tools.every((tool) =>
    BOOKKEEPING_TOOL_NAMES.has(String(tool?.name ?? "").trim().toLowerCase())
  );
}

/** 识别明显属于正式正文回答（而非简短过渡旁白）的助手文本 */
export function isSubstantiveAnswerText(text?: string | null): boolean {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return false;
  if (/\r?\n\s*\r?\n/.test(trimmed)) return true;
  if (/^#{1,6}\s+\S/m.test(trimmed)) return true;
  if (/^\s*(?:[-*+•]|\d+[.)])\s+\S/m.test(trimmed)) return true;
  if (/```/.test(trimmed)) return true;
  if (/^\s*\|?[\s:-]+\|[\s|:-]*$/m.test(trimmed)) return true;
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length >= 3) return true;
  return trimmed.length >= 120;
}

export type ChatDisplayItem =
  | {
      kind: "message";
      id: string;
      message: ChatMessage;
      sourceIndices: readonly number[];
    }
  | {
      kind: "assistant_turn";
      id: string;
      group: AssistantTurnGroup;
      sourceIndices: readonly number[];
    };

export const COMPACT_THINKING_INLINE_LIMIT = 96;

/**
 * 提取思考正文的首条可读摘要，避免展开工作流时只看到千篇一律的“思考过程”。
 */
export function extractThinkingPreview(thinking?: string | null, maxChars = 76): string {
  const raw = typeof thinking === "string" ? thinking.trim() : "";
  if (!raw) return "";

  const lines = raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+•]\s+|\d+[.)]\s+)/, "")
        .replace(/[*_`~]/g, "")
        .trim()
    )
    .filter(Boolean);

  const normalized = lines.join(" ").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;

  const sliced = normalized.slice(0, maxChars);
  const minStopIdx = Math.max(8, Math.floor(maxChars * 0.4));
  // 优先在句子末尾标点（避免截断 index.ts 等文件名中的点号）处收尾
  let bestPunctEnd = -1;
  for (const m of sliced.matchAll(/(?:[。！？；!?]|\.(?=\s|$))/g)) {
    const idx = m.index ?? -1;
    if (idx >= minStopIdx) {
      bestPunctEnd = idx + 1;
    }
  }
  if (bestPunctEnd > 0) {
    return `${sliced.slice(0, bestPunctEnd).trimEnd()}…`;
  }
  const spaceIdx = sliced.lastIndexOf(" ");
  if (spaceIdx >= Math.floor(maxChars * 0.55)) {
    return `${sliced.slice(0, spaceIdx).trimEnd()}…`;
  }
  return `${sliced.trimEnd()}…`;
}

/** 判定思考文本在多步时间线中是否足够简短，适合免折叠直接内联展示 */
export function isShortCompactThinking(thinking?: string | null): boolean {
  const raw = typeof thinking === "string" ? thinking.trim() : "";
  if (!raw || raw.length > COMPACT_THINKING_INLINE_LIMIT) return false;
  const nonEmptyLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return nonEmptyLines.length <= 2;
}

/** 将回合累计耗时格式化为“已运行 X 秒 / 分钟”标签 */
export function formatWorkedDurationLabel(elapsedMs: number, t: TranslatorFn): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 1000) {
    return t("chatTools.workedForLessThanSec");
  }
  if (elapsedMs < 60_000) {
    return t("chatTools.workedForSeconds", {
      seconds: Math.max(1, Math.round(elapsedMs / 1000))
    });
  }
  return t("chatTools.workedForMinutes", {
    minutes: Math.max(1, Math.round(elapsedMs / 60_000))
  });
}

/**
 * 将连续的多段 `assistant` 过程消息聚合为单条可折叠时间线回合；
 * 非连续消息（`user` / `system`）与无需折叠的单条纯助手消息保持原样输出。
 */
export function groupMessagesIntoTurnItems(
  messages: readonly ChatMessage[],
  options?: { isSessionRunning?: boolean }
): ChatDisplayItem[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const items: ChatDisplayItem[] = [];
  const sessionRunning = Boolean(options?.isSessionRunning);

  let i = 0;
  while (i < messages.length) {
    const current = messages[i];
    if (!current || current.role !== "assistant") {
      if (current) {
        items.push({
          kind: "message",
          id: current.id,
          message: current,
          sourceIndices: [i]
        });
      }
      i += 1;
      continue;
    }

    const start = i;
    while (i + 1 < messages.length && messages[i + 1]?.role === "assistant") {
      i += 1;
    }
    const end = i;
    const run = messages.slice(start, end + 1);
    const sourceIndices = run.map((_, offset) => start + offset);

    const first = run[0];
    const last = run[run.length - 1];
    const isLastRun = end === messages.length - 1;
    const hasPendingApproval = run.some((m) =>
      Boolean(m.tools?.some((tool: ToolExecutionCard) => tool.approval?.status === "pending"))
    );
    const hasRunningTool = run.some((m) =>
      Boolean(m.tools?.some((tool: ToolExecutionCard) => tool.status === "running"))
    );
    const anyStreaming = run.some((m) => Boolean(m.streaming));
    const isActive =
      anyStreaming || hasRunningTool || hasPendingApproval || (sessionRunning && isLastRun);

    const lastHasTools = Boolean(last.tools && last.tools.length > 0);
    const lastHasText = Boolean(last.text && last.text.trim().length > 0);
    const hasStandaloneFinal = lastHasText && !lastHasTools;
    const lastHasThinking = Boolean(last.thinking && last.thinking.trim().length > 0);

    if (run.length === 1 && !(hasStandaloneFinal && lastHasThinking)) {
      items.push({
        kind: "message",
        id: first.id,
        message: first,
        sourceIndices
      });
      i += 1;
      continue;
    }

    // Codex 式分步展示：中间带工具步骤保留各自正文在 processSteps 中按时间穿插展示（绝不堆叠成一坨），
    // 仅将尾部最终回答（含尾随纯记账工具正文与短收尾前的实质长正文）提升为外层 finalMessage，完成后自动折叠中间过程
    const promotedSet = new Set<number>();
    if (hasStandaloneFinal) {
      promotedSet.add(run.length - 1);
    }

    // 规则 1：从尾部向前扫描连续无工具或纯记账工具消息，将伴随/前面的正式回答正文提升出折叠盒
    let scanIdx = hasStandaloneFinal ? run.length - 2 : run.length - 1;
    while (scanIdx >= 0) {
      const candidate = run[scanIdx];
      if (!candidate) break;
      const hasTools = Boolean(candidate.tools && candidate.tools.length > 0);
      if (!hasTools || isBookkeepingOnlyMessage(candidate)) {
        if (candidate.text && candidate.text.trim().length > 0) {
          promotedSet.add(scanIdx);
        }
        scanIdx -= 1;
        continue;
      }
      break;
    }

    // 规则 2：若末尾仅一句简短收尾而紧邻前一步带实质长正文，或末条含非记账工具但自身是实质正文，一并提升避免整段回答被吞
    if (hasStandaloneFinal && !isSubstantiveAnswerText(last.text) && promotedSet.size > 0) {
      const minPromoted = Math.min(...promotedSet);
      const prevIdx = minPromoted - 1;
      if (prevIdx >= 0 && isSubstantiveAnswerText(run[prevIdx]?.text)) {
        promotedSet.add(prevIdx);
      }
    }
    if (promotedSet.size === 0 && lastHasText && isSubstantiveAnswerText(last.text)) {
      promotedSet.add(run.length - 1);
    }

    const promotedIndices = [...promotedSet].sort((a, b) => a - b);

    const processSteps: ChatMessage[] = [];
    for (let idx = 0; idx < run.length; idx += 1) {
      const stepMsg = run[idx];
      if (!stepMsg) continue;
      if (!promotedSet.has(idx)) {
        processSteps.push(stepMsg);
        continue;
      }
      const msgHasTools = Boolean(stepMsg.tools && stepMsg.tools.length > 0);
      const msgHasThinking = Boolean(stepMsg.thinking && stepMsg.thinking.trim().length > 0);
      if (msgHasTools || msgHasThinking) {
        processSteps.push({
          ...stepMsg,
          id: msgHasTools ? `${stepMsg.id}__process` : `${stepMsg.id}__thinking`,
          text: ""
        });
      }
    }

    let finalMessage: ChatMessage | null = null;
    let finalMessageIds: string[] = [];
    if (promotedIndices.length === 1 && promotedIndices[0] === run.length - 1 && hasStandaloneFinal) {
      finalMessage = last;
      finalMessageIds = [last.id];
    } else if (promotedIndices.length > 0) {
      const mergedText = promotedIndices
        .map((idx) => (run[idx]?.text ?? "").trim())
        .filter((part) => part.length > 0)
        .join("\n\n");
      if (mergedText) {
        finalMessage = {
          ...last,
          text: mergedText,
          tools: undefined,
          thinking: undefined
        };
        finalMessageIds = promotedIndices.map((idx) => run[idx].id);
      }
    }

    let toolDurationSumMs = 0;
    let toolCount = 0;
    for (const stepMsg of run) {
      if (!stepMsg.tools) continue;
      toolCount += stepMsg.tools.length;
      for (const tool of stepMsg.tools) {
        if (typeof tool.durationMs === "number" && Number.isFinite(tool.durationMs) && tool.durationMs > 0) {
          toolDurationSumMs += tool.durationMs;
        }
      }
    }

    const firstTs = typeof first.timestamp === "number" && Number.isFinite(first.timestamp) ? first.timestamp : 0;
    const lastTs = typeof last.timestamp === "number" && Number.isFinite(last.timestamp) ? last.timestamp : 0;
    const tsSpanMs = Math.max(0, lastTs - firstTs);
    const elapsedMs = Math.max(tsSpanMs, toolDurationSumMs);

    items.push({
      kind: "assistant_turn",
      id: first.id,
      group: {
        id: first.id,
        messages: run,
        processSteps,
        finalMessage,
        finalMessageIds,
        lastMessage: last,
        memberMessageIds: run.map((m) => m.id),
        isActive,
        hasPendingApproval,
        hasProcess: processSteps.length > 0,
        elapsedMs,
        stepCount: processSteps.length,
        toolCount
      },
      sourceIndices
    });
    i += 1;
  }

  return items;
}

/**
 * 汇总单个助手回合的动作明细：命令执行次数、去重编辑/创建文件数、失败数与代码增删行数。
 */
export function summarizeTurnWorkStats(group: AssistantTurnGroup): TurnWorkSummaryStats {
  let commandCount = 0;
  let inspectCount = 0;
  let failedCount = 0;
  let deniedCount = 0;
  let abortedCount = 0;
  let diffAdded = 0;
  let diffRemoved = 0;
  let totalTools = 0;
  let activeToolName: string | undefined;
  const editedFiles = new Set<string>();
  const createdFiles = new Set<string>();

  for (const stepMsg of group.messages) {
    if (!stepMsg.tools) continue;
    for (const tool of stepMsg.tools) {
      totalTools += 1;
      const lowerName = tool.name.toLowerCase();
      const approval = tool.approval?.status;
      if (approval === "cancelled") {
        abortedCount += 1;
        continue;
      }
      if (approval === "timeout") {
        failedCount += 1;
        continue;
      }
      // Historical JSONL can contain only the harness result, without the live approval event.
      if (approval === "denied" || tool.approval?.decision === "deny" ||
          (tool.status === "error" && /^Reliability Harness: (?:(?:low|medium|high)-risk|blocked) action denied by user\s*$/i.test(tool.output ?? ""))) {
        deniedCount += 1;
        continue;
      }
      if (tool.status === "aborted") {
        abortedCount += 1;
        continue;
      }
      if (tool.status === "running") {
        activeToolName = tool.name;
      }
      if (tool.status === "error") {
        failedCount += 1;
      }
      if (/^(?:bash|shell|powershell|pwsh|run_command)$/.test(lowerName)) {
        commandCount += 1;
      }
      // Preview diffs are available before the command is authorized or finished.
      if (tool.status !== "done" || approval === "pending") continue;
      if (/^(?:edit|edit_file|multi_edit|patch)$/.test(lowerName)) {
        editedFiles.add(tool.filePath || tool.argsSummary || tool.id);
      } else if (/^(?:write|write_file|create_file)$/.test(lowerName)) {
        createdFiles.add(tool.filePath || tool.argsSummary || tool.id);
      } else if (
        /^(?:read|read_file|grep|find|ls|glob|web_search|web_crawl|lsp_query|code_graph|ast_|tool_search|mcp_)/.test(
          lowerName
        )
      ) {
        inspectCount += 1;
      }
      if (typeof tool.diffAdded === "number" && Number.isFinite(tool.diffAdded)) {
        diffAdded += tool.diffAdded;
      }
      if (typeof tool.diffRemoved === "number" && Number.isFinite(tool.diffRemoved)) {
        diffRemoved += tool.diffRemoved;
      }
    }
  }

  return {
    commandCount,
    editedFileCount: editedFiles.size,
    createdFileCount: createdFiles.size,
    inspectCount,
    failedCount,
    ...(deniedCount ? { deniedCount } : {}),
    ...(abortedCount ? { abortedCount } : {}),
    diffAdded,
    diffRemoved,
    totalTools,
    ...(activeToolName ? { activeToolName } : {})
  };
}

/**
 * 从消息集合中提取已完成的 `ask_user` 问答记录，用于在助手消息流展示紧凑问答卡片。
 */
export function extractCompletedAskUserItems(
  messages: readonly ChatMessage[]
): AskUserToolData[] {
  const items: AskUserToolData[] = [];
  for (const msg of messages) {
    if (!msg.tools) continue;
    for (const tool of msg.tools) {
      if (tool.name !== "ask_user" || tool.status === "running") continue;
      if (tool.askUser && tool.askUser.question) {
        items.push(tool.askUser);
      }
    }
  }
  return items;
}

/** 建立原始消息下标到聚合展示项下标的映射，供页内搜索定位复用 */
export function buildMessageIndexToDisplayIndex(
  items: readonly ChatDisplayItem[]
): Map<number, number> {
  const map = new Map<number, number>();
  items.forEach((item, displayIdx) => {
    for (const srcIdx of item.sourceIndices) {
      map.set(srcIdx, displayIdx);
    }
  });
  return map;
}

/** 提取助手展示项的原始 `modelLabel`，非助手项返回 `undefined` */
export function getDisplayItemModelLabel(item?: ChatDisplayItem | null): string | undefined {
  if (!item) return undefined;
  if (item.kind === "assistant_turn") {
    return (
      item.group.lastMessage.modelLabel ||
      item.group.messages.find((m) => Boolean(m.modelLabel))?.modelLabel ||
      undefined
    );
  }
  if (item.message.role === "assistant") {
    return item.message.modelLabel || undefined;
  }
  return undefined;
}

/** 向前查找最近一条助手展示项的 `modelLabel`，用于连续同模型回复的头部降噪 */
export function findPreviousAssistantModelLabel(
  items: readonly ChatDisplayItem[],
  index: number
): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = items[i];
    if (!candidate) continue;
    if (candidate.kind === "assistant_turn" || candidate.message.role === "assistant") {
      return getDisplayItemModelLabel(candidate);
    }
  }
  return undefined;
}

/**
 * 判断助手回合是否属于已完成、无工具调用、仅含纯思考文本的轻量回合：
 * 满足条件且折叠态时可将折叠开关内联至消息头同一行，避免短回复被独立“已运行 < 1 秒”行撑开。
 */
export function isCompactInlineThinkingTurn(
  group: AssistantTurnGroup,
  options?: { verbosity?: string; defaultView?: string; hasProcessFindHit?: boolean }
): boolean {
  if (!group.hasProcess || group.isActive || !group.finalMessage) return false;
  if (group.hasPendingApproval || options?.hasProcessFindHit) return false;
  if (group.toolCount > 0) return false;
  if (
    options?.verbosity === "verbose" ||
    options?.defaultView === "verbose" ||
    options?.defaultView === "thinking"
  ) {
    return false;
  }
  return (
    group.processSteps.length > 0 &&
    group.processSteps.every(
      (step) =>
        Boolean(step.thinking && step.thinking.trim().length > 0) &&
        !(step.tools && step.tools.length > 0) &&
        !(step.text && step.text.trim().length > 0)
    )
  );
}
