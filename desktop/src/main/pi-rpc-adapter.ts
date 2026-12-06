import path from "node:path";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  ModelDescriptor,
  PermissionMode,
  SessionApprovalRuleItem,
  SlashCommandItem,
  ToolExecutionCard
} from "../shared/protocol.js";
import { resolveSupportedThinkingLevels } from "../shared/thinking-levels.js";
import {
  formatCredentialHint,
  isCredentialErrorText,
  type AgentBackend,
  type AgentBackendExitEvent,
  type AgentBackendPromptParams,
  type AgentBackendPromptResult,
  type AgentBackendStartOptions,
  type AgentBackendState
} from "./agent-backend.js";
import { killProcessTreeSafe, resolveRepoRoot } from "./paths.js";
import { buildPiRpcCliArgs } from "./pi-cli-args.js";
import { ManagedPiRpcClient } from "./pi-rpc-transport.js";
import {
  clearPendingApprovalDialogs,
  getPendingApprovalsList,
  isApprovalDialogRequest,
  resolvePendingApprovalDialog,
  type ApprovalDialogHost
} from "./pi-rpc/approval-dialog.js";
import {
  fallbackRedactText,
  formatUnexpectedExitErrorMessage
} from "./pi-rpc/approval-protocol-fallback.js";
import {
  getApprovalEventsProtocolDiagnostics,
  getApprovalEventsProtocolSource,
  isApprovalEventsProtocolLoaded,
  preloadApprovalEventsProtocol
} from "./pi-rpc/approval-protocol-loader.js";
import {
  handlePiRpcEvent,
  type PiRpcStreamState
} from "./pi-rpc/pi-rpc-event-handler.js";
import { revokeSessionApprovalRuleWithSync } from "./pi-rpc/session-approval-rules.js";
import type {
  ExtensionUiResponsePayload,
  ParsedStructuredApprovalPayload,
  PendingApprovalDialogEntry,
  PiCodingAgentModule,
  PiRpcAdapterOptions,
  PiRpcClientInstance,
  StagedStructuredApprovalEntry,
  StructuredApprovalEventPayload,
  StructuredApprovalResolvedPayload
} from "./pi-rpc/types.js";

export type {
  ParsedStructuredApprovalPayload,
  PiCodingAgentModule,
  PiRpcAdapterOptions,
  PiRpcClientInstance,
  StructuredApprovalEventPayload,
  StructuredApprovalResolvedPayload
};

