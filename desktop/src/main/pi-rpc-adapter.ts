import fs from "node:fs";
import path from "node:path";
import type {
  AgentStreamEvent,
  ApprovalItem,
  ModelDescriptor,
  PermissionMode,
  SlashCommandItem,
  ToolExecutionCard
} from "../shared/protocol.js";
import {
  formatCredentialHint,
  formatToolOutput,
  generateBackendMessageId,
  isCredentialErrorText,
  summarizeToolArgs,
  type AgentBackend,
  type AgentBackendExitEvent,
  type AgentBackendPromptParams,
  type AgentBackendPromptResult,
  type AgentBackendStartOptions,
  type AgentBackendState
} from "./agent-backend.js";
import { importRepoModule, killProcessTreeSafe, resolveRepoRoot } from "./paths.js";

export interface PiRpcClientInstance {
  process?: {
    pid?: number;
    exitCode?: number | null;
    signalCode?: string | null;
    stdin?: {
      writable?: boolean;
      destroyed?: boolean;
      write: (chunk: string) => void;
      destroy?: () => void;
    };
    stdout?: { destroy?: () => void };
    stderr?: { destroy?: () => void };
    once?: (event: string, listener: (...args: any[]) => void) => void;
  } | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: Record<string, any>) => void): () => void;
  getStderr(): string;
  prompt(
    message: string,
    images?: unknown[],
    streamingBehavior?: "steer" | "followUp"
  ): Promise<string>;
  abort(): Promise<void>;
  compact(customInstructions?: string): Promise<unknown>;
  setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }>;
  setThinkingLevel(level: string): Promise<void>;
  getState(): Promise<{
    model?: { provider: string; id: string };
    thinkingLevel?: string;
    isStreaming?: boolean;
    sessionFile?: string;
    sessionId?: string;
    sessionName?: string;
  }>;
  getAvailableModels(): Promise<
    Array<{
      provider: string;
      id: string;
      name?: string;
      contextWindow?: number;
      reasoning?: boolean;
    }>
  >;
  getCommands(): Promise<Array<{ name: string; description?: string; source?: string }>>;
}

export interface PiCodingAgentModule {
  RpcClient: new (options: {
    cliPath?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
    args?: string[];
  }) => PiRpcClientInstance;
}

interface PendingApprovalDialogEntry {
  id: string;
  approvalId: string;
  method: "select" | "confirm";
  options?: string[];
  toolName: string;
  summary: string;
  createdAt: string;
  isEscalation: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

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
        // 忽略关闭过程中的清理异常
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
    // ignore
  }
  await closePromise;
  if (pid) {
    await killProcessTreeSafe(pid, { repoRoot }).catch(() => {});
  }
}

function parseApprovalMeta(
  titleRaw: string,
  messageRaw: string,
  fallbackId: string
): {
  approvalId: string;
  isEscalation: boolean;
  toolName: string;
  summary: string;
} {
  const combined = `${titleRaw}\n${messageRaw}`;
  const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(titleRaw) ?? /\[approval:([^\]]+)\]/.exec(messageRaw);
  const approvalId = tagMatch?.[1]?.trim() || fallbackId;
  const cleanedTitle = titleRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const cleanedMessage = messageRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();

  const toolMatch = /High-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
  const toolName = isEscalation
    ? "sandbox_escalation"
    : toolMatch?.[1] ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool");

  const summary = cleanedMessage || cleanedTitle || "Requires explicit confirmation";
  return { approvalId, isEscalation, toolName, summary };
}

function pickSelectOptionForDecision(
  options: string[] | undefined,
  decision: "approve" | "deny"
): { value: string } | { cancelled: true } {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
  }
  if (decision === "approve") {
    const chosen = list.find((o) => /^(approve|allow|yes|retry|once)/i.test(o.trim())) ?? list[0];
    return { value: chosen };
  }
  const denyOpt =
    list.find((o) => /^(deny|reject|block|cancel|no)/i.test(o.trim())) ??
    list.find((o) => !/^(approve|allow|yes|retry|once)/i.test(o.trim()));
  return denyOpt ? { value: denyOpt } : { cancelled: true };
}

