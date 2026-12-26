import path from "node:path";
import type {
  AgentStreamEvent, ApprovalDecision, ApprovalItem, ModelDescriptor,
  PermissionMode, SessionApprovalRuleItem, SlashCommandItem, ToolExecutionCard
} from "../shared/protocol.js";
import { resolveSupportedThinkingLevels } from "../shared/thinking-levels.js";
import {
  formatCredentialHint, isCredentialErrorText,
  type AgentBackend, type AgentBackendExitEvent, type AgentBackendPromptParams,
  type AgentBackendPromptResult, type AgentBackendStartOptions, type AgentBackendState
} from "./agent-backend.js";
import { killProcessTreeSafe, resolveRepoRoot } from "./paths.js";
import { buildPiRpcCliArgs } from "./pi-cli-args.js";
import {
  ManagedPiRpcClient, StreamStallWatchdog, buildPromptDedupSignature,
  resolveNonNegativeTimeoutMs, sanitizeStartupNoticeReason
} from "./pi-rpc-transport.js";
import {
  clearPendingApprovalDialogs, getPendingApprovalsList, isApprovalDialogRequest,
  resolvePendingApprovalDialog, type ApprovalDialogHost
} from "./pi-rpc/approval-dialog.js";
import { fallbackRedactText, formatUnexpectedExitErrorMessage } from "./pi-rpc/approval-protocol-fallback.js";
import {
  getApprovalEventsProtocolDiagnostics, getApprovalEventsProtocolSource,
  isApprovalEventsProtocolLoaded, preloadApprovalEventsProtocol
} from "./pi-rpc/approval-protocol-loader.js";
import { handlePiRpcEvent, type PiRpcStreamState } from "./pi-rpc/pi-rpc-event-handler.js";
import {
  flushPendingApprovalRuleSyncs,
  revokeSessionApprovalRuleWithSync
} from "./pi-rpc/session-approval-rules.js";
import type {
  ExtensionUiResponsePayload, ParsedStructuredApprovalPayload, PendingApprovalDialogEntry,
  PiCodingAgentModule, PiRpcAdapterOptions, PiRpcClientInstance,
  StagedStructuredApprovalEntry, StructuredApprovalEventPayload, StructuredApprovalResolvedPayload
} from "./pi-rpc/types.js";

export type {
  ParsedStructuredApprovalPayload, PiCodingAgentModule, PiRpcAdapterOptions,
  PiRpcClientInstance, StructuredApprovalEventPayload, StructuredApprovalResolvedPayload
};

export {
  getApprovalEventsProtocolDiagnostics, getApprovalEventsProtocolSource,
  isApprovalDialogRequest, isApprovalEventsProtocolLoaded, preloadApprovalEventsProtocol
};

/**
 * 安全停止 Pi RpcClient：先清理未决请求定时器规避 30s timer 泄漏，再销毁管道与进程树。
 */
export async function stopRpcClientSafe(rpc: PiRpcClientInstance, repoRoot: string): Promise<void> {
  const internal = rpc as unknown as {
    pendingRequests?: Map<string, { reject?: (err: Error) => void }>;
    process?: {
      pid?: number;
      exitCode?: number | null;
      signalCode?: string | null;
      stdin?: { destroy?: () => void };
      stdout?: { destroy?: () => void };
      stderr?: { destroy?: () => void };
      once?: (event: string, listener: () => void) => void;
    } | null;
  };
  if (internal.pendingRequests instanceof Map) {
    const entries = [...internal.pendingRequests.values()];
    internal.pendingRequests.clear();
    const stopErr = new Error("RPC client stopped");
    for (const entry of entries) {
      try {
        entry?.reject?.(stopErr);
      } catch {
        // catch-ok: ignore pending request rejection callback failure while stopping RPC client
      }
    }
  }

  const proc = internal.process;
  const pid = proc?.pid;
  const closePromise =
    proc && typeof proc.once === "function" && proc.exitCode === null && proc.signalCode === null
      ? new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 600);
          proc.once!("close", done);
          proc.once!("exit", done);
        })
      : Promise.resolve();

  // 红线 #16：必须先按进程树终止，严禁先调用 legacy rpc.stop() 杀父进程导致 Windows taskkill /T 找不到父 PID 而遗留孙进程；
  // ManagedPiRpcClient.stop() 内部已按此顺序先杀进程树，直接委托以保留可注入 killProcessTreeImpl 且避免重复 taskkill
  if (
    !(rpc instanceof ManagedPiRpcClient) &&
    pid &&
    (!proc || (proc.exitCode == null && proc.signalCode == null))
  ) {
    await killProcessTreeSafe(pid, { signal: "SIGKILL", timeoutMs: 5000, repoRoot }).catch(() => {
      // catch-ok: 进程树可能已先自然退出
    });
  }

  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.resolve(rpc.stop()).catch(() => {
        // catch-ok: 已先行终止进程树时忽略底层 rpc.stop() 的收尾异常
      }),
      new Promise<void>((resolve) => {
        stopTimer = setTimeout(resolve, 1500);
      })
    ]);
  } finally {
    if (stopTimer) clearTimeout(stopTimer);
  }
  try {
    proc?.stdin?.destroy?.();
    proc?.stdout?.destroy?.();
    proc?.stderr?.destroy?.();
  } catch {
    // catch-ok: ignore stream destroy race while stopping RPC client
  }
  await closePromise;
}

function isRecoverableAbortFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Timeout waiting for (?:RPC )?response to abort|stdin is not writable|process exited|Client not started|RPC client stopped/i.test(
    msg
  );
}

/**
 * 基于 Pi `--mode rpc`（RpcClient）的 AgentBackend 实现，封装生命周期、流式事件映射与审批对话框。
 */
export class PiRpcAdapter implements AgentBackend {
  readonly kind = "pi" as const;

  private readonly repoRoot: string;
  private readonly explicitRepoRoot?: string;
  private readonly cliPathOverride?: string;
  private readonly isSandboxedFn: () => boolean;
  private readonly loadPiModuleFn?: () => Promise<PiCodingAgentModule>;