export {
  getApprovalEventsProtocolDiagnostics,
  getApprovalEventsProtocolSource,
  isApprovalDialogRequest,
  isApprovalEventsProtocolLoaded,
  preloadApprovalEventsProtocol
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
          const timer = setTimeout(resolve, 600);
          timer.unref?.();
          proc.once!("close", () => {
            clearTimeout(timer);
            resolve();
          });
        })
      : Promise.resolve();

  await rpc.stop().catch(() => {});
  try {
    proc?.stdin?.destroy?.();
    proc?.stdout?.destroy?.();
    proc?.stderr?.destroy?.();
  } catch {
    // catch-ok: ignore stream destroy race while stopping RPC client
  }
  await closePromise;
  if (pid) {
    await killProcessTreeSafe(pid, { repoRoot }).catch(() => {});
  }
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
  private readonly streamState: PiRpcStreamState = {
    isRunning: false,
    currentMessageId: null,
    lastAssistantMessageId: null,
    currentModelLabel: undefined,
    agentStartCounter: 0,
    settledCounter: 0
  };
  private readonly activeTools = new Map<string, ToolExecutionCard>();
  private readonly toolMessageByCallId = new Map<string, string>();
  private readonly pendingApprovalDialogs = new Map<string, PendingApprovalDialogEntry>();
  private readonly stagedStructuredEvents: StagedStructuredApprovalEntry[] = [];
  private readonly sessionApprovalRules: SessionApprovalRuleItem[] = [];
  private readonly eventListeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly exitListeners = new Set<(info: AgentBackendExitEvent) => void>();

  constructor(options: PiRpcAdapterOptions = {}) {
    this.explicitRepoRoot = options.repoRoot;
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.cliPathOverride = options.cliPath;
    this.isSandboxedFn = options.isSandboxed ?? (() => Boolean(options.sandboxed));
    this.loadPiModuleFn = options.loadPiModule;
  }

  private async loadPiModule(): Promise<PiCodingAgentModule> {
    if (this.loadPiModuleFn) {
      return await this.loadPiModuleFn();
    }
    const repoRoot = this.repoRoot;
    return {
      RpcClient: class extends ManagedPiRpcClient {
        constructor(options: {
          cliPath?: string;
          cwd?: string;
          env?: Record<string, string | undefined>;
          args?: string[];
        }) {
          super({ ...options, repoRoot });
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
      pendingApprovalDialogs: this.pendingApprovalDialogs,
      stagedStructuredEvents: this.stagedStructuredEvents,
      sessionApprovalRules: this.sessionApprovalRules,
      sendExtensionUiResponse: (id, payload) => this.sendExtensionUiResponse(id, payload),
      emit: (event) => this.emit(event)
    };
  }

  private handleRpcEvent(raw: Record<string, any>): void {
    handlePiRpcEvent(
      {
        ...this.createDialogHost(),
        streamState: this.streamState,
        activeTools: this.activeTools,
        toolMessageByCallId: this.toolMessageByCallId
      },
      raw
    );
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
    this.streamState.isRunning = false;
    this.streamState.currentMessageId = null;
    this.streamState.lastAssistantMessageId = null;
    this.streamState.currentModelLabel = undefined;
    this.thinkingLevel = undefined;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.stagedStructuredEvents.length = 0;
    this.sessionApprovalRules.length = 0;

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
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      this.rpc = null;
      if (this.streamState.isRunning) {
        this.streamState.isRunning = false;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      }
      this.emitExit({
        code: normalizedCode,
        signal: normalizedSignal
      });
    });

    if (options.model?.provider && options.model?.modelId) {
      const targetModel = `${options.model.provider}/${options.model.modelId}`;
      try {
        await rpc.setModel(options.model.provider, options.model.modelId);
        this.streamState.currentModelLabel = targetModel;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const retained = this.streamState.currentModelLabel ?? "current default model";
        this.emit({
          sessionId: this.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Failed to apply model "${targetModel}" on start (${reason}); keeping ${retained}.`
        });
      }
    }

    if (options.thinkingLevel) {
      try {
        await rpc.setThinkingLevel(options.thinkingLevel);
        this.thinkingLevel = options.thinkingLevel;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const retained = this.thinkingLevel ?? "current default level";
        this.emit({
          sessionId: this.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Failed to apply thinking level "${options.thinkingLevel}" on start (${reason}); keeping ${retained}.`
        });
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const rpc = this.rpc;
    this.rpc = null;
    this.permissionModeSynced = false;

    clearPendingApprovalDialogs(this.createDialogHost(), "backend stopped");
    this.stagedStructuredEvents.length = 0;
    this.unsubscribeRpc?.();
    this.unsubscribeRpc = null;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.streamState.isRunning = false;

    if (rpc) {
      await stopRpcClientSafe(rpc, this.repoRoot);
    }
    this.stopping = false;
  }

  async prompt(params: AgentBackendPromptParams): Promise<AgentBackendPromptResult> {
    if (!this.rpc) {
      throw new Error("Pi RPC backend is not started");
    }

    const startSeqBefore = this.streamState.agentStartCounter;
    const settledSeqBefore = this.streamState.settledCounter;
    let effectiveBehavior =
      params.streamingBehavior ?? (this.streamState.isRunning ? "steer" : undefined);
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
        const alreadySettled = this.streamState.settledCounter > settledSeqBefore;
        const alreadyStarted = this.streamState.agentStartCounter > startSeqBefore;
        if (alreadySettled) {
          if (!effectiveBehavior && !alreadyStarted) {
            this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
          }
          if (!this.streamState.isRunning) {
            this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
          }
        } else {
          this.streamState.isRunning = true;
          this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
        }
      }
      return { disposition };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const alreadyBusy = /already processing|specify streamingBehavior/i.test(raw);
      if (!alreadyBusy) {
        this.streamState.isRunning = false;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      }
      const formatted = isCredentialErrorText(raw) ? formatCredentialHint(raw) : raw;
      this.emit({ sessionId: this.sessionId, type: "error", message: formatted });
      throw new Error(formatted);
    }
  }

  async abort(): Promise<void> {
    if (!this.rpc) return;
    clearPendingApprovalDialogs(this.createDialogHost(), "agent aborted");
    this.stagedStructuredEvents.length = 0;
    await this.rpc.abort();
    this.streamState.isRunning = false;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
  }

  async compact(customInstructions?: string): Promise<unknown> {
    if (!this.rpc) {
      throw new Error("Session has no active agent process to compact");
    }
    return await this.rpc.compact(customInstructions);
  }

  async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    if (!this.rpc) {
      throw new Error("Pi RPC backend is not started");
    }
    const result = await this.rpc.setModel(provider, modelId);
    this.streamState.currentModelLabel = `${provider}/${modelId}`;
    return result;
  }

  async setThinkingLevel(level: string): Promise<void> {
    if (!this.rpc) {
      throw new Error("Pi RPC backend is not started");
    }
    await this.rpc.setThinkingLevel(level);
    this.thinkingLevel = level;
  }

  isPermissionModeSynced(): boolean {
    return this.permissionModeSynced;
  }

  async setMode(mode: PermissionMode): Promise<boolean> {
    if (this.permissionMode === mode && this.permissionModeSynced && this.isAlive()) {
      return true;
    }
    this.permissionMode = mode;
    if (!this.rpc || !this.isAlive() || this.streamState.isRunning) {
      this.permissionModeSynced = false;
      return false;
    }
    try {
      const commands =
        typeof this.rpc.getCommands === "function" ? await this.rpc.getCommands() : [];
      const hasModeCmd = Array.isArray(commands)
        ? commands.some((cmd) => String(cmd?.name ?? "").replace(/^\//, "") === "mode")
        : false;
      if (!hasModeCmd) {
        this.permissionModeSynced = false;
        return false;
      }
      const disposition = await this.rpc.prompt(`/mode ${mode}`);
      this.permissionModeSynced = disposition === "handled" || disposition === undefined;
      return this.permissionModeSynced;
    } catch {
      this.permissionModeSynced = false;
      return false;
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
    return getPendingApprovalsList(this.pendingApprovalDialogs);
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
      isRunning: this.streamState.isRunning
    });
  }
}
