import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio
} from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { shouldRequestPlanConfirmation } from "#protocol/plan-mode";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  PermissionMode,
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
import { killProcessTreeSafe, resolveRepoRoot } from "./paths.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 0;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const VALID_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypass",
  "zen"
]);

interface PendingJsonRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingPermissionRequest {
  approvalId: string;
  rpcId: string | number;
  toolName: string;
  summary: string;
  createdAt: string;
  options: Array<{ optionId?: string; name?: string; kind?: string }>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AcpAdapterOptions {
  /** 外部 ACP 可执行命令，默认使用当前 Node 运行 `scripts/equaxis.mjs --acp` */
  command?: string;
  /** 传给外部 ACP 命令的参数列表（例如 `["--acp"]` 或 `["acp"]`） */
  args?: string[];
  /** 可选预设代理标识（如 `"equaxis" | "codex" | "opencode" | "gemini"`） */
  agentName?: string;
  repoRoot?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  promptTimeoutMs?: number;
  protocolVersion?: number;
  clientInfo?: { name: string; title?: string; version: string };
  sandboxed?: boolean;
  isSandboxed?: () => boolean;
  spawnImpl?: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ) => ChildProcessWithoutNullStreams;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => extractTextFromAcpContent(item)).filter(Boolean).join("");
  }
  if (!isPlainObject(content)) return "";
  if (content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (content.type === "content" && isPlainObject(content.content)) {
    return extractTextFromAcpContent(content.content);
  }
  if (typeof content.text === "string") return content.text;
  return "";
}

function extractUpdateDeltaText(update: Record<string, unknown>): string {
  if (update.content !== undefined) {
    const text = extractTextFromAcpContent(update.content);
    if (text) return text;
  }
  if (typeof update.text === "string") return update.text;
  if (typeof update.delta === "string") return update.delta;
  return "";
}

function formatAcpToolOutput(update: Record<string, unknown>): string {
  if (update.rawOutput !== undefined) {
    const formatted = formatToolOutput(update.rawOutput);
    if (formatted) return formatted;
  }
  if (Array.isArray(update.content)) {
    const chunks = update.content
      .map((entry) => {
        if (!isPlainObject(entry)) return "";
        if (entry.type === "content" && isPlainObject(entry.content)) {
          return extractTextFromAcpContent(entry.content);
        }
        return extractTextFromAcpContent(entry);
      })
      .filter(Boolean);
    if (chunks.length > 0) return chunks.join("\n");
  }
  return "";
}

function buildCleanEnv(
  base: NodeJS.ProcessEnv,
  ...overrides: Array<Record<string, string | undefined> | undefined>
): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = { ...base };
  const caseInsensitive = process.platform === "win32";
  const deleteKey = (targetKey: string) => {
    if (!caseInsensitive) {
      delete merged[targetKey];
      return;
    }
    const lower = targetKey.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey.toLowerCase() === lower) {
        delete merged[existingKey];
      }
    }
  };
  for (const patch of overrides) {
    if (!patch) continue;
    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined) {
        deleteKey(key);
      } else {
        if (caseInsensitive) deleteKey(key);
        merged[key] = val;
      }
    }
  }
  return merged as NodeJS.ProcessEnv;
}

/**
 * 基于 `child_process.spawn` + stdio NDJSON JSON-RPC 2.0 的 ACP 客户端适配器。
 * 可对接 `equaxis --acp` 或任意兼容 ACP 的外部 CLI 进程（Codex / OpenCode / Gemini CLI 等）。
 */
export class AcpAdapter implements AgentBackend {
  readonly kind = "acp" as const;

  private readonly repoRoot: string;
  private readonly explicitCommand?: string;
  private readonly baseArgs: string[];
  private readonly agentName?: string;
  private readonly defaultCwd?: string;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly requestTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly protocolVersion: number;
  private readonly clientInfo: { name: string; title?: string; version: string };
  private readonly isSandboxedFn: () => boolean;
  private readonly spawnImpl: NonNullable<AcpAdapterOptions["spawnImpl"]>;