export interface PiRpcAdapterOptions {
  repoRoot?: string;
  cliPath?: string;
  sandboxed?: boolean;
  isSandboxed?: () => boolean;
  loadPiModule?: () => Promise<PiCodingAgentModule>;
}

/**
 * 基于 Pi `--mode rpc`（RpcClient）的 AgentBackend 实现，封装生命周期、流式事件映射与审批对话框。
 */
export class PiRpcAdapter implements AgentBackend {
  readonly kind = "pi" as const;

  private readonly repoRoot: string;
  private readonly cliPathOverride?: string;
  private readonly isSandboxedFn: () => boolean;
  private readonly loadPiModuleFn?: () => Promise<PiCodingAgentModule>;

  private rpc: PiRpcClientInstance | null = null;
  private unsubscribeRpc: (() => void) | null = null;
  private sessionId = "";
  private sessionFile?: string;
  private permissionMode: PermissionMode = "default";
  private isRunning = false;
  private stopping = false;
  private currentMessageId: string | null = null;
  private lastAssistantMessageId: string | null = null;
  private currentModelLabel?: string;
  private thinkingLevel?: string;
  private readonly activeTools = new Map<string, ToolExecutionCard>();
  private readonly toolMessageByCallId = new Map<string, string>();
  private readonly pendingApprovalDialogs = new Map<string, PendingApprovalDialogEntry>();
  private readonly eventListeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly exitListeners = new Set<(info: AgentBackendExitEvent) => void>();

