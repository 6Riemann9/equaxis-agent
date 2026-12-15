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

interface SessionTurnNotificationState {
  hadFatalError: boolean;
  hadAborted: boolean;
  inAutoRetry: boolean;
  retryAttemptErrored: boolean;
  lastRetryError?: string;
  pendingError?: {
    message: string;
    dispatch: (input: NotificationDispatchInput) => Promise<NotificationDispatchResult>;
    timer: ReturnType<typeof setTimeout>;
  };
  updatedAt: number;
}

const DEFAULT_ERROR_DEFER_MS = 60;
const RETRY_CANCELLED_RE = /^retry cancelled$/i;

export class AgentNotificationDispatcher {
  private readonly recentNotifiedErrors = new Map<string, number>();
  private readonly turnStates = new Map<string, SessionTurnNotificationState>();
  private readonly errorDeferMs: number;

  constructor(options?: { errorDeferMs?: number }) {
    this.errorDeferMs =
      typeof options?.errorDeferMs === "number" &&
      Number.isFinite(options.errorDeferMs) &&
      options.errorDeferMs >= 0
        ? Math.floor(options.errorDeferMs)
        : DEFAULT_ERROR_DEFER_MS;
  }

  private getOrCreateTurnState(sessionId: string): SessionTurnNotificationState {
    const now = Date.now();
    let state = this.turnStates.get(sessionId);
    if (!state) {
      state = {
        hadFatalError: false,
        hadAborted: false,
        inAutoRetry: false,
        retryAttemptErrored: false,
        updatedAt: now
      };
      this.turnStates.set(sessionId, state);
      if (this.turnStates.size > 64) {
        for (const [sid, entry] of this.turnStates) {
          if (sid !== sessionId && !entry.pendingError && now - entry.updatedAt > 300_000) {
            this.turnStates.delete(sid);
          }
        }
      }
    } else {
      state.updatedAt = now;
    }
    return state;
  }

  private cancelPendingError(state: SessionTurnNotificationState): string | undefined {
    const pending = state.pendingError;
    if (!pending) return undefined;
    clearTimeout(pending.timer);
    state.pendingError = undefined;
    return pending.message;
  }

  private resetTurnOutcome(state: SessionTurnNotificationState): void {
    this.cancelPendingError(state);
    state.hadFatalError = false;
    state.hadAborted = false;
    state.inAutoRetry = false;
    state.retryAttemptErrored = false;
    state.lastRetryError = undefined;
  }

  private async dispatchErrorDeduped(
    sessionId: string,
    rawMessage: string,
    dispatch: (input: NotificationDispatchInput) => Promise<NotificationDispatchResult>
  ): Promise<void> {
    const msg = String(rawMessage || "执行异常").trim() || "执行异常";
    const dedupKey = `${sessionId}:${msg.slice(0, 120)}`;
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
      sessionId
    });
  }

  private async flushPendingError(sessionId: string): Promise<void> {
    const state = this.turnStates.get(sessionId);
    const pending = state?.pendingError;
    if (!state || !pending) return;
    clearTimeout(pending.timer);
    state.pendingError = undefined;
    try {
      await this.dispatchErrorDeduped(sessionId, pending.message, pending.dispatch);
    } catch (err) {
      console.warn(
        "[desktop-runtime] deferred notification dispatch error:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  dispose(): void {
    for (const state of this.turnStates.values()) {
      this.cancelPendingError(state);
    }
    this.turnStates.clear();
  }

  async handleEvent(
    event: AgentStreamEvent,
    dispatch: (input: NotificationDispatchInput) => Promise<NotificationDispatchResult>
  ): Promise<void> {
    try {
      const sessionId = event.sessionId;
      const state = this.getOrCreateTurnState(sessionId);

      if (event.type === "status") {
        if (event.isRunning) {
          if (state.inAutoRetry) {
            state.retryAttemptErrored = false;
          } else {
            this.resetTurnOutcome(state);
          }
        } else {
          await this.flushPendingError(sessionId);
          this.resetTurnOutcome(state);
        }
        return;
      }

      if (event.type === "message_start") {
        if (state.inAutoRetry) {
          state.retryAttemptErrored = false;
        }
        return;
      }

      if (event.type === "message_end") {
        if (event.aborted) {
          this.cancelPendingError(state);
          state.hadAborted = true;
          state.inAutoRetry = false;
          state.retryAttemptErrored = false;
        }
        return;
      }

      if (event.type === "tool_end") {
        if (event.status === "aborted") {
          this.cancelPendingError(state);
          state.hadAborted = true;
        }
        return;
      }

      if (event.type === "auto_retry_start") {
        const prevPendingMsg = this.cancelPendingError(state);
        state.inAutoRetry = true;
        state.hadFatalError = false;
        state.retryAttemptErrored = false;
        state.lastRetryError =
          event.errorMessage?.trim() || prevPendingMsg || state.lastRetryError;
        return;
      }

      if (event.type === "auto_retry_end") {
        this.cancelPendingError(state);
        const wasRetrying = state.inAutoRetry;
        state.inAutoRetry = false;
        state.retryAttemptErrored = false;
        if (event.success) {
          state.hadFatalError = false;
          state.lastRetryError = undefined;
          return;
        }
        const finalErr = String(
          event.errorMessage ?? event.finalError ?? state.lastRetryError ?? ""
        ).trim();
        state.lastRetryError = undefined;
        if (state.hadAborted || RETRY_CANCELLED_RE.test(finalErr)) {
          state.hadAborted = true;
          return;
        }
        state.hadFatalError = true;
        if (finalErr || wasRetrying) {
          await this.dispatchErrorDeduped(sessionId, finalErr || "执行异常", dispatch);
        }
        return;
      }

      if (event.type === "agent_end") {
        if (event.willRetry) {
          const prevPendingMsg = this.cancelPendingError(state);
          state.inAutoRetry = true;
          state.hadFatalError = false;
          state.retryAttemptErrored = false;
          if (prevPendingMsg) state.lastRetryError = prevPendingMsg;
          return;
        }
        if (state.pendingError) {
          await this.flushPendingError(sessionId);
        }
        if (state.inAutoRetry && state.retryAttemptErrored) {
          const finalErr = state.lastRetryError || "执行异常";
          state.inAutoRetry = false;
          state.retryAttemptErrored = false;
          state.lastRetryError = undefined;
          if (!state.hadAborted) {
            state.hadFatalError = true;
            await this.dispatchErrorDeduped(sessionId, finalErr, dispatch);
          }
        }
        const suppressCompleted = state.hadFatalError || state.hadAborted;
        this.resetTurnOutcome(state);
        if (suppressCompleted) {
          return;
        }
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
        if (state.hadAborted || RETRY_CANCELLED_RE.test(msg)) {
          return;
        }
        if (state.inAutoRetry) {
          state.lastRetryError = msg;
          state.retryAttemptErrored = true;
          return;
        }
        this.cancelPendingError(state);
        state.hadFatalError = true;
        if (this.errorDeferMs <= 0) {
          await this.dispatchErrorDeduped(sessionId, msg, dispatch);
          return;
        }
        const timer = setTimeout(() => {
          void this.flushPendingError(sessionId);
        }, this.errorDeferMs);
        timer.unref?.();
        state.pendingError = { message: msg, dispatch, timer };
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
