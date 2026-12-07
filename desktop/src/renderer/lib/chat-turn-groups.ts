import type { ChatMessage, ToolExecutionCard } from "@shared/protocol";
import type { TranslatorFn } from "./i18n";

export interface AssistantTurnGroup {
  id: string;
  messages: readonly ChatMessage[];
  processSteps: readonly ChatMessage[];
  finalMessage: ChatMessage | null;
  lastMessage: ChatMessage;
  memberMessageIds: readonly string[];
  isActive: boolean;
  hasPendingApproval: boolean;
  hasProcess: boolean;
  elapsedMs: number;
  stepCount: number;
  toolCount: number;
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

    let processSteps: ChatMessage[];
    let finalMessage: ChatMessage | null;
    if (hasStandaloneFinal) {
      const preceding = run.slice(0, -1);
      processSteps = lastHasThinking
        ? [...preceding, { ...last, id: `${last.id}__thinking`, text: "", tools: undefined }]
        : preceding;
      finalMessage = last;
    } else {
      processSteps = [...run];
      finalMessage = null;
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