  constructor(options: PiRpcAdapterOptions = {}) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.cliPathOverride = options.cliPath;
    this.isSandboxedFn = options.isSandboxed ?? (() => Boolean(options.sandboxed));
    this.loadPiModuleFn = options.loadPiModule;
  }

  private async loadPiModule(): Promise<PiCodingAgentModule> {
    if (this.loadPiModuleFn) {
      return await this.loadPiModuleFn();
    }
    return await importRepoModule<PiCodingAgentModule>(
      "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
      this.repoRoot
    );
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
      } catch {
        // 单个订阅方异常不影响其他监听者
      }
    }
  }

  private emitExit(info: AgentBackendExitEvent): void {
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // 忽略退出监听器异常
      }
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
    this.isRunning = false;
    this.currentMessageId = null;
    this.lastAssistantMessageId = null;
    this.currentModelLabel = undefined;
    this.thinkingLevel = undefined;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();

    const { RpcClient } = await this.loadPiModule();
    const cliPath = this.cliPathOverride ?? path.join(this.repoRoot, "scripts", "equaxis.mjs");
    const resolvedCwd = path.resolve(options.cwd);
    const args: string[] = ["--no-banner"];

    if (options.sessionFile && fs.existsSync(options.sessionFile)) {
      args.push("--session", options.sessionFile);
    } else if (/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(options.sessionId)) {
      args.push("--session-id", options.sessionId);
    }
    if (Array.isArray(options.args) && options.args.length > 0) {
      args.push(...options.args);
    }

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
      this.clearPendingApprovals("agent process exited");
      this.unsubscribeRpc?.();
      this.unsubscribeRpc = null;
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      this.rpc = null;
      if (this.isRunning) {
        this.isRunning = false;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      }
      this.emitExit({
        code: typeof code === "number" ? code : null,
        signal: signal ?? null
      });
    });

    if (options.model?.provider && options.model?.modelId) {
      try {
        await rpc.setModel(options.model.provider, options.model.modelId);
        this.currentModelLabel = `${options.model.provider}/${options.model.modelId}`;
      } catch {
        // 首次设置模型失败时不阻塞会话启动，由后续提示处理
      }
    }

    if (options.thinkingLevel) {
      try {
        await rpc.setThinkingLevel(options.thinkingLevel);
        this.thinkingLevel = options.thinkingLevel;
      } catch {
        // 忽略当前模型不支持的思考等级
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const rpc = this.rpc;
    this.rpc = null;

    this.clearPendingApprovals("backend stopped");
    this.unsubscribeRpc?.();
    this.unsubscribeRpc = null;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.isRunning = false;

    if (rpc) {
      await stopRpcClientSafe(rpc, this.repoRoot);
    }
    this.stopping = false;
  }

  async prompt(params: AgentBackendPromptParams): Promise<AgentBackendPromptResult> {
    if (!this.rpc) {
      throw new Error("Pi RPC backend is not started");
    }

    try {
      const disposition = await this.rpc.prompt(
        params.message,
        params.images,
        params.streamingBehavior
      );
      if (disposition === "started") {
        this.isRunning = true;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
      }
      return { disposition };
    } catch (err) {
      this.isRunning = false;
      this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      const raw = err instanceof Error ? err.message : String(err);
      const formatted = isCredentialErrorText(raw) ? formatCredentialHint(raw) : raw;
      this.emit({ sessionId: this.sessionId, type: "error", message: formatted });
      throw new Error(formatted);
    }
  }

  async abort(): Promise<void> {
    if (!this.rpc) return;
    this.clearPendingApprovals("agent aborted");
    await this.rpc.abort();
    this.isRunning = false;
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
    this.currentModelLabel = `${provider}/${modelId}`;
    return result;
  }

  async setThinkingLevel(level: string): Promise<void> {
    if (!this.rpc) {
      throw new Error("Pi RPC backend is not started");
    }
    await this.rpc.setThinkingLevel(level);
    this.thinkingLevel = level;
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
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
      isRunning: Boolean(st?.isStreaming ?? this.isRunning),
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
      reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined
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

  resolveApprovalDialog(approvalId: string, decision: "approve" | "deny"): boolean {
    let dialog = this.pendingApprovalDialogs.get(approvalId);
    let dialogKey = approvalId;
    if (!dialog) {
      for (const [k, candidate] of this.pendingApprovalDialogs.entries()) {
        if (candidate.id === approvalId) {
          dialog = candidate;
          dialogKey = k;
          break;
        }
      }
    }
    if (!dialog) return false;

    if (dialog.timer) clearTimeout(dialog.timer);
    this.pendingApprovalDialogs.delete(dialogKey);
    this.sendExtensionUiResponse(
      dialog.id,
      dialog.method === "confirm"
        ? { confirmed: decision === "approve" }
        : pickSelectOptionForDecision(dialog.options, decision)
    );
    this.emit({
      sessionId: this.sessionId,
      type: "approval_resolved",
      id: dialog.approvalId,
      decision
    });
    return true;
  }

  getPendingApprovals(): ApprovalItem[] {
    const items: ApprovalItem[] = [];
    for (const dialog of this.pendingApprovalDialogs.values()) {
      items.push({
        id: dialog.approvalId,
        toolName: dialog.toolName,
        summary: dialog.summary,
        risk: "high",
        createdAt: dialog.createdAt,
        status: "pending"
      });
    }
    return items;
  }

  private sendExtensionUiResponse(
    id: string,
    payload: { value: string } | { confirmed: boolean } | { cancelled: true }
  ): void {
    const stdin = this.rpc?.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return;
    try {
      stdin.write(JSON.stringify({ type: "extension_ui_response", id, ...payload }) + "\n");
    } catch {
      // 忽略关闭过程中的写入竞态
    }
  }

  private clearPendingApprovals(reason?: string): void {
    for (const [key, dialog] of this.pendingApprovalDialogs.entries()) {
      if (dialog.timer) clearTimeout(dialog.timer);
      this.pendingApprovalDialogs.delete(key);
      this.sendExtensionUiResponse(dialog.id, { cancelled: true });
      this.emit({
        sessionId: this.sessionId,
        type: "approval_resolved",
        id: dialog.approvalId,
        decision: "deny"
      });
    }
    if (reason && this.pendingApprovalDialogs.size > 0) {
      this.pendingApprovalDialogs.clear();
    }
  }

  private handleRpcEvent(raw: Record<string, any>): void {
    const sessionId = this.sessionId;
    const type = String(raw?.type ?? "");

    if (type === "extension_ui_request") {
      const reqId = String(raw.id ?? "");
      const method = String(raw.method ?? "");
      if (method === "notify") {
        const level =
          raw.notifyType === "error"
            ? "error"
            : raw.notifyType === "warning"
              ? "warn"
              : "info";
        this.emit({
          sessionId,
          type: "system_notice",
          level,
          message: String(raw.message ?? "")
        });
        return;
      }

      if (method === "confirm" || method === "select") {
        const mode = this.permissionMode;
        const rawTitle = String(raw.title ?? "");
        const rawMessage = String(raw.message ?? "");
        const meta = parseApprovalMeta(rawTitle, rawMessage, reqId);

        if (mode === "plan" || mode === "dontAsk") {
          this.sendExtensionUiResponse(reqId, { cancelled: true });
          this.emit({
            sessionId,
            type: "system_notice",
            level: "warn",
            message: `Blocked interactive approval in ${mode} mode: ${meta.summary}`
          });
          return;
        }

        // [sandbox-escalation] 请求严禁在 auto 模式下自动批准；仅真正隔离沙箱下的 bypass 允许放行
        const allowAutoApprove =
          (!meta.isEscalation && mode === "auto") ||
          (mode === "bypass" && this.isSandboxedFn());

        if (allowAutoApprove) {
          if (method === "confirm") {
            this.sendExtensionUiResponse(reqId, { confirmed: true });
          } else {
            const opts = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
            this.sendExtensionUiResponse(reqId, pickSelectOptionForDecision(opts, "approve"));
          }
          return;
        }

        const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
        const timeoutMs =
          typeof raw.timeout === "number" && raw.timeout > 0 ? raw.timeout : 120_000;
        const createdAt = new Date().toISOString();

        const existing = this.pendingApprovalDialogs.get(meta.approvalId);
        if (existing?.timer) clearTimeout(existing.timer);

        const timer = setTimeout(() => {
          const current = this.pendingApprovalDialogs.get(meta.approvalId);
          if (!current || current.id !== reqId) return;
          this.pendingApprovalDialogs.delete(meta.approvalId);
          this.sendExtensionUiResponse(reqId, { cancelled: true });
          this.emit({
            sessionId,
            type: "approval_resolved",
            id: meta.approvalId,
            decision: "deny"
          });
        }, timeoutMs);
        timer.unref?.();

        this.pendingApprovalDialogs.set(meta.approvalId, {
          id: reqId,
          approvalId: meta.approvalId,
          method: method as "select" | "confirm",
          options,
          toolName: meta.toolName,
          summary: meta.summary,
          createdAt,
          isEscalation: meta.isEscalation,
          timer
        });

        this.emit({
          sessionId,
          type: "approval_requested",
          approval: {
            id: meta.approvalId,
            toolName: meta.toolName,
            summary: meta.summary,
            risk: "high",
            createdAt,
            status: "pending"
          }
        });
        this.emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: meta.isEscalation
            ? `Sandbox escalation requested: ${meta.summary} — please approve or deny.`
            : `Approval requested (${meta.toolName}): ${meta.summary}`
        });
        return;
      }

      if (method === "input" || method === "editor") {
        this.sendExtensionUiResponse(reqId, { cancelled: true });
      }
      return;
    }

    if (type === "extension_error") {
      this.emit({
        sessionId,
        type: "system_notice",
        level: "error",
        message: `Extension error (${String(raw.extensionPath ?? "unknown")}): ${String(raw.error ?? "")}`
      });
      return;
    }

    if (type === "agent_start") {
      this.isRunning = true;
      this.emit({ sessionId, type: "status", isRunning: true });
      return;
    }

    if (type === "message_start") {
      const msg = raw.message as Record<string, any> | undefined;
      if (msg?.role === "assistant") {
        const messageId = generateBackendMessageId();
        this.currentMessageId = messageId;
        this.lastAssistantMessageId = messageId;
        const modelLabel =
          msg.provider && msg.model ? `${msg.provider}/${msg.model}` : this.currentModelLabel;
        this.currentModelLabel = modelLabel;
        this.emit({
          sessionId,
          type: "message_start",
          messageId,
          ...(modelLabel ? { modelLabel } : {})
        });
      }
      return;
    }

    if (type === "message_update") {
      const messageId = this.currentMessageId ?? generateBackendMessageId();
      this.currentMessageId = messageId;
      this.lastAssistantMessageId = messageId;
      const ev = raw.assistantMessageEvent as Record<string, any> | undefined;
      if (!ev) return;

      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        this.emit({ sessionId, type: "text_delta", messageId, delta: ev.delta });
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
        this.emit({ sessionId, type: "thinking_delta", messageId, delta: ev.delta });
      }
      return;
    }

    if (type === "tool_execution_start") {
      const messageId =
        this.currentMessageId ?? this.lastAssistantMessageId ?? generateBackendMessageId();
      if (!this.currentMessageId && !this.lastAssistantMessageId) {
        this.currentMessageId = messageId;
      }
      this.lastAssistantMessageId = messageId;
      const tool: ToolExecutionCard = {
        id: String(raw.toolCallId ?? `tool_${Date.now()}`),
        name: String(raw.toolName ?? "tool"),
        argsSummary: summarizeToolArgs(raw.args),
        status: "running",
        startedAt: Date.now()
      };
      this.activeTools.set(tool.id, tool);
      this.toolMessageByCallId.set(tool.id, messageId);
      this.emit({ sessionId, type: "tool_start", messageId, tool });
      return;
    }

    if (type === "tool_execution_update") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId =
        this.toolMessageByCallId.get(toolId) ??
        this.currentMessageId ??
        this.lastAssistantMessageId;
      if (!messageId) return;
      const output = formatToolOutput(raw.partialResult);
      this.emit({ sessionId, type: "tool_update", messageId, toolId, output });
      return;
    }

    if (type === "tool_execution_end") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId =
        this.toolMessageByCallId.get(toolId) ??
        this.currentMessageId ??
        this.lastAssistantMessageId;
      this.activeTools.delete(toolId);
      this.toolMessageByCallId.delete(toolId);
      if (!messageId) return;
      const status = raw.isError ? "error" : "done";
      const output = formatToolOutput(raw.result);
      const durationMs = typeof raw.durationMs === "number" ? raw.durationMs : undefined;
      this.emit({
        sessionId,
        type: "tool_end",
        messageId,
        toolId,
        status,
        output,
        durationMs
      });
      return;
    }

    if (type === "message_end") {
      const msg = raw.message as Record<string, any> | undefined;
      if (msg?.role === "assistant") {
        const messageId =
          this.currentMessageId ?? this.lastAssistantMessageId ?? `msg_${Date.now()}`;
        const stopReason = String(msg.stopReason ?? "");
        if (stopReason === "error" && msg.errorMessage) {
          const errMsg = String(msg.errorMessage);
          this.emit({
            sessionId,
            type: "error",
            message: isCredentialErrorText(errMsg) ? formatCredentialHint(errMsg) : errMsg
          });
        }
        const planPending =
          this.permissionMode === "plan" && stopReason !== "toolUse" && stopReason !== "error";
        this.emit({
          sessionId,
          type: "message_end",
          messageId,
          ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
          ...(planPending ? { planPending: true } : {})
        });
        this.currentMessageId = null;
      }
      return;
    }

    if (type === "agent_end") {
      this.emit({ sessionId, type: "agent_end" });
      return;
    }

    if (type === "agent_settled") {
      this.isRunning = false;
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      this.emit({ sessionId, type: "status", isRunning: false });
    }
  }
}
