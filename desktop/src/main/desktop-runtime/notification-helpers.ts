import fs from "node:fs";
import type {
  AgentStreamEvent,
  NotificationDispatchInput,
  NotificationDispatchResult
} from "../../shared/protocol.js";
import type { ScheduleExecutionResult } from "../schedule-runner.js";

function parseSessionUsageLine(line: string): {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
} | null {
  try {
    const rec = JSON.parse(line) as Record<string, any>;
    const msg = rec.type === "message" && rec.message ? rec.message : rec;
    if (!msg || msg.role !== "assistant" || !msg.usage) return null;
    const u = msg.usage as Record<string, any>;
    return {
      costUsd: Math.max(0, Number(u.cost?.total ?? 0) || 0),
      inputTokens: Math.max(0, Number(u.inputTokens ?? u.input ?? 0) || 0),
      outputTokens: Math.max(0, Number(u.outputTokens ?? u.output ?? 0) || 0)
    };
  } catch {
    return null;
  }
}

export function readSessionUsageMetricsSafe(sessionPath?: string): ScheduleExecutionResult {
  if (!sessionPath || !fs.existsSync(sessionPath)) {
    return { costUsd: 0 };
  }
  try {
    const st = fs.statSync(sessionPath);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) {
      return { costUsd: 0 };
    }
    const lines = fs.readFileSync(sessionPath, "utf8").split(/\r?\n/);
    let costUsd = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      const usage = parseSessionUsageLine(line);
      if (!usage) continue;
      costUsd += usage.costUsd;
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    }
    return {
      costUsd: Number(costUsd.toFixed(6)),
      ...(inputTokens > 0 ? { inputTokens: Math.floor(inputTokens) } : {}),
      ...(outputTokens > 0 ? { outputTokens: Math.floor(outputTokens) } : {})
    };
  } catch {
    return { costUsd: 0 };
  }
}

export class AgentNotificationDispatcher {
  private readonly recentNotifiedErrors = new Map<string, number>();

  async handleEvent(
    event: AgentStreamEvent,
    dispatch: (input: NotificationDispatchInput) => Promise<NotificationDispatchResult>
  ): Promise<void> {
    try {
      if (event.type === "agent_end") {
        await dispatch({
          event: "agentCompleted",
          title: "Equaxis · 任务已完成",
          body: `会话 ${event.sessionId.slice(0, 8)} 已完成当前回复`,
          sessionId: event.sessionId
        });
        return;
      }
      if (event.type === "approval_requested") {
        const toolName = event.approval?.toolName || "工具调用";
        const summary = event.approval?.summary || "需要你的审批确认";
        await dispatch({
          event: "approvalRequested",
          title: `Equaxis · 等待审批 (${toolName})`,
          body: summary,
          sessionId: event.sessionId
        });
        return;
      }
      if (event.type === "error") {
        const msg = String(event.message ?? "执行异常").trim() || "执行异常";
        const dedupKey = `${event.sessionId}:${msg.slice(0, 120)}`;
        const now = Date.now();
        const prevAt = this.recentNotifiedErrors.get(dedupKey) ?? 0;
        if (now - prevAt < 5000) return;
        this.recentNotifiedErrors.set(dedupKey, now);
        if (this.recentNotifiedErrors.size > 64) {
          for (const [k, ts] of this.recentNotifiedErrors) {
            if (now - ts > 60_000) this.recentNotifiedErrors.delete(k);
          }
        }
        await dispatch({
          event: "agentError",
          title: "Equaxis · 执行失败",
          body: msg,
          sessionId: event.sessionId
        });
      }
    } catch (err) {
      // best-effort notifications must never disrupt runtime event loop
      console.warn(
        "[desktop-runtime] notification dispatch error:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}
