/**
 * 推导当前会话实时活动状态与耗时格式化工具（零 DOM/React 依赖）。
 */
import type { ChatMessage } from "@shared/protocol";

export type AgentActivityPhase = "waiting" | "thinking" | "tool" | "writing";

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

/**
 * 根据会话运行标记与消息流，推导全局底部活动指示条应展示的实时阶段与细节。
 */
export function deriveAgentActivity(options: {
  isRunning: boolean;
  messages: readonly ChatMessage[];
  locale: "zh" | "en";
}): AgentActivitySnapshot | null {
  const { isRunning, messages, locale } = options;
  if (!isRunning) return null;

  const isZh = locale === "zh";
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

  if (!latestAssistant) {
    return {
      phase: "waiting",
      label: isZh ? "正在等待模型响应…" : "Waiting for model response…",
      startedAt: fallbackStart
    };
  }

  const tools = latestAssistant.tools ?? [];
  let runningTool = null;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    if (tools[i]?.status === "running") {
      runningTool = tools[i];
      break;
    }
  }

  if (runningTool) {
    return {
      phase: "tool",
      label: isZh ? `正在执行工具 ${runningTool.name}` : `Running ${runningTool.name}`,
      ...(runningTool.argsSummary ? { detail: runningTool.argsSummary } : {}),
      toolName: runningTool.name,
      startedAt: runningTool.startedAt ?? latestAssistant.timestamp ?? fallbackStart
    };
  }

  if (latestAssistant.streaming && latestAssistant.text.trim().length > 0) {
    return {
      phase: "writing",
      label: isZh ? "正在生成回复…" : "Generating response…",
      startedAt: latestAssistant.timestamp ?? fallbackStart
    };
  }

  // 若本轮已包含执行完的工具且尚未切换至下一条 assistant 消息，优先提示等待下一轮模型响应
  if (tools.length > 0) {
    return {
      phase: "waiting",
      label: isZh ? "工具执行完成，正在等待模型继续…" : "Tool finished, waiting for next step…",
      startedAt: latestAssistant.timestamp ?? fallbackStart
    };
  }

  if (latestAssistant.streaming && (latestAssistant.thinking ?? "").trim().length > 0) {
    return {
      phase: "thinking",
      label: isZh ? "正在深度思考…" : "Thinking…",
      startedAt: latestAssistant.timestamp ?? fallbackStart
    };
  }

  return {
    phase: "waiting",
    label: isZh ? "正在等待模型响应…" : "Waiting for model response…",
    startedAt: fallbackStart
  };
}