  private rpc: PiRpcClientInstance | null = null;
  private unsubscribeRpc: (() => void) | null = null;
  private sessionId = "";
  private sessionFile?: string;
  private permissionMode: PermissionMode = "default";
  private permissionModeSynced = false;
  private stopping = false;
  private thinkingLevel?: string;
  private pendingThinkingLevelUpdate: string | null = null;
  private abortPromise: Promise<void> | null = null;
  private abortEpoch = 0;
  private readonly streamState: PiRpcStreamState = {
    isRunning: false,
    currentMessageId: null,
    lastAssistantMessageId: null,
    currentModelLabel: undefined,
    agentStartCounter: 0,
    agentEndCounter: 0,
    settledCounter: 0,
    awaitingNextTurnStart: false,
    turnInProgress: false,
    interruptingForSteer: false
  };
  private readonly activeTools = new Map<string, ToolExecutionCard>();
  private readonly toolMessageByCallId = new Map<string, string>();
  private readonly pendingApprovalDialogs = new Map<string, PendingApprovalDialogEntry>();
  private readonly stagedStructuredEvents: StagedStructuredApprovalEntry[] = [];
  private readonly sessionApprovalRules: SessionApprovalRuleItem[] = [];
  private readonly pendingApprovalRuleSyncCommands: string[] = [];
  private readonly eventListeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly exitListeners = new Set<(info: AgentBackendExitEvent) => void>();

  private readonly defaultTtftTimeoutMs?: number;
  private readonly defaultStreamIdleTimeoutMs?: number;
  private readonly defaultDedupWindowMs?: number;
  private readonly autoRetryOnTtftStallDefault: boolean;

  private activeTtftTimeoutMs = 180_000;
  private activeStreamIdleTimeoutMs = 240_000;
  private isCompacting = false;
  private isAutoRetrying = false;
  private readonly stallWatchdog = new StreamStallWatchdog(
    () => ({
      ttftMs: this.activeTtftTimeoutMs,
      idleMs: this.activeStreamIdleTimeoutMs,
      paused:
        this.activeTools.size > 0 ||
        this.pendingApprovalDialogs.size > 0 ||
        this.isCompacting ||
        this.isAutoRetrying
    }),
    (waitingTtft) => this.handleStreamStall(waitingTtft)
  );
  private stallRetryCount = 0;
  private turnHadTools = false;
  private lastPromptParams: AgentBackendPromptParams | null = null;
  private lastPromptSignature: string | null = null;
  private lastPromptAt = 0;

  constructor(
    options: PiRpcAdapterOptions & {
      ttftTimeoutMs?: number;
      streamIdleTimeoutMs?: number;
      promptDedupWindowMs?: number;
      autoRetryOnTtftStall?: boolean;
    } = {}
  ) {
    this.explicitRepoRoot = options.repoRoot;
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.cliPathOverride = options.cliPath;
    this.isSandboxedFn = options.isSandboxed ?? (() => Boolean(options.sandboxed));
    this.loadPiModuleFn = options.loadPiModule;
    this.defaultTtftTimeoutMs = options.ttftTimeoutMs;
    this.defaultStreamIdleTimeoutMs = options.streamIdleTimeoutMs;
    this.defaultDedupWindowMs = options.promptDedupWindowMs;
    this.autoRetryOnTtftStallDefault = options.autoRetryOnTtftStall === true;
  }

  private lastPromptResponseSettledCounter: number | null = null;
  private lastPromptResponseEndCounter: number | null = null;
  private promptDispatchTail: Promise<void> = Promise.resolve();
  private activeModeSyncResult: { ok: boolean; mode?: string; reason?: string } | null = null;
  private pendingQueuedRecovery: {
    params: AgentBackendPromptParams;
    behavior?: "steer" | "followUp";
  } | null = null;
  private queuedRecoveryInFlight = false;

  private async loadPiModule(): Promise<PiCodingAgentModule> {
    if (this.loadPiModuleFn) {
      return await this.loadPiModuleFn();
    }
    const repoRoot = this.repoRoot;
    const onRpcResponse = (resp: { command?: string }) => {
      if (resp?.command === "prompt") {
        this.lastPromptResponseSettledCounter = this.streamState.settledCounter;
        this.lastPromptResponseEndCounter = this.streamState.agentEndCounter ?? 0;
      }
    };
    return {
      RpcClient: class extends ManagedPiRpcClient {
        constructor(options: {
          cliPath?: string;
          cwd?: string;
          env?: Record<string, string | undefined>;
          args?: string[];
        }) {
          super({ ...options, repoRoot, onRpcResponse });
        }
      } as unknown as PiCodingAgentModule["RpcClient"]
    };
  }

  onEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onExit(listener: (info: AgentBackendExitEvent) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  private resetTransientRunState(emitStopStatus = false): void {
    this.isCompacting = false;
    this.isAutoRetrying = false;
    this.stallWatchdog.endTurn();
    this.streamState.isRunning = false;
    this.streamState.turnInProgress = false;
    this.streamState.awaitingNextTurnStart = false;
    this.streamState.currentMessageId = null;
    this.streamState.interruptingForSteer = false;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    if (emitStopStatus) {
      this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
    }
  }

  private emit(event: AgentStreamEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch (err) {
        console.warn(
          `[pi-rpc-adapter] event listener error isolated: ${fallbackRedactText(
            err instanceof Error ? err.message : String(err),
            240,
            true
          )}`
        );
      }
    }
  }