  private child: ChildProcessWithoutNullStreams | null = null;
  private lastChildPid?: number;
  private stopping = false;
  private stdoutBuffer = "";
  private discardingOversizedStdoutLine = false;
  private stderrBuffer = "";
  private nextRequestId = 0;
  private readonly pending = new Map<string, PendingJsonRpc>();
  private readonly pendingPermissions = new Map<string, PendingPermissionRequest>();
  private readonly activeTools = new Map<string, ToolExecutionCard>();
  private readonly toolMessageByCallId = new Map<string, string>();
  private readonly eventListeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly exitListeners = new Set<(info: AgentBackendExitEvent) => void>();

  private sessionId = "";
  private remoteSessionId?: string;
  private permissionMode: PermissionMode = "default";
  private isRunning = false;
  private currentMessageId: string | null = null;
  private lastAssistantMessageId: string | null = null;
  private currentUserPrompt = "";
  private currentAssistantText = "";
  private turnHasTodoPlan = false;
  private turnGeneration = 0;
  private currentModelLabel?: string;
  private thinkingLevel?: string;
  private agentInfo?: { name?: string; title?: string; version?: string };
  private agentCapabilities?: Record<string, unknown>;
  private negotiatedProtocolVersion?: number | string;

  constructor(options: AcpAdapterOptions = {}) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.explicitCommand = options.command;
    this.baseArgs = Array.isArray(options.args) ? [...options.args] : [];
    this.agentName = options.agentName;
    this.defaultCwd = options.cwd;
    this.baseEnv = options.env;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.protocolVersion = options.protocolVersion ?? 1;
    this.clientInfo = options.clientInfo ?? {
      name: "equaxis-desktop",
      title: "Equaxis Desktop",
      version: "1.5.0"
    };
    this.isSandboxedFn = options.isSandboxed ?? (() => Boolean(options.sandboxed));
    this.spawnImpl = options.spawnImpl ?? spawn;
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

  isAlive(): boolean {
    return (
      !this.stopping &&
      Boolean(
        this.child &&
          this.child.exitCode === null &&
          this.child.signalCode === null &&
          this.child.stdin.writable &&
          !this.child.stdin.destroyed
      )
    );
  }

  getStderr(): string {
    return this.stderrBuffer;
  }

  getNegotiatedInfo() {
    return {
      protocolVersion: this.negotiatedProtocolVersion,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
      remoteSessionId: this.remoteSessionId,
      agentName: this.agentName
    };
  }

