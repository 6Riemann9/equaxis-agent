/**
 * 推导当前会话实时活动状态与耗时格式化工具（零 DOM/React 依赖）。
 */
import type { ChatMessage } from "@shared/protocol";
import { createTranslator } from "./i18n";

export type AgentActivityPhase = "waiting" | "thinking" | "tool" | "writing" | "stopping";

export interface AgentActivitySnapshot {
  phase: AgentActivityPhase;
  label: string;
  detail?: string;
  toolName?: string;
  startedAt: number;
}

/**
 * 将毫秒耗时格式化为紧凑易读字符串。
 */
export function formatElapsedCompact(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  if (safe < 1000) return `${safe}ms`;
  const totalSec = safe / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function findLastRunningTool(tools: ChatMessage["tools"]): NonNullable<ChatMessage["tools"]>[number] | null {
  const list = tools ?? [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.status === "running") {
      return list[i];
    }
  }
  return null;
}

/**
 * 根据会话运行标记与消息流，推导全局底部活动指示条应展示的实时阶段与细节。
 */
export function deriveAgentActivity(options: {
  isRunning: boolean;
  isStopping?: boolean;
  messages: readonly ChatMessage[];
  locale: "zh" | "en";
}): AgentActivitySnapshot | null {
  const { isRunning, isStopping = false, messages, locale } = options;
  if (!isRunning && !isStopping) return null;

  const t = createTranslator(locale);
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  let latestAssistant: ChatMessage | null = null;
  for (let i = messages.length - 1; i > lastUserIdx; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      latestAssistant = msg;
      break;
    }
  }

  const fallbackStart =
    latestAssistant?.timestamp ??
    (lastUserIdx >= 0 ? messages[lastUserIdx]?.timestamp : undefined) ??
    Date.now();

  if (isStopping) {
    return {
      phase: "stopping",
      label: t("activity.stopping"),
      startedAt: fallbackStart
    };
  }

  if (!latestAssistant) {
    for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
      const prevMsg = messages[i];
      if (prevMsg?.role !== "assistant") continue;
      const runningPrevTool = findLastRunningTool(prevMsg.tools);
      if (runningPrevTool) {
        return {
          phase: "tool",
          label: t("activity.runningTool", { name: runningPrevTool.name }),
          ...(runningPrevTool.argsSummary ? { detail: runningPrevTool.argsSummary } : {}),
          toolName: runningPrevTool.name,
          startedAt: runningPrevTool.startedAt ?? prevMsg.timestamp ?? fallbackStart
        };
      }
      break;
    }
    return {
      phase: "waiting",
      label: t("activity.waitingModel"),
      startedAt: fallbackStart
    };
  }

  const tools = latestAssistant.tools ?? [];
  const runningTool = findLastRunningTool(tools);

  if (runningTool) {
    return {
      phase: "tool",
      label: t("activity.runningTool", { name: runningTool.name }),
      ...(runningTool.argsSummary ? { detail: runningTool.argsSummary } : {}),
      toolName: runningTool.name,
      startedAt: runningTool.startedAt ?? latestAssistant.timestamp ?? fallbackStart
    };
  }

  if (latestAssistant.streaming && latestAssistant.text.trim().length > 0) {
    return {
      phase: "writing",
      label: t("activity.writing"),
      startedAt: latestAssistant.timestamp ?? fallbackStart
    };
  }

  // 若本轮已包含执行完的工具且尚未切换至下一条 assistant 消息，优先提示等待下一轮模型响应
  if (tools.length > 0) {
    return {
      phase: "waiting",
      label: t("activity.toolFinished"),
      startedAt: latestAssistant.timestamp ?? fallbackStart
    };
  }

  if (latestAssistant.streaming && (latestAssistant.thinking ?? "").trim().length > 0) {
    return {
      phase: "thinking",
      label: t("activity.thinking"),
      startedAt: latestAssistant.timestamp ?? fallbackStart
    };
  }

  return {
    phase: "waiting",
    label: t("activity.waitingModel"),
    startedAt: fallbackStart
  };
}