  private emitExit(info: AgentBackendExitEvent): void {
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch (err) {
        console.warn(
          `[pi-rpc-adapter] exit listener error isolated: ${fallbackRedactText(
            err instanceof Error ? err.message : String(err),
            240,
            true
          )}`
        );
      }
    }
  }

  private createDialogHost(): ApprovalDialogHost {
    return {
      sessionId: this.sessionId,
      explicitRepoRoot: this.explicitRepoRoot,
      permissionMode: this.permissionMode,
      isSandboxed: this.isSandboxedFn,
      hasRunningAskUser: () =>
        [...this.activeTools.values()].some((tool) => tool.name === "ask_user"),
      pendingApprovalDialogs: this.pendingApprovalDialogs,
      stagedStructuredEvents: this.stagedStructuredEvents,
      sessionApprovalRules: this.sessionApprovalRules,
      sendExtensionUiResponse: (id, payload) => this.sendExtensionUiResponse(id, payload),
      emit: (event) => this.emit(event)
    };
  }

  private async flushPendingApprovalRules(): Promise<number> {
    return await flushPendingApprovalRuleSyncs({
      pendingCommands: this.pendingApprovalRuleSyncCommands,
      rpc: this.rpc,
      isAlive: this.isAlive(),
      isRunning: this.streamState.isRunning
    });
  }

  private async applyStartupSetting(
    kindLabel: string,
    targetLabel: string,
    retained: string,
    applyFn: () => Promise<void>,
    onApplied: () => void
  ): Promise<void> {
    try {
      await applyFn();
      onApplied();
    } catch (err) {
      const reason = sanitizeStartupNoticeReason(err instanceof Error ? err.message : String(err));
      this.emit({
        sessionId: this.sessionId,
        type: "system_notice",
        level: "warn",
        message: `Failed to apply ${kindLabel} "${targetLabel}" on start (${reason}); keeping ${retained}.`
      });
    }
  }

  private async handleStreamStall(waitingTtft: boolean): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || this.stopping) return;

    const abortEpochBefore = this.abortEpoch;
    const isSubTurn = this.turnHadTools;
    // 工具完成后的子回合超时绝不向持久 JSONL 注入伪造 `"Continue from..."` 用户消息污染上下文
    const canRetry =
      waitingTtft &&
      !isSubTurn &&
      this.stallRetryCount < 2 &&
      Boolean(this.lastPromptParams) &&
      this.autoRetryOnTtftStallDefault;
    if (canRetry) {
      // 中止阻塞流期间屏蔽 agent_end / status(false)，防止触发渲染层队列误出队与本次重试撞车
      this.streamState.interruptingForSteer = true;
      let abortErr: unknown = null;
      try {
        await rpc.abort();
      } catch (err) {
        abortErr = err;
      } finally {
        this.streamState.interruptingForSteer = false;
      }
      if (this.stopping || this.abortEpoch !== abortEpochBefore || this.rpc !== rpc) {
        return;
      }
      if (abortErr && isRecoverableAbortFailure(abortErr)) {
        await this.stop().catch(() => {
          // catch-ok: TTFT 假死且 abort 超时时强制回收卡死进程
        });
        this.emit({
          sessionId: this.sessionId,
          type: "error",
          message: "stream_stalled: abort timed out while recovering from TTFT stall; recycled hung process"
        });
        this.resetTransientRunState(true);
        this.emitExit({ code: null, signal: "SIGKILL" });
        return;
      }
      this.stallRetryCount += 1;
      this.streamState.isRunning = false;
      this.emit({
        sessionId: this.sessionId,
        type: "system_notice",
        level: "warn",
        message: `[stream_stalled] 首字输出超时 (${this.activeTtftTimeoutMs}ms 内未收到有效 token)，正在中止并自动重试（第 ${this.stallRetryCount}/2 次）`
      });
      if (this.stopping || this.abortEpoch !== abortEpochBefore || this.rpc !== rpc) {
        return;
      }
      try {
        await this.dispatchPromptInternal(this.lastPromptParams!, true);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emit({ sessionId: this.sessionId, type: "error", message: `stream_stalled: auto-retry failed (${msg})` });
      }
    } else {
      const reason = waitingTtft
        ? isSubTurn
          ? `stream_stalled: 0-token TTFT timeout after tool calls (${this.activeTtftTimeoutMs}ms) — 未自动重发，请核对上下文后通过消息气泡操作条点击「重试」或「编辑后重发」。`
          : `stream_stalled: 0-token TTFT timeout (${this.activeTtftTimeoutMs}ms) — 请求是否已受理不确定，未自动重发；请核对上下文后通过消息气泡操作条点击「重试」或「编辑后重发」。`
        : `stream_stalled: stream idle timeout (${this.activeStreamIdleTimeoutMs}ms) — 响应流中断，未自动重发；请核对已有输出后通过消息气泡操作条点击「重试」或「编辑后重发」。`;
      this.emit({ sessionId: this.sessionId, type: "error", message: reason });
      let abortErr: unknown = null;
      try {
        await rpc.abort();
      } catch (err) {
        abortErr = err;
      }
      if (this.stopping || this.abortEpoch !== abortEpochBefore || this.rpc !== rpc) {
        return;
      }
      if (abortErr && isRecoverableAbortFailure(abortErr)) {
        await this.stop().catch(() => {
          // catch-ok: 流假死且 abort 超时时强制回收卡死进程，避免残留僵尸子进程
        });
        this.resetTransientRunState(true);
        this.emitExit({ code: null, signal: "SIGKILL" });
        return;
      }
    }

    const shouldEmitStop = this.streamState.isRunning;
    this.streamState.isRunning = false;
    this.isCompacting = false;
    this.isAutoRetrying = false;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    if (shouldEmitStop) {
      this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
    }
  }

  private async requeuePreservedFollowUps(
    rpc: PiRpcClientInstance,
    followUps: readonly string[]
  ): Promise<void> {
    for (const msg of followUps) {
      if (!this.isAlive() || this.rpc !== rpc) break;
      await rpc.prompt(msg, undefined, "followUp").catch(() => {
        // catch-ok: 尽力恢复原排队 followUp 消息，单项失败不阻断其余消息与主回合
      });
    }
  }

  private extractPreservedFollowUps(
    cleared: unknown,
    excludeMessage?: string
  ): string[] {
    const rawList =
      cleared && typeof cleared === "object" && Array.isArray((cleared as { followUp?: unknown }).followUp)
        ? ((cleared as { followUp: unknown[] }).followUp as unknown[])
        : [];
    const list = rawList.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (!excludeMessage) return list;
    let removedOne = false;
    return list.filter((item) => {
      if (!removedOne && item === excludeMessage) {
        removedOne = true;
        return false;
      }
      return true;
    });
  }

  private async recoverStrandedQueuedPromptIfNeeded(): Promise<void> {
    if (this.queuedRecoveryInFlight || this.stopping || this.abortPromise) return;
    const pending = this.pendingQueuedRecovery;
    const rpc = this.rpc;
    if (!pending || !rpc || typeof rpc.getState !== "function") return;
    this.queuedRecoveryInFlight = true;
    const epochBefore = this.abortEpoch;
    let preservedFollowUps: string[] = [];
    let dispatchedPrimary = false;
    let requeuedFollowUps = false;
    try {
      const st = await rpc.getState().catch(() => null);
      if (
        this.pendingQueuedRecovery !== pending ||
        this.stopping ||
        this.abortEpoch !== epochBefore ||
        this.rpc !== rpc ||
        this.streamState.isRunning
      ) {
        return;
      }
      if (!st || st.isStreaming || Number(st.pendingMessageCount ?? 0) <= 0) {
        this.pendingQueuedRecovery = null;
        return;
      }
      this.pendingQueuedRecovery = null;
      const cleared =
        typeof rpc.clearQueue === "function" ? await rpc.clearQueue().catch(() => null) : null;
      preservedFollowUps = this.extractPreservedFollowUps(
        cleared,
        pending.behavior === "followUp" ? pending.params.message : undefined
      );
      if (this.stopping || this.abortEpoch !== epochBefore || this.rpc !== rpc) return;
      await this.dispatchPromptInternal(
        { ...pending.params, streamingBehavior: undefined },
        true
      );
      dispatchedPrimary = true;
      if (preservedFollowUps.length > 0) {
        requeuedFollowUps = true;
        await this.requeuePreservedFollowUps(rpc, preservedFollowUps);
      }
    } catch (err) {
      const redacted = fallbackRedactText(
        err instanceof Error ? err.message : String(err),
        200,
        true
      );
      console.warn(`[pi-rpc-adapter] recoverStrandedQueuedPromptIfNeeded failed: ${redacted}`);
      const sameLifecycle =
        !this.stopping && this.abortEpoch === epochBefore && this.rpc === rpc;
      if (!dispatchedPrimary && sameLifecycle && !this.pendingQueuedRecovery) {
        this.pendingQueuedRecovery = pending;
      }
      if (
        !requeuedFollowUps &&
        preservedFollowUps.length > 0 &&
        sameLifecycle &&
        this.isAlive()
      ) {
        requeuedFollowUps = true;
        await this.requeuePreservedFollowUps(rpc, preservedFollowUps);
      }
      if (sameLifecycle) {
        this.emit({
          sessionId: this.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Queued prompt recovery failed: ${redacted}`
        });
      }
    } finally {
      this.queuedRecoveryInFlight = false;
    }
  }

  private handleRpcEvent(raw: Record<string, any>): void {
    const evType = String(raw?.type ?? "");
    if (
      evType === "extension_ui_request" &&
      String(raw?.method ?? "") === "setStatus" &&
      raw?.statusKey === "equaxis.mode_result"
    ) {
      if (typeof raw?.statusText === "string") {
        try {
          const parsed = JSON.parse(raw.statusText) as { ok?: unknown; mode?: string; reason?: string };
          if (parsed && typeof parsed.ok === "boolean") {
            this.activeModeSyncResult = { ok: parsed.ok, mode: parsed.mode, reason: parsed.reason };
          }
        } catch {
          // catch-ok: 忽略格式异常的内部模式切换状态载荷
        }
      }
      return;
    }
    if (evType === "extension_error" && String(raw?.extensionPath ?? "") === "command:mode") {
      this.activeModeSyncResult = {
        ok: false,
        reason: String(raw?.error ?? "Permission mode transition rejected")
      };
    }
    if (evType === "agent_start") {
      this.pendingQueuedRecovery = null;
      this.isCompacting = false;
      this.isAutoRetrying = false;
      this.stallWatchdog.startTurn();
    } else if (evType === "compaction_start" || evType === "auto_compaction_start") {
      this.isCompacting = true;
      this.stallWatchdog.reschedule();
    } else if (evType === "compaction_end" || evType === "auto_compaction_end") {
      this.isCompacting = false;
      this.stallWatchdog.reschedule();
    } else if (evType === "auto_retry_start") {
      this.isAutoRetrying = true;
      this.stallWatchdog.reschedule();
    } else if (evType === "auto_retry_end") {
      this.isAutoRetrying = false;
      this.stallWatchdog.reschedule();
    } else if (evType === "turn_start") {
      this.stallWatchdog.beginSubTurn();
    } else if (evType === "thinking_level_changed") {
      const changed = typeof raw?.level === "string" ? raw.level.trim() : "";
      if (changed) {
        this.thinkingLevel = changed;
        this.pendingThinkingLevelUpdate = changed;
      }
    } else if (evType === "message_update") {
      const delta = raw?.assistantMessageEvent?.delta;
      const aeType = raw?.assistantMessageEvent?.type;
      if (
        aeType === "text_start" ||
        aeType === "thinking_start" ||
        aeType === "toolcall_start" ||
        aeType === "toolcall_delta" ||
        aeType === "toolcall_end" ||
        ((aeType === "text_delta" || aeType === "thinking_delta") && typeof delta === "string" && delta.length > 0)
      ) {
        this.stallWatchdog.noteProgress();
      }
    } else if (evType === "tool_execution_start") {
      this.turnHadTools = true;
      this.stallWatchdog.noteProgress();
    } else if (evType === "agent_end") {
      const willRetry = Boolean(raw?.willRetry);
      if (willRetry) {
        this.isAutoRetrying = true;
        this.stallWatchdog.reschedule();
      } else {
        this.isCompacting = false;
        this.isAutoRetrying = false;
        this.stallWatchdog.endTurn();
        // 回合正常结束后重置短窗去重态，避免后续 < 1500ms 合法重发同文本被误吞
        this.lastPromptSignature = null;
        this.lastPromptAt = 0;
      }
    } else if (evType === "agent_settled") {
      this.isCompacting = false;
      this.isAutoRetrying = false;
      this.stallWatchdog.endTurn();
      this.lastPromptSignature = null;
      this.lastPromptAt = 0;
    }

    handlePiRpcEvent(
      {
        ...this.createDialogHost(),
        streamState: this.streamState,
        activeTools: this.activeTools,
        toolMessageByCallId: this.toolMessageByCallId
      },
      raw
    );

    if (
      this.stallWatchdog.isActive() &&
      (evType === "tool_execution_start" || evType === "tool_execution_end" || evType === "extension_ui_request")
    ) {
      this.stallWatchdog.reschedule();
    }
    if (evType === "agent_settled") {
      if (this.pendingApprovalRuleSyncCommands.length > 0) {
        void this.flushPendingApprovalRules();
      }
      if (this.pendingQueuedRecovery && !this.streamState.isRunning) {
        void this.recoverStrandedQueuedPromptIfNeeded();
      }
    }
  }

  private sendExtensionUiResponse(id: string, payload: ExtensionUiResponsePayload): void {
    const stdin = this.rpc?.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return;
    try {
      stdin.write(JSON.stringify({ type: "extension_ui_response", id, ...payload }) + "\n");
    } catch (err) {
      console.warn(
        `[pi-rpc-adapter] extension_ui_response write failed (${id}): ${fallbackRedactText(
          err instanceof Error ? err.message : String(err),
          200,
          true
        )}`
      );
    }
  }

  isAlive(): boolean {
    return (
      !this.stopping &&
      Boolean(this.rpc?.process && this.rpc.process.stdin?.writable && !this.rpc.process.stdin?.destroyed)
    );
  }

  getStderr(): string {
    return this.rpc?.getStderr() ?? "";
  }

  async start(options: AgentBackendStartOptions): Promise<void> {
    if (this.rpc) {
      await this.stop();
    }

    this.sessionId = options.sessionId;
    this.sessionFile = options.sessionFile;
    this.permissionMode = options.permissionMode ?? "default";
    this.permissionModeSynced = true;
    this.abortPromise = null;
    this.abortEpoch = 0;
    this.activeModeSyncResult = null;
    this.pendingQueuedRecovery = null;
    this.queuedRecoveryInFlight = false;
    this.promptDispatchTail = Promise.resolve();
    this.streamState.lastAssistantMessageId = null;
    this.streamState.currentModelLabel = undefined;
    this.thinkingLevel = undefined;
    this.resetTransientRunState(false);
    this.stagedStructuredEvents.length = 0;
    this.sessionApprovalRules.length = 0;
    this.pendingApprovalRuleSyncCommands.length = 0;
    this.stallRetryCount = 0;
    this.turnHadTools = false;
    this.lastPromptParams = null;
    this.lastPromptSignature = null;
    this.lastPromptAt = 0;
    const startExtra = options as AgentBackendStartOptions & {
      ttftTimeoutMs?: number;
      streamIdleTimeoutMs?: number;
    };
    this.activeTtftTimeoutMs = resolveNonNegativeTimeoutMs(
      startExtra.ttftTimeoutMs ?? this.defaultTtftTimeoutMs,
      "EQUAXIS_LLM_TTFT_TIMEOUT_MS",
      180_000
    );
    this.activeStreamIdleTimeoutMs = resolveNonNegativeTimeoutMs(
      startExtra.streamIdleTimeoutMs ?? this.defaultStreamIdleTimeoutMs,
      "EQUAXIS_STREAM_IDLE_TIMEOUT_MS",
      240_000
    );

    const [{ RpcClient }] = await Promise.all([
      this.loadPiModule(),
      preloadApprovalEventsProtocol(this.explicitRepoRoot)
    ]);
    const cliPath = this.cliPathOverride ?? path.join(this.repoRoot, "scripts", "equaxis.mjs");
    const resolvedCwd = path.resolve(options.cwd);
    const args = buildPiRpcCliArgs(options);

    const rpc = new RpcClient({
      cliPath,
      cwd: resolvedCwd,
      env: options.env ?? { ...process.env },
      args
    });

    this.rpc = rpc;
    this.unsubscribeRpc = rpc.onEvent((ev) => {
      this.handleRpcEvent(ev);
    });

    try {
      await rpc.start();
    } catch (err) {
      this.unsubscribeRpc?.();
      this.unsubscribeRpc = null;
      this.rpc = null;
      const raw = err instanceof Error ? err.message : String(err);
      const stderr = rpc.getStderr();
      const combined = stderr ? `${raw}\n${stderr}` : raw;
      throw new Error(isCredentialErrorText(combined) ? formatCredentialHint(combined) : combined);
    }

    const proc = rpc.process;
    proc?.once?.("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.rpc !== rpc) return;
      const normalizedCode = typeof code === "number" ? code : null;
      const normalizedSignal = typeof signal === "string" && signal ? signal : null;
      const rawStderr = typeof rpc.getStderr === "function" ? rpc.getStderr() : "";
      const unexpectedCrash =
        !this.stopping && (normalizedCode !== 0 || normalizedSignal !== null);

      if (unexpectedCrash) {
        this.emit({
          sessionId: this.sessionId,
          type: "error",
          message: formatUnexpectedExitErrorMessage(normalizedCode, normalizedSignal, rawStderr)
        });
      }

      clearPendingApprovalDialogs(this.createDialogHost(), "agent process exited");
      this.stagedStructuredEvents.length = 0;
      this.permissionModeSynced = false;
      this.unsubscribeRpc?.();
      this.unsubscribeRpc = null;
      this.rpc = null;
      const shouldEmitStop = this.streamState.isRunning;
      this.resetTransientRunState(shouldEmitStop);
      this.emitExit({
        code: normalizedCode,
        signal: normalizedSignal
      });
    });

    const rpcWithInit = rpc as PiRpcClientInstance & {
      getInitialState?: () => { model?: { provider?: string; id?: string }; thinkingLevel?: string } | null;
    };
    let readyState: { model?: { provider?: string; id?: string }; thinkingLevel?: string } | null =
      rpcWithInit.getInitialState?.() ?? null;
    if (!readyState && typeof rpc.getState === "function") {
      try {
        readyState = await rpc.getState();
      } catch {
        // catch-ok: 旧版或精简 mock 的 getState 失败时继续走显式模型/思考等级初始化
      }
    }

    if (readyState?.model?.provider && readyState?.model?.id) {
      this.streamState.currentModelLabel = `${readyState.model.provider}/${readyState.model.id}`;
    }

    if (options.model?.provider && options.model?.modelId) {
      const targetModel = `${options.model.provider}/${options.model.modelId}`;
      const matched =
        readyState?.model?.provider === options.model.provider &&
        readyState?.model?.id === options.model.modelId;
      if (matched) {
        this.streamState.currentModelLabel = targetModel;
      } else {
        await this.applyStartupSetting(
          "model",
          targetModel,
          this.streamState.currentModelLabel ?? "current default model",
          async () => {
            await rpc.setModel(options.model!.provider, options.model!.modelId);
          },
          () => {
            this.streamState.currentModelLabel = targetModel;
          }
        );
      }
    }

    if (options.thinkingLevel) {
      if (readyState?.thinkingLevel === options.thinkingLevel) {
        this.thinkingLevel = options.thinkingLevel;
      } else {
        this.pendingThinkingLevelUpdate = null;
        await this.applyStartupSetting(
          "thinking level",
          options.thinkingLevel,
          this.thinkingLevel ?? "current default level",
          async () => {
            await rpc.setThinkingLevel(options.thinkingLevel!);
          },
          () => {
            this.thinkingLevel = this.pendingThinkingLevelUpdate || options.thinkingLevel;
          }
        );
        const postState = await rpc.getState().catch(() => null);
        if (typeof postState?.thinkingLevel === "string" && postState.thinkingLevel.trim()) {
          this.thinkingLevel = postState.thinkingLevel.trim();
        }
      }
    } else if (typeof readyState?.thinkingLevel === "string" && readyState.thinkingLevel.trim()) {
      this.thinkingLevel = readyState.thinkingLevel.trim();
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const rpc = this.rpc;
    this.rpc = null;
    this.permissionModeSynced = false;
    this.activeModeSyncResult = null;
    this.pendingQueuedRecovery = null;
    this.queuedRecoveryInFlight = false;

    clearPendingApprovalDialogs(this.createDialogHost(), "backend stopped");
    this.lastPromptSignature = null;
    this.lastPromptAt = 0;
    this.stagedStructuredEvents.length = 0;
    this.pendingApprovalRuleSyncCommands.length = 0;
    this.unsubscribeRpc?.();
    this.unsubscribeRpc = null;
    this.resetTransientRunState(false);

    if (rpc) {
      await stopRpcClientSafe(rpc, this.repoRoot);
    }
    this.stopping = false;
  }

  async prompt(params: AgentBackendPromptParams): Promise<AgentBackendPromptResult> {
    const abortEpochAtQueue = this.abortEpoch;
    const prev = this.promptDispatchTail;
    let release!: () => void;
    this.promptDispatchTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {
      // catch-ok: 前序 prompt 异常不影响后续串行化发包获得锁
    });
    try {
      if (params.streamingBehavior === "steer" && this.abortEpoch !== abortEpochAtQueue) {
        return { disposition: "aborted" };
      }
      return await this.dispatchPromptInternal(params, false);
    } finally {
      release();
    }
  }

  private async dispatchPromptInternal(
    params: AgentBackendPromptParams,
    isStallRetry: boolean
  ): Promise<AgentBackendPromptResult> {
    let waitedForAbort = false;
    if (!isStallRetry && this.abortPromise) {
      waitedForAbort = true;
      await this.abortPromise.catch(() => {
        // catch-ok: 等待在途 abort 完成后再发送后续消息
      });
    }
    if (!this.rpc) {
      throw new Error("Agent RPC backend is not started");
    }
    if (!isStallRetry && !this.streamState.isRunning && this.pendingApprovalRuleSyncCommands.length > 0) {
      await this.flushPendingApprovalRules();
    }

    const dedupWindowMs = resolveNonNegativeTimeoutMs(
      this.defaultDedupWindowMs,
      "EQUAXIS_PROMPT_DEDUP_MS",
      1500
    );
    const signature = buildPromptDedupSignature(this.sessionId, params);
    const now = Date.now();
    if (
      !isStallRetry &&
      dedupWindowMs > 0 &&
      this.lastPromptSignature === signature &&
      now - this.lastPromptAt <= dedupWindowMs
    ) {
      return { disposition: "deduplicated" };
    }
    this.lastPromptSignature = signature;
    this.lastPromptAt = now;
    const isMidRunQueueOrSteer =
      this.streamState.isRunning &&
      (params.streamingBehavior === "steer" ||
        params.streamingBehavior === "followUp" ||
        !params.streamingBehavior);
    if (!isStallRetry) {
      if (!isMidRunQueueOrSteer) {
        this.stallRetryCount = 0;
        this.turnHadTools = false;
      }
      if (!isMidRunQueueOrSteer || params.streamingBehavior !== "followUp") {
        this.lastPromptParams = {
          message: params.message,
          ...(params.images ? { images: params.images } : {}),
          ...(params.streamingBehavior ? { streamingBehavior: params.streamingBehavior } : {})
        };
      }
    }

    let effectiveBehavior = waitedForAbort
      ? params.streamingBehavior === "followUp"
        ? "followUp"
        : undefined
      : params.streamingBehavior ?? (this.streamState.isRunning ? "steer" : undefined);

    let preservedFollowUps: string[] = [];

    // 运行工具、流式输出或回合执行中收到 steer 时先中止阻塞回合，保留既有 followUp 后再以新 prompt 立即接管
    if (
      !isStallRetry &&
      effectiveBehavior === "steer" &&
      this.streamState.isRunning &&
      (this.activeTools.size > 0 ||
        this.streamState.currentMessageId !== null ||
        this.streamState.turnInProgress ||
        this.pendingApprovalDialogs.size > 0)
    ) {
      const epochBefore = this.abortEpoch;
      this.pendingQueuedRecovery = null;
      this.streamState.interruptingForSteer = true;
      this.stallWatchdog.endTurn();
      clearPendingApprovalDialogs(this.createDialogHost(), "interrupted by steering message");
      this.stagedStructuredEvents.length = 0;
      try {
        if (typeof this.rpc.clearQueue === "function") {
          const cleared = await this.rpc.clearQueue().catch(() => null);
          preservedFollowUps = this.extractPreservedFollowUps(cleared);
        }
        await this.rpc.abort();
      } catch (abortErr) {
        if (isRecoverableAbortFailure(abortErr)) {
          await this.stop().catch(() => {
            // catch-ok: 插队打断超时回收卡死进程，由上层重建运行时后重发
          });
          this.resetTransientRunState(false);
          throw new Error("Agent RPC backend recycled after timed-out steer interrupt");
        }
        this.streamState.interruptingForSteer = false;
        const rawAbortMsg = abortErr instanceof Error ? abortErr.message : String(abortErr);
        this.emit({ sessionId: this.sessionId, type: "error", message: rawAbortMsg });
        this.resetTransientRunState(true);
        throw abortErr;
      } finally {
        this.streamState.interruptingForSteer = false;
      }

      if (this.abortEpoch !== epochBefore) {
        this.resetTransientRunState(true);
        return { disposition: "aborted" };
      }
      if (!this.rpc) {
        this.resetTransientRunState(false);
        throw new Error("Agent RPC backend recycled after steer interrupt");
      }

      this.streamState.currentMessageId = null;
      this.streamState.turnInProgress = false;
      this.turnHadTools = false;
      this.stallRetryCount = 0;
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      effectiveBehavior = undefined;
    }

    this.lastPromptResponseSettledCounter = null;
    this.lastPromptResponseEndCounter = null;
    let startSeqBefore = this.streamState.agentStartCounter;
    let endSeqBefore = this.streamState.agentEndCounter ?? 0;
    let settledSeqBefore = this.streamState.settledCounter;
    try {
      let disposition: string;
      try {
        disposition = await this.rpc.prompt(params.message, params.images, effectiveBehavior);
      } catch (firstErr) {
        const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        if (!effectiveBehavior && /already processing|specify streamingBehavior/i.test(firstMsg)) {
          effectiveBehavior = "steer";
          this.streamState.isRunning = true;
          disposition = await this.rpc.prompt(params.message, params.images, effectiveBehavior);
        } else {
          throw firstErr;
        }
      }
      if (disposition === "started" || Boolean(effectiveBehavior)) {
        let alreadySettled = this.streamState.settledCounter > settledSeqBefore;
        if (disposition === "queued") {
          if (alreadySettled && !this.streamState.isRunning && typeof this.rpc.getState === "function") {
            const st = await this.rpc.getState().catch(() => null);
            if (st && !st.isStreaming && Number(st.pendingMessageCount ?? 0) > 0) {
              const cleared =
                typeof this.rpc.clearQueue === "function"
                  ? await this.rpc.clearQueue().catch(() => null)
                  : null;
              const rescuedFollowUps = this.extractPreservedFollowUps(
                cleared,
                effectiveBehavior === "followUp" ? params.message : undefined
              );
              if (rescuedFollowUps.length > 0) {
                preservedFollowUps = [...preservedFollowUps, ...rescuedFollowUps];
              }
              this.lastPromptResponseSettledCounter = null;
              this.lastPromptResponseEndCounter = null;
              startSeqBefore = this.streamState.agentStartCounter;
              endSeqBefore = this.streamState.agentEndCounter ?? 0;
              settledSeqBefore = this.streamState.settledCounter;
              disposition = await this.rpc.prompt(params.message, params.images, undefined);
              effectiveBehavior = undefined;
              alreadySettled = this.streamState.settledCounter > settledSeqBefore;
            }
          } else if (this.streamState.agentStartCounter === startSeqBefore) {
            // 若 agent_settled 晚 1ms 才到达，登记滞留补发钩子在 agent_settled 时核验并重发
            this.pendingQueuedRecovery = {
              params: {
                message: params.message,
                ...(params.images ? { images: params.images } : {})
              },
              behavior: effectiveBehavior
            };
          }
        }
        if (preservedFollowUps.length > 0 && this.rpc) {
          await this.requeuePreservedFollowUps(this.rpc, preservedFollowUps);
        }

        const alreadyStarted = this.streamState.agentStartCounter > startSeqBefore;
        const alreadyEnded = (this.streamState.agentEndCounter ?? 0) > endSeqBefore;
        const settledAtResponse = this.lastPromptResponseSettledCounter;
        const endAtResponse = this.lastPromptResponseEndCounter;
        const settledBeforeOrAtResponse =
          (settledAtResponse ?? this.streamState.settledCounter) > settledSeqBefore;
        const settledAfterResponse =
          settledAtResponse !== null && this.streamState.settledCounter > settledAtResponse;
        // 仅在 response(prompt) 之前已存在未结算的前序回合时才判定为遗留回合：
        // - 普通新回合（!effectiveBehavior）：前序回合即使在 agent_end 前被 abort（startSeqBefore > settledSeqBefore），其延迟到达的 agent_settled 也属遗留；
        // - 进行中回合的 steer/followUp（Boolean(effectiveBehavior)）：当前回合尚未 agent_end 时不会再发新 agent_start，绝不可因 startSeqBefore > settledSeqBefore 误设 awaitingNextTurnStart 吞掉本轮 agent_settled
        const endedAfterResponse =
          endAtResponse !== null
            ? (this.streamState.agentEndCounter ?? 0) > endAtResponse
            : alreadyEnded && endSeqBefore <= settledSeqBefore;
        const priorTurnEndedUnsettled = effectiveBehavior
          ? (endAtResponse ?? endSeqBefore) > settledSeqBefore
          : Math.max(startSeqBefore, endAtResponse ?? endSeqBefore) > settledSeqBefore;
        const spuriousPriorSettle =
          disposition === "started" &&
          (Boolean(effectiveBehavior) || priorTurnEndedUnsettled) &&
          !alreadyStarted &&
          settledBeforeOrAtResponse &&
          !settledAfterResponse;
        if (
          (alreadySettled ||
            (alreadyEnded && (alreadyStarted || !effectiveBehavior || endedAfterResponse))) &&
          !spuriousPriorSettle
        ) {
          this.stallWatchdog.endTurn();
          if (alreadySettled && !alreadyEnded && !effectiveBehavior && !alreadyStarted) {
            this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
            if (!this.streamState.isRunning) {
              this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
            }
          }
        } else {
          if (
            disposition === "started" &&
            !alreadyStarted &&
            priorTurnEndedUnsettled &&
            !alreadySettled
          ) {
            this.streamState.awaitingNextTurnStart = true;
          }
          this.streamState.isRunning = true;
          if (!this.stallWatchdog.isActive()) {
            this.stallWatchdog.startTurn();
          }
          this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
        }
      }
      return { disposition };
    } catch (err) {
      this.stallWatchdog.endTurn();
      const raw = err instanceof Error ? err.message : String(err);
      const alreadyBusy = /already processing|specify streamingBehavior/i.test(raw);
      const formatted = isCredentialErrorText(raw) ? formatCredentialHint(raw) : raw;
      this.emit({ sessionId: this.sessionId, type: "error", message: formatted });
      // Idle listeners may advance an outgoing queue, so report failure first.
      if (!alreadyBusy) this.resetTransientRunState(true);
      throw new Error(formatted);
    }
  }

  async abort(): Promise<void> {
    this.abortEpoch += 1;
    this.pendingQueuedRecovery = null;
    if (this.abortPromise) {
      return await this.abortPromise;
    }

    const runAbort = (async () => {
      this.stallWatchdog.endTurn();
      this.lastPromptSignature = null;
      this.lastPromptAt = 0;
      const rpc = this.rpc;
      if (!rpc) {
        this.resetTransientRunState(true);
        return;
      }
      clearPendingApprovalDialogs(this.createDialogHost(), "agent aborted");
      this.stagedStructuredEvents.length = 0;
      if (typeof rpc.clearQueue === "function") {
        await rpc.clearQueue().catch(() => {
          // catch-ok: 清空 Pi 排队消息失败不阻断手动中止流程
        });
      }
      const settledBeforeAbort = this.streamState.settledCounter;
      try {
        await rpc.abort();
      } catch (err) {
        if (isRecoverableAbortFailure(err)) {
          await this.stop().catch(() => {
            // catch-ok: abort 超时或管道失效时尽力停止卡死进程
          });
          this.emit({
            sessionId: this.sessionId,
            type: "system_notice",
            level: "warn",
            message: "中止超时或后台响应中断，已自动重置会话进程，您可以继续发送消息。"
          });
          const alreadyEmittedIdle =
            this.streamState.settledCounter > settledBeforeAbort && !this.streamState.isRunning;
          this.resetTransientRunState(!alreadyEmittedIdle);
          this.emitExit({ code: null, signal: "SIGKILL" });
          return;
        }
        this.streamState.currentMessageId = null;
        this.streamState.interruptingForSteer = false;
        throw err;
      }
      const alreadyEmittedIdle =
        this.streamState.settledCounter > settledBeforeAbort && !this.streamState.isRunning;
      this.resetTransientRunState(!alreadyEmittedIdle);
    })();

    this.abortPromise = runAbort;
    try {
      await runAbort;
    } finally {
      if (this.abortPromise === runAbort) {
        this.abortPromise = null;
      }
    }
  }

  async compact(customInstructions?: string): Promise<unknown> {
    if (!this.rpc) {
      throw new Error("Session has no active agent process to compact");
    }
    return await this.rpc.compact(customInstructions);
  }

  async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    if (!this.rpc) {
      throw new Error("Agent RPC backend is not started");
    }
    const result = await this.rpc.setModel(provider, modelId);
    this.streamState.currentModelLabel = `${provider}/${modelId}`;
    return result;
  }

  async setThinkingLevel(level: string): Promise<string> {
    if (!this.rpc) {
      throw new Error("Agent RPC backend is not started");
    }
    this.pendingThinkingLevelUpdate = null;
    await this.rpc.setThinkingLevel(level);
    const st = await this.rpc.getState().catch(() => null);
    const actualLevel =
      (typeof st?.thinkingLevel === "string" && st.thinkingLevel.trim()) ||
      this.pendingThinkingLevelUpdate ||
      level;
    this.thinkingLevel = actualLevel;
    return actualLevel;
  }

  isPermissionModeSynced(): boolean {
    return this.permissionModeSynced;
  }

  async setMode(mode: PermissionMode): Promise<boolean> {
    if (this.permissionMode === mode && this.permissionModeSynced && this.isAlive()) {
      return true;
    }
    if (!this.rpc || !this.isAlive() || this.streamState.isRunning) {
      return false;
    }
    this.activeModeSyncResult = null;
    try {
      const commands = typeof this.rpc.getCommands === "function" ? await this.rpc.getCommands() : [];
      const hasModeCmd = Array.isArray(commands) && commands.some((cmd) => String(cmd?.name ?? "").replace(/^\//, "") === "mode");
      if (!hasModeCmd) {
        return false;
      }
      const disposition = await this.rpc.prompt(`/mode ${mode}`);
      const handled = disposition === "handled" || disposition === undefined;
      const modeSyncResult = this.activeModeSyncResult as {
        ok: boolean;
        mode?: string;
        reason?: string;
      } | null;
      const rejected = modeSyncResult !== null && modeSyncResult.ok === false;
      if (handled && !rejected) {
        this.permissionMode = mode;
        this.permissionModeSynced = true;
        return true;
      }
      return false;
    } catch {
      // catch-ok: 查询或热切权限模式失败时不篡改本地 permissionMode，避免状态撕裂
      return false;
    } finally {
      this.activeModeSyncResult = null;
    }
  }

  async getState(): Promise<AgentBackendState> {
    if (!this.rpc) {
      return {
        isRunning: false,
        sessionId: this.sessionId,
        sessionFile: this.sessionFile,
        thinkingLevel: this.thinkingLevel,
        permissionMode: this.permissionMode
      };
    }

    const st = await this.rpc.getState();
    if (st?.sessionFile) {
      this.sessionFile = st.sessionFile;
    }
    if (st?.model?.provider && st?.model?.id) {
      this.streamState.currentModelLabel = `${st.model.provider}/${st.model.id}`;
    }
    if (typeof st?.thinkingLevel === "string" && st.thinkingLevel.trim()) {
      this.thinkingLevel = st.thinkingLevel.trim();
    }
    return {
      isRunning: Boolean(st?.isStreaming ?? this.streamState.isRunning),
      sessionId: st?.sessionId ?? this.sessionId,
      sessionFile: st?.sessionFile ?? this.sessionFile,
      model: st?.model ? { provider: st.model.provider, id: st.model.id } : undefined,
      thinkingLevel: st?.thinkingLevel ?? this.thinkingLevel,
      permissionMode: this.permissionMode,
      pid: this.rpc.process?.pid
    };
  }

  async getAvailableModels(): Promise<ModelDescriptor[]> {
    if (!this.rpc) return [];
    const models = await this.rpc.getAvailableModels();
    if (!Array.isArray(models)) return [];
    return models.map((m) => ({
      provider: String(m.provider),
      id: String(m.id),
      name: String(m.name ?? m.id),
      contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
      reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
      ...(typeof m.api === "string" && m.api.trim() ? { api: m.api.trim() } : {}),
      ...(typeof m.reasoning === "boolean" || m.thinkingLevelMap
        ? { thinkingLevels: resolveSupportedThinkingLevels(m) }
        : {})
    }));
  }

  async getCommands(): Promise<SlashCommandItem[]> {
    if (!this.rpc) return [];
    const cmds = await this.rpc.getCommands();
    if (!Array.isArray(cmds)) return [];
    return cmds.map((cmd) => {
      const src =
        cmd.source === "extension" || cmd.source === "prompt" || cmd.source === "skill"
          ? cmd.source
          : "extension";
      return {
        name: cmd.name,
        description: cmd.description ?? "",
        source: src
      };
    });
  }

  resolveApprovalDialog(approvalId: string, decision: ApprovalDecision, responseValue?: string): boolean {
    return resolvePendingApprovalDialog(this.createDialogHost(), approvalId, decision, responseValue);
  }

  getPendingApprovals(): ApprovalItem[] {
    return getPendingApprovalsList(this.pendingApprovalDialogs, this.sessionId);
  }

  listSessionApprovalRules(): SessionApprovalRuleItem[] {
    return this.sessionApprovalRules.map((rule) => ({ ...rule }));
  }

  async revokeSessionApprovalRule(idOrSignature?: string): Promise<number> {
    return await revokeSessionApprovalRuleWithSync({
      rules: this.sessionApprovalRules,
      idOrSignature,
      rpc: this.rpc,
      isAlive: this.isAlive(),
      isRunning: this.streamState.isRunning,
      pendingCommands: this.pendingApprovalRuleSyncCommands
    });
  }
}