  private emit(event: AgentStreamEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // catch-ok: 隔离单个事件订阅方回调异常，避免影响其他监听者
      }
    }
  }

  private emitExit(info: AgentBackendExitEvent): void {
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // catch-ok: 隔离退出监听器回调异常，避免阻断后续清理
      }
    }
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > MAX_STDERR_BYTES) {
      this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_BYTES);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
    for (const [id, perm] of this.pendingPermissions.entries()) {
      if (perm.timer) clearTimeout(perm.timer);
      this.pendingPermissions.delete(id);
      this.emit({
        sessionId: this.sessionId,
        type: "approval_resolved",
        id: perm.approvalId,
        decision: "deny"
      });
    }
  }

  private resolveLaunchSpec(extraArgs?: string[]): {
    command: string;
    args: string[];
    isNodeExec: boolean;
  } {
    if (this.explicitCommand) {
      const resolvedCmd =
        this.explicitCommand === "node" ? process.execPath : this.explicitCommand;
      return {
        command: resolvedCmd,
        args: [...this.baseArgs, ...(extraArgs ?? [])],
        isNodeExec:
          resolvedCmd === process.execPath ||
          path.win32.basename(resolvedCmd).toLowerCase() === "node.exe"
      };
    }
    const defaultCli = path.join(this.repoRoot, "scripts", "equaxis.mjs");
    return {
      command: process.execPath,
      args: [defaultCli, "--acp", ...this.baseArgs, ...(extraArgs ?? [])],
      isNodeExec: true
    };
  }

  async start(options: AgentBackendStartOptions): Promise<void> {
    if (this.child) {
      await this.stop();
    }

    this.stopping = false;
    this.sessionId = options.sessionId;
    this.remoteSessionId = undefined;
    this.permissionMode = options.permissionMode ?? "default";
    this.isRunning = false;
    this.currentMessageId = null;
    this.lastAssistantMessageId = null;
    this.currentUserPrompt = "";
    this.currentAssistantText = "";
    this.turnHasTodoPlan = false;
    this.turnGeneration = 0;
    this.currentModelLabel =
      options.model?.provider && options.model?.modelId
        ? `${options.model.provider}/${options.model.modelId}`
        : undefined;
    this.thinkingLevel = options.thinkingLevel;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.stdoutBuffer = "";
    this.discardingOversizedStdoutLine = false;
    this.stderrBuffer = "";

    const resolvedCwd = path.resolve(options.cwd || this.defaultCwd || this.repoRoot);
    const launch = this.resolveLaunchSpec(options.args);
    const env = buildCleanEnv(
      process.env,
      this.baseEnv,
      options.env,
      launch.isNodeExec ? { ELECTRON_RUN_AS_NODE: "1" } : undefined
    );

    const child = this.spawnImpl(launch.command, launch.args, {
      cwd: resolvedCwd,
      env,
      windowsHide: true,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child = child;
    this.lastChildPid = child.pid;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const decodeChunk = (decoder: StringDecoder, chunk: unknown): string => {
      if (chunk === null || chunk === undefined) return "";
      if (typeof chunk === "string") return chunk;
      if (Buffer.isBuffer(chunk)) return decoder.write(chunk);
      if (ArrayBuffer.isView(chunk)) {
        return decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      return decoder.write(Buffer.from(String(chunk)));
    };

    child.stdout.on("data", (chunk: unknown) => {
      if (this.child !== child) return;
      this.handleStdoutChunk(decodeChunk(stdoutDecoder, chunk));
    });
    child.stdout.once("end", () => {
      if (this.child !== child) return;
      const tail = stdoutDecoder.end();
      if (tail) this.handleStdoutChunk(tail);
    });

    child.stderr.on("data", (chunk: unknown) => {
      if (this.child !== child) return;
      this.appendStderr(decodeChunk(stderrDecoder, chunk));
    });
    child.stderr.once("end", () => {
      if (this.child !== child) return;
      const tail = stderrDecoder.end();
      if (tail) this.appendStderr(tail);
    });

    child.stdin.on("error", (err) => {
      if (this.child !== child) return;
      this.rejectAllPending(new Error(`ACP stdin error: ${err.message}`));
    });

    const spawnErr = await new Promise<Error | null>((resolve) => {
      let settled = false;
      const done = (err: Error | null) => {
        if (settled) return;
        settled = true;
        resolve(err);
      };

      child.once("error", (err) => {
        if (this.child === child) {
          this.child = null;
        }
        const wrapped = new Error(
          `Failed to spawn ACP agent (${launch.command}): ${err.message}`
        );
        this.rejectAllPending(wrapped);
        done(wrapped);
      });

      child.once("exit", (code, signal) => {
        if (this.child === child) {
          this.child = null;
        }
        const stderrNote = this.stderrBuffer.trim()
          ? ` | stderr: ${this.stderrBuffer.trim()}`
          : "";
        const exitErr = new Error(
          `ACP agent exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrNote}`
        );
        this.rejectAllPending(exitErr);
        done(exitErr);
      });

      child.once("spawn", () => {
        done(null);
      });
    });

    if (spawnErr) {
      throw spawnErr;
    }

    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const stderrNote = this.stderrBuffer.trim() ? ` | stderr: ${this.stderrBuffer.trim()}` : "";
      const exitErr = new Error(
        `ACP agent exited (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrNote}`
      );
      this.rejectAllPending(exitErr);
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      if (this.isRunning) {
        this.isRunning = false;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      }
      this.emitExit({
        code: typeof code === "number" ? code : null,
        signal: signal ?? null
      });
    });

    try {
      const initResult = await this.sendRequest<{
        protocolVersion?: number | string;
        agentCapabilities?: Record<string, unknown>;
        agentInfo?: { name?: string; title?: string; version?: string };
      }>("initialize", {
        protocolVersion: this.protocolVersion,
        clientCapabilities: {},
        clientInfo: this.clientInfo
      });

      this.negotiatedProtocolVersion = initResult?.protocolVersion;
      this.agentCapabilities = isPlainObject(initResult?.agentCapabilities)
        ? initResult.agentCapabilities
        : undefined;
      this.agentInfo = isPlainObject(initResult?.agentInfo)
        ? (initResult.agentInfo as { name?: string; title?: string; version?: string })
        : undefined;

      const sessionResult = await this.sendRequest<{
        sessionId?: string;
        modes?: { currentModeId?: string };
      }>("session/new", {
        cwd: resolvedCwd,
        mcpServers: []
      });

      if (!sessionResult || typeof sessionResult.sessionId !== "string" || !sessionResult.sessionId) {
        throw new Error("ACP session/new response did not include a valid sessionId");
      }
      this.remoteSessionId = sessionResult.sessionId;

      if (
        options.permissionMode &&
        options.permissionMode !== (sessionResult.modes?.currentModeId ?? "default")
      ) {
        try {
          await this.setMode(options.permissionMode);
        } catch (err) {
          // 对未实现 session/set_mode（-32601）的外部 ACP CLI 温和降级；显式参数拒批（-32602）仍向上抛出
          const msg = err instanceof Error ? err.message : String(err);
          if (!/Method not found|-32601/i.test(msg)) {
            throw err;
          }
        }
      }
    } catch (err) {
      await this.stop().catch(() => {});
      const raw = err instanceof Error ? err.message : String(err);
      const stderr = this.stderrBuffer.trim();
      const combined = stderr && !raw.includes(stderr) ? `${raw}\n${stderr}` : raw;
      throw new Error(isCredentialErrorText(combined) ? formatCredentialHint(combined) : combined);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.turnGeneration += 1;
    const child = this.child;
    const pid = child?.pid ?? this.lastChildPid;
    this.child = null;
    this.lastChildPid = undefined;
    this.remoteSessionId = undefined;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.isRunning = false;
    this.currentMessageId = null;
    this.currentUserPrompt = "";
    this.currentAssistantText = "";
    this.turnHasTodoPlan = false;
    this.stdoutBuffer = "";
    this.discardingOversizedStdoutLine = false;
    this.rejectAllPending(new Error("ACP client stopped"));

    let treeKilled = false;
    // 红线 #16：先整树强杀（Windows taskkill /T /F、POSIX 进程组 -pid），再关闭 stdin，防止父进程先 EOF 退出导致孙进程孤儿泄漏
    if (pid && (!child || (child.exitCode === null && child.signalCode === null))) {
      const killResult = await killProcessTreeSafe(pid, {
        signal: "SIGKILL",
        timeoutMs: 5000,
        repoRoot: this.repoRoot
      }).catch(() => ({ pid, killed: false, reason: "kill-failed" }));
      treeKilled = Boolean(killResult?.killed);
    }

    if (child) {
      try {
        if (!child.stdin.destroyed && child.stdin.writable) {
          child.stdin.end();
        }
      } catch {
        // catch-ok: 停止后端时 stdin 可能已提前关闭
      }

      if (!treeKilled && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // catch-ok: 进程可能已在发送 SIGTERM 前退出
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 400);
          child.once("exit", done);
        });
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // catch-ok: 兜底强杀已退出进程时安全忽略
          }
        }
      }

      try {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      } catch {
        // catch-ok: 销毁子进程 stdio 流句柄时可能已被回收
      }
    }
    this.stopping = false;
  }

  async prompt(params: AgentBackendPromptParams): Promise<AgentBackendPromptResult> {
    if (!this.isAlive() || !this.remoteSessionId) {
      throw new Error("ACP backend is not started");
    }

    const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text: params.message }];
    if (Array.isArray(params.images)) {
      for (const img of params.images) {
        promptBlocks.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType
        });
      }
    }

    const turnGen = ++this.turnGeneration;
    this.currentMessageId = null;
    this.lastAssistantMessageId = null;
    this.currentUserPrompt = String(params.message ?? "");
    this.currentAssistantText = "";
    this.turnHasTodoPlan = false;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.isRunning = true;
    this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });

    try {
      const result = await this.sendRequest<{ stopReason?: string }>(
        "session/prompt",
        {
          sessionId: this.remoteSessionId,
          prompt: promptBlocks
        },
        this.promptTimeoutMs
      );

      const stopReason = String(result?.stopReason ?? "end_turn");
      if (this.turnGeneration !== turnGen) {
        return {
          disposition: "started",
          stopReason: typeof result?.stopReason === "string" ? result.stopReason : "end_turn"
        };
      }

      if (this.currentMessageId) {
        const aborted = stopReason === "cancelled" || stopReason === "refusal";
        const planPending =
          this.permissionMode === "plan" &&
          !aborted &&
          shouldRequestPlanConfirmation({
            userPrompt: this.currentUserPrompt,
            assistantText: this.currentAssistantText,
            hasTodoPlan: this.turnHasTodoPlan,
            aborted
          });
        this.emit({
          sessionId: this.sessionId,
          type: "message_end",
          messageId: this.currentMessageId,
          ...(aborted ? { aborted: true } : {}),
          ...(planPending ? { planPending: true } : {})
        });
        this.currentMessageId = null;
      }
      this.currentUserPrompt = "";
      this.currentAssistantText = "";
      this.turnHasTodoPlan = false;

      this.emit({ sessionId: this.sessionId, type: "agent_end" });
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      if (this.isRunning) {
        this.isRunning = false;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      }

      return {
        disposition: "started",
        stopReason: typeof result?.stopReason === "string" ? result.stopReason : "end_turn"
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const formatted = isCredentialErrorText(raw) ? formatCredentialHint(raw) : raw;
      if (this.turnGeneration !== turnGen) {
        throw new Error(formatted);
      }
      this.currentMessageId = null;
      this.currentUserPrompt = "";
      this.currentAssistantText = "";
      this.turnHasTodoPlan = false;
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      this.emit({ sessionId: this.sessionId, type: "error", message: formatted });
      if (this.isRunning) {
        this.isRunning = false;
        this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
      }
      throw new Error(formatted);
    }
  }

  async abort(): Promise<void> {
    if (!this.isAlive() || !this.remoteSessionId) return;

    for (const [key, perm] of this.pendingPermissions.entries()) {
      if (perm.timer) clearTimeout(perm.timer);
      this.pendingPermissions.delete(key);
      this.writeJsonLine({
        jsonrpc: "2.0",
        id: perm.rpcId,
        result: { outcome: { outcome: "cancelled" } }
      });
      this.emit({
        sessionId: this.sessionId,
        type: "approval_resolved",
        id: perm.approvalId,
        decision: "deny"
      });
    }

    this.writeJsonLine({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.remoteSessionId }
    });

    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.currentUserPrompt = "";
    this.currentAssistantText = "";
    this.turnHasTodoPlan = false;
    if (this.isRunning) {
      this.isRunning = false;
      this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (!this.isAlive() || !this.remoteSessionId) {
      this.permissionMode = mode;
      return;
    }
    await this.sendRequest("session/set_mode", {
      sessionId: this.remoteSessionId,
      modeId: mode
    });
    this.permissionMode = mode;
  }

  async getState(): Promise<AgentBackendState> {
    return {
      isRunning: this.isRunning,
      sessionId: this.sessionId,
      remoteSessionId: this.remoteSessionId,
      thinkingLevel: this.thinkingLevel,
      permissionMode: this.permissionMode,
      pid: this.child?.pid
    };
  }

  resolveApprovalDialog(approvalId: string, decision: ApprovalDecision): boolean {
    const entry = this.pendingPermissions.get(approvalId);
    if (!entry) return false;

    if (entry.timer) clearTimeout(entry.timer);
    this.pendingPermissions.delete(approvalId);

    const outcome =
      decision === "approve_session"
        ? (() => {
            const chosen =
              entry.options.find((opt) => opt.kind === "allow_always") ??
              entry.options.find((opt) => opt.kind === "allow_once") ??
              entry.options[0];
            return chosen?.optionId
              ? { outcome: "selected", optionId: chosen.optionId }
              : { outcome: "cancelled" };
          })()
        : decision === "approve"
          ? (() => {
              const chosen =
                entry.options.find(
                  (opt) => opt.kind === "allow_once" || opt.kind === "allow_always"
                ) ?? entry.options[0];
              return chosen?.optionId
                ? { outcome: "selected", optionId: chosen.optionId }
                : { outcome: "cancelled" };
            })()
          : (() => {
              const rejectOpt = entry.options.find(
                (opt) => opt.kind === "reject_once" || opt.kind === "reject_always"
              );
              return rejectOpt?.optionId
                ? { outcome: "selected", optionId: rejectOpt.optionId }
                : { outcome: "cancelled" };
            })();

    this.writeJsonLine({
      jsonrpc: "2.0",
      id: entry.rpcId,
      result: { outcome }
    });
    this.emit({
      sessionId: this.sessionId,
      type: "approval_resolved",
      id: entry.approvalId,
      decision
    });
    return true;
  }

  getPendingApprovals(): ApprovalItem[] {
    return [...this.pendingPermissions.values()].map((entry) => ({
      id: entry.approvalId,
      toolName: entry.toolName,
      summary: entry.summary,
      risk: "high",
      createdAt: entry.createdAt,
      status: "pending"
    }));
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("ACP agent stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  }

  private sendRequest<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = this.requestTimeoutMs
  ): Promise<T> {
    if (!this.isAlive()) {
      return Promise.reject(new Error(`ACP agent is not running (cannot invoke "${method}")`));
    }

    const id = ++this.nextRequestId;
    const key = String(id);
    const requestPayload = {
      jsonrpc: "2.0",
      id,
      method,
      params
    };

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(key)) return;
          this.pending.delete(key);
          const stderrNote = this.stderrBuffer.trim() ? ` (stderr: ${this.stderrBuffer.trim()})` : "";
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms${stderrNote}`));
        }, timeoutMs);
        timer.unref?.();
      }

      this.pending.set(key, {
        method,
        resolve: (val) => resolve(val as T),
        reject,
        timer
      });

      try {
        this.writeJsonLine(requestPayload);
      } catch (err) {
        const entry = this.pending.get(key);
        if (entry) {
          if (entry.timer) clearTimeout(entry.timer);
          this.pending.delete(key);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutChunk(chunk: string): void {
    let remaining = chunk;
    if (this.discardingOversizedStdoutLine) {
      const nlIndex = remaining.indexOf("\n");
      if (nlIndex === -1) return;
      this.discardingOversizedStdoutLine = false;
      remaining = remaining.slice(nlIndex + 1);
      if (!remaining) return;
    }

    this.stdoutBuffer += remaining;
    while (true) {
      const nlIndex = this.stdoutBuffer.indexOf("\n");
      if (nlIndex === -1) {
        if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_STDOUT_BUFFER_BYTES) {
          this.stdoutBuffer = "";
          this.discardingOversizedStdoutLine = true;
          console.warn(
            "[acp-adapter] discarded oversized newline-free stdout frame exceeding byte cap"
          );
        }
        break;
      }
      const line = this.stdoutBuffer.slice(0, nlIndex).replace(/\r$/, "").trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIndex + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, "utf8") > MAX_STDOUT_BUFFER_BYTES) {
        console.warn("[acp-adapter] skipped oversized stdout JSON-RPC line exceeding byte cap");
        continue;
      }
      this.handleStdoutLine(line);
    }
  }

  private handleStdoutLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(msg)) return;

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string" && msg.method.length > 0;

    // 1. JSON-RPC Response
    if (hasId && !hasMethod) {
      const key = String(msg.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      if (pending.timer) clearTimeout(pending.timer);

      if (isPlainObject(msg.error)) {
        const code = msg.error.code ?? "unknown";
        const errMsg =
          typeof msg.error.message === "string"
            ? msg.error.message
            : `ACP "${pending.method}" failed`;
        pending.reject(new Error(`ACP "${pending.method}" error (${String(code)}): ${errMsg}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. JSON-RPC Notification
    if (!hasId && hasMethod) {
      if (msg.method === "session/update" && isPlainObject(msg.params)) {
        this.handleSessionUpdate(msg.params);
      }
      return;
    }

    // 3. Server -> Client JSON-RPC Request
    if (hasId && hasMethod) {
      this.handleIncomingRequest(msg.id as string | number, msg.method as string, msg.params);
    }
  }

  private handleIncomingRequest(id: string | number, method: string, params: unknown): void {
    if (method === "ping") {
      try {
        this.writeJsonLine({ jsonrpc: "2.0", id, result: {} });
      } catch {
        // catch-ok: 回写 ping 响应时传输通道可能已随进程退出关闭
      }
      return;
    }

    if (method === "session/request_permission" && isPlainObject(params)) {
      const options = Array.isArray(params.options)
        ? (params.options.filter(isPlainObject) as Array<{
            optionId?: string;
            name?: string;
            kind?: string;
          }>)
        : [];
      const toolCall = isPlainObject(params.toolCall) ? params.toolCall : {};
      const toolName = String(toolCall.title ?? toolCall.kind ?? "tool");
      const approvalId = String(toolCall.toolCallId ?? `acp_perm_${id}`);
      const summary = summarizeToolArgs(toolCall.rawInput) || toolName;

      if (this.permissionMode === "plan" || this.permissionMode === "dontAsk") {
        this.writeJsonLine({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "cancelled" } }
        });
        this.emit({
          sessionId: this.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Blocked ACP permission request in ${this.permissionMode} mode: ${summary}`
        });
        return;
      }

      if (
        this.permissionMode === "zen" ||
        (this.permissionMode === "bypass" && this.isSandboxedFn())
      ) {
        const allowOpt =
          options.find((opt) => opt.kind === "allow_once" || opt.kind === "allow_always") ??
          options[0];
        this.writeJsonLine({
          jsonrpc: "2.0",
          id,
          result: {
            outcome: allowOpt?.optionId
              ? { outcome: "selected", optionId: allowOpt.optionId }
              : { outcome: "cancelled" }
          }
        });
        return;
      }

      const createdAt = new Date().toISOString();
      const timer = setTimeout(() => {
        if (!this.pendingPermissions.has(approvalId)) return;
        this.pendingPermissions.delete(approvalId);
        try {
          this.writeJsonLine({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "cancelled" } }
          });
        } catch {
          // catch-ok: 权限超时取消回写时通道可能已关闭
        }
        this.emit({
          sessionId: this.sessionId,
          type: "approval_resolved",
          id: approvalId,
          decision: "deny"
        });
      }, 120_000);
      timer.unref?.();

      this.pendingPermissions.set(approvalId, {
        approvalId,
        rpcId: id,
        toolName,
        summary,
        createdAt,
        options,
        timer
      });

      this.emit({
        sessionId: this.sessionId,
        type: "approval_requested",
        approval: {
          id: approvalId,
          toolName,
          summary,
          risk: "high",
          createdAt,
          status: "pending"
        }
      });
      return;
    }

    try {
      this.writeJsonLine({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported ACP client method: ${method}` }
      });
    } catch {
      // catch-ok: 回写未支持方法错误响应时通道可能已关闭
    }
  }

  private ensureAssistantMessageId(): string {
    if (this.currentMessageId) return this.currentMessageId;
    const messageId = generateBackendMessageId();
    this.currentMessageId = messageId;
    this.lastAssistantMessageId = messageId;
    this.emit({
      sessionId: this.sessionId,
      type: "message_start",
      messageId,
      ...(this.currentModelLabel ? { modelLabel: this.currentModelLabel } : {})
    });
    return messageId;
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    if (
      typeof params.sessionId === "string" &&
      this.remoteSessionId &&
      params.sessionId !== this.remoteSessionId
    ) {
      return;
    }

    const update = params.update;
    if (!isPlainObject(update) || typeof update.sessionUpdate !== "string") return;
    const kind = update.sessionUpdate;

    if (kind === "agent_message_chunk") {
      const delta = extractUpdateDeltaText(update);
      if (!delta) return;
      const messageId = this.ensureAssistantMessageId();
      this.currentAssistantText += delta;
      this.emit({
        sessionId: this.sessionId,
        type: "text_delta",
        messageId,
        delta
      });
      return;
    }

    if (kind === "agent_thought_chunk") {
      const delta = extractUpdateDeltaText(update);
      if (!delta) return;
      const messageId = this.ensureAssistantMessageId();
      this.emit({
        sessionId: this.sessionId,
        type: "thinking_delta",
        messageId,
        delta
      });
      return;
    }

    if (kind === "tool_call") {
      const messageId =
        this.currentMessageId ?? this.lastAssistantMessageId ?? this.ensureAssistantMessageId();
      const toolId = String(update.toolCallId ?? update.id ?? `tool_${Date.now()}`);
      const meta = isPlainObject(update._meta) ? update._meta : undefined;
      const toolName = String(meta?.toolName ?? update.name ?? update.title ?? update.kind ?? "tool");
      const rawTitle = typeof update.title === "string" ? update.title : "";
      const argsSummary =
        summarizeToolArgs(update.rawInput ?? update.input ?? update.arguments) ||
        (rawTitle && rawTitle !== toolName ? rawTitle : "");

      const card: ToolExecutionCard = {
        id: toolId,
        name: toolName,
        argsSummary,
        status: "running",
        startedAt: Date.now()
      };
      this.activeTools.set(toolId, card);
      this.toolMessageByCallId.set(toolId, messageId);
      this.emit({
        sessionId: this.sessionId,
        type: "tool_start",
        messageId,
        tool: card
      });

      const status = typeof update.status === "string" ? update.status : "";
      if (
        status === "completed" ||
        status === "done" ||
        status === "success" ||
        status === "failed" ||
        status === "error" ||
        status === "cancelled"
      ) {
        const finalStatus =
          status === "failed" || status === "error" || status === "cancelled" ? "error" : "done";
        if (toolName === "todo_write" && finalStatus === "done") {
          this.turnHasTodoPlan = true;
        }
        this.activeTools.delete(toolId);
        this.toolMessageByCallId.delete(toolId);
        this.emit({
          sessionId: this.sessionId,
          type: "tool_end",
          messageId,
          toolId,
          status: finalStatus,
          output: formatAcpToolOutput(update)
        });
      }
      return;
    }

    if (kind === "tool_call_update") {
      const toolId = String(update.toolCallId ?? update.id ?? "");
      if (!toolId) return;

      let messageId =
        this.toolMessageByCallId.get(toolId) ??
        this.currentMessageId ??
        this.lastAssistantMessageId;
      if (!messageId) {
        messageId = this.ensureAssistantMessageId();
      }

      if (!this.toolMessageByCallId.has(toolId) && !this.activeTools.has(toolId)) {
        const meta = isPlainObject(update._meta) ? update._meta : undefined;
        const toolName = String(meta?.toolName ?? update.name ?? update.title ?? update.kind ?? "tool");
        const card: ToolExecutionCard = {
          id: toolId,
          name: toolName,
          argsSummary: summarizeToolArgs(update.rawInput ?? update.input ?? update.arguments),
          status: "running",
          startedAt: Date.now()
        };
        this.activeTools.set(toolId, card);
        this.toolMessageByCallId.set(toolId, messageId);
        this.emit({
          sessionId: this.sessionId,
          type: "tool_start",
          messageId,
          tool: card
        });
      }

      const output = formatAcpToolOutput(update);
      const status = typeof update.status === "string" ? update.status : "in_progress";
      const meta = isPlainObject(update._meta) ? update._meta : undefined;
      const durationMs = typeof meta?.durationMs === "number" ? meta.durationMs : undefined;

      const activeTool = this.activeTools.get(toolId);
      const resolvedToolName =
        activeTool?.name ??
        String(meta?.toolName ?? update.name ?? update.title ?? update.kind ?? "");

      if (status === "completed" || status === "done" || status === "success") {
        if (resolvedToolName === "todo_write") {
          this.turnHasTodoPlan = true;
        }
        this.activeTools.delete(toolId);
        this.toolMessageByCallId.delete(toolId);
        this.emit({
          sessionId: this.sessionId,
          type: "tool_end",
          messageId,
          toolId,
          status: "done",
          output,
          durationMs
        });
      } else if (status === "failed" || status === "error" || status === "cancelled") {
        this.activeTools.delete(toolId);
        this.toolMessageByCallId.delete(toolId);
        this.emit({
          sessionId: this.sessionId,
          type: "tool_end",
          messageId,
          toolId,
          status: "error",
          output,
          durationMs
        });
      } else {
        this.emit({
          sessionId: this.sessionId,
          type: "tool_update",
          messageId,
          toolId,
          output
        });
      }
      return;
    }

    if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      if (VALID_MODES.has(update.currentModeId as PermissionMode)) {
        this.permissionMode = update.currentModeId as PermissionMode;
      }
    }
  }
}
