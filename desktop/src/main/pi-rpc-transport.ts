import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio
} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { killProcessTreeSafe, resolveRepoRoot } from "./paths.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_READY_TIMEOUT_MS = 45_000;
const DEFAULT_ABORT_TIMEOUT_MS = 10_000;
const DEFAULT_CLEAR_QUEUE_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_SETTLE_MS = 30;
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;
const BENIGN_SESSION_WARNING_RE = /Warning:\s*No project session found with id\b[^\r\n]*/gi;

export function sanitizeRpcStartupStderr(rawStderr: string): string {
  return String(rawStderr ?? "")
    .replace(BENIGN_SESSION_WARNING_RE, "")
    .replace(/\r?\n\s*\r?\n+/g, "\n")
    .trim();
}

export function resolveNonNegativeTimeoutMs(
  explicit: unknown,
  envKey: string,
  fallbackMs: number
): number {
  const candidate = explicit !== undefined && explicit !== null ? explicit : process.env[envKey];
  if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return fallbackMs;
}

export function sanitizeStartupNoticeReason(rawReason: string): string {
  const stripped = sanitizeRpcStartupStderr(rawReason)
    .replace(/\.\s*Stderr:\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || "RPC initialization timed out";
}

export function buildPromptDedupSignature(
  sessionId: string,
  params: {
    message: string;
    images?: Array<{ mimeType: string; data: string }>;
    streamingBehavior?: string;
  }
): string {
  const imgSig = Array.isArray(params.images)
    ? params.images
        .map((img) => `${img.mimeType}:${img.data.length}:${img.data.slice(0, 24)}`)
        .join("|")
    : "";
  return `${sessionId}::${params.streamingBehavior ?? ""}::${params.message}::${imgSig}`;
}

export class StreamStallWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private active = false;
  private hasProgress = false;

  constructor(
    private readonly getDelays: () => { ttftMs: number; idleMs: number; paused: boolean },
    private readonly onStall: (waitingTtft: boolean) => Promise<void> | void
  ) {}

  startTurn(): void {
    this.generation += 1;
    this.active = true;
    this.hasProgress = false;
    this.reschedule();
  }

  beginSubTurn(): void {
    if (!this.active) return;
    this.hasProgress = false;
    this.reschedule();
  }

  noteProgress(): void {
    if (!this.active) return;
    this.hasProgress = true;
    this.reschedule();
  }

  reschedule(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.active) return;
    const { ttftMs, idleMs, paused } = this.getDelays();
    if (paused) return;
    const waitingTtft = !this.hasProgress;
    const delayMs = waitingTtft ? ttftMs : idleMs;
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const expectedGen = this.generation;
    this.timer = setTimeout(() => {
      if (!this.active || this.generation !== expectedGen) return;
      if (this.getDelays().paused) return;
      this.timer = null;
      this.active = false;
      void this.onStall(waitingTtft);
    }, delayMs);
    this.timer.unref?.();
  }

  isActive(): boolean {
    return this.active;
  }

  endTurn(): void {
    this.generation += 1;
    this.active = false;
    this.hasProgress = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

function resolveTransportTimeoutMs(explicit: unknown, envKey: string, fallbackMs: number): number {
  const raw = explicit !== undefined && explicit !== null ? explicit : process.env[envKey];
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return fallbackMs;
}

export interface ManagedPiRpcProcessLike {
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
  stdin?: {
    writable?: boolean;
    destroyed?: boolean;
    write: (chunk: string) => void;
    end?: () => void;
    destroy?: () => void;
  };
  stdout?: {
    on?: (event: string, listener: (...args: any[]) => void) => void;
    once?: (event: string, listener: (...args: any[]) => void) => void;
    off?: (event: string, listener: (...args: any[]) => void) => void;
    removeListener?: (event: string, listener: (...args: any[]) => void) => void;
    destroy?: () => void;
  };
  stderr?: {
    on?: (event: string, listener: (...args: any[]) => void) => void;
    once?: (event: string, listener: (...args: any[]) => void) => void;
    off?: (event: string, listener: (...args: any[]) => void) => void;
    removeListener?: (event: string, listener: (...args: any[]) => void) => void;
    destroy?: () => void;
  };
  once?: (event: string, listener: (...args: any[]) => void) => void;
  on?: (event: string, listener: (...args: any[]) => void) => void;
  off?: (event: string, listener: (...args: any[]) => void) => void;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
}

export interface ManagedPiRpcClientOptions {
  cliPath?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  provider?: string;
  model?: string;
  args?: string[];
  repoRoot?: string;
  requestTimeoutMs?: number;
  readyTimeoutMs?: number;
  waitForReady?: boolean;
  startupSettleMs?: number;
  maxStderrBytes?: number;
  platform?: NodeJS.Platform;
  onMalformedLine?: (line: string, error: unknown) => void;
  onRpcResponse?: (response: RpcResponseEnvelope) => void;
  spawnImpl?: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ) => ManagedPiRpcProcessLike | ChildProcessWithoutNullStreams;
  killProcessTreeImpl?: (
    pid: number | undefined,
    options?: { signal?: string; timeoutMs?: number; repoRoot?: string }
  ) => Promise<{ pid: number | undefined; killed: boolean; reason?: string | null }>;
}

export interface ManagedPiRpcState {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  isStreaming?: boolean;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  pendingMessageCount?: number;
}

export interface ManagedPiRpcModelInfo {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  api?: string;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ManagedPiRpcCommandInfo {
  name: string;
  description?: string;
  source?: string;
}

export type ManagedPiExtensionUiResponsePayload =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true };

interface PendingRpcRequest {
  command: string;
  resolve: (response: RpcResponseEnvelope) => void;
  reject: (err: Error) => void;
}

export interface RpcResponseEnvelope {
  id?: string;
  type: "response";
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

function decodeStreamChunk(decoder: StringDecoder, chunk: unknown): string {
  if (chunk === null || chunk === undefined) return "";
  if (typeof chunk === "string") return chunk;
  if (Buffer.isBuffer(chunk)) return decoder.write(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
  return decoder.write(Buffer.from(String(chunk)));
}

/** 检查给定路径是否为磁盘上真实存在的目录 */
export function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** 生成缺失工作区目录的明确错误提示（避免 Windows spawn ENOENT 误报为 executable 缺失） */
export function buildMissingWorkspaceError(dirPath: string): Error {
  return new Error(
    `Workspace directory does not exist (it may have been deleted, moved, or cleaned): ${dirPath}`
  );
}

function formatSpawnProcessError(
  err: Error,
  ctx: { resolvedCwd?: string; cliPath: string; stderr: string }
): Error {
  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
    if (ctx.resolvedCwd && !isExistingDirectory(ctx.resolvedCwd)) {
      return buildMissingWorkspaceError(ctx.resolvedCwd);
    }
    if (!fs.existsSync(ctx.cliPath)) {
      return new Error(`Equaxis CLI entry does not exist: ${ctx.cliPath}`);
    }
  }
  return new Error(`Agent process error: ${err.message}. Stderr: ${ctx.stderr}`);
}

/**
 * 自建 Pi `--mode rpc` stdio JSONL 传输客户端。
 * 强制通过 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` + `windowsHide: true` + `shell: false` 启动，
 * 并使用 `StringDecoder("utf8")` 严格按 `\n` 切分事件与响应帧。
 */
export class ManagedPiRpcClient {
  process: ManagedPiRpcProcessLike | null = null;
  readonly pendingRequests = new Map<string, PendingRpcRequest>();

  private readonly options: ManagedPiRpcClientOptions;
  private readonly repoRoot: string;
  private readonly requestTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly startupSettleMs: number;
  private readonly maxStderrBytes: number;
  private readonly platform: NodeJS.Platform;
  private readonly spawnImpl: NonNullable<ManagedPiRpcClientOptions["spawnImpl"]>;
  private readonly killProcessTreeImpl: NonNullable<
    ManagedPiRpcClientOptions["killProcessTreeImpl"]
  >;

  private readonly eventListeners = new Set<(event: Record<string, any>) => void>();
  private requestId = 0;
  private stderr = "";
  private exitError: Error | null = null;
  private initialState: ManagedPiRpcState | null = null;
  private cleanupStreamListeners: (() => void) | null = null;

  constructor(options: ManagedPiRpcClientOptions = {}) {
    this.options = options;
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.requestTimeoutMs = resolveTransportTimeoutMs(
      options.requestTimeoutMs,
      "EQUAXIS_PI_RPC_REQUEST_TIMEOUT_MS",
      DEFAULT_REQUEST_TIMEOUT_MS
    );
    this.readyTimeoutMs = resolveTransportTimeoutMs(
      options.readyTimeoutMs,
      "EQUAXIS_PI_RPC_READY_TIMEOUT_MS",
      DEFAULT_READY_TIMEOUT_MS
    );
    this.startupSettleMs =
      typeof options.startupSettleMs === "number" && options.startupSettleMs >= 0
        ? options.startupSettleMs
        : DEFAULT_STARTUP_SETTLE_MS;
    this.maxStderrBytes =
      typeof options.maxStderrBytes === "number" && options.maxStderrBytes > 0
        ? options.maxStderrBytes
        : DEFAULT_MAX_STDERR_BYTES;
    this.platform = options.platform ?? process.platform;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.killProcessTreeImpl = options.killProcessTreeImpl ?? killProcessTreeSafe;
  }

  async start(): Promise<void> {
    if (this.process) {
      throw new Error("Client already started");
    }

    this.exitError = null;
    this.stderr = "";
    this.initialState = null;

    const cliPath =
      this.options.cliPath ?? path.join(this.repoRoot, "scripts", "equaxis.mjs");
    const resolvedCwd = this.options.cwd ? path.resolve(this.options.cwd) : undefined;
    if (!this.options.spawnImpl) {
      if (resolvedCwd && !isExistingDirectory(resolvedCwd)) {
        throw buildMissingWorkspaceError(resolvedCwd);
      }
      if (!fs.existsSync(cliPath)) {
        throw new Error(`Equaxis CLI entry does not exist: ${cliPath}`);
      }
    }
    const spawnArgs = [cliPath, "--mode", "rpc"];
    if (this.options.provider) {
      spawnArgs.push("--provider", this.options.provider);
    }
    if (this.options.model) {
      spawnArgs.push("--model", this.options.model);
    }
    if (Array.isArray(this.options.args) && this.options.args.length > 0) {
      spawnArgs.push(...this.options.args);
    }

    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      ...this.options.env,
      ELECTRON_RUN_AS_NODE: "1"
    };
    // 对明确置为 undefined 的键做大小写不敏感移除（消除 Windows 大小写差异导致的代理残留）
    if (this.options.env) {
      const unsetLower = new Set<string>();
      for (const [k, v] of Object.entries(this.options.env)) {
        if (v === undefined) unsetLower.add(k.toLowerCase());
      }
      if (unsetLower.size > 0) {
        for (const existingKey of Object.keys(childEnv)) {
          if (unsetLower.has(existingKey.toLowerCase())) {
            delete childEnv[existingKey];
          }
        }
      }
    }

    const child = this.spawnImpl(process.execPath, spawnArgs, {
      cwd: resolvedCwd,
      env: childEnv as NodeJS.ProcessEnv,
      detached: this.platform !== "win32",
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.process = child;

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutLineBuffer = "";
    const MAX_STDOUT_LINE_BUFFER_BYTES = 16 * 1024 * 1024;

    const emitParsedLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line) return;
      this.handleLine(line);
    };

    const onStdoutData = (chunk: unknown) => {
      if (this.process !== child) return;
      stdoutLineBuffer += decodeStreamChunk(stdoutDecoder, chunk);
      if (stdoutLineBuffer.length > MAX_STDOUT_LINE_BUFFER_BYTES && !stdoutLineBuffer.includes("\n")) {
        stdoutLineBuffer = "";
        const overflowErr = new Error("Agent stdout line exceeded 16 MiB buffer limit");
        this.exitError = overflowErr;
        this.rejectPendingRequests(overflowErr);
        void this.stop();
        return;
      }
      while (true) {
        const newlineIndex = stdoutLineBuffer.indexOf("\n");
        if (newlineIndex === -1) break;
        const line = stdoutLineBuffer.slice(0, newlineIndex);
        stdoutLineBuffer = stdoutLineBuffer.slice(newlineIndex + 1);
        emitParsedLine(line);
      }
    };

    const onStdoutEnd = () => {
      if (this.process !== child) return;
      stdoutLineBuffer += stdoutDecoder.end();
      if (stdoutLineBuffer.length > 0) {
        const remainder = stdoutLineBuffer;
        stdoutLineBuffer = "";
        emitParsedLine(remainder);
      }
    };

    const onStderrData = (chunk: unknown) => {
      if (this.process !== child) return;
      this.appendStderr(decodeStreamChunk(stderrDecoder, chunk));
    };

    const onStderrEnd = () => {
      if (this.process !== child) return;
      const tail = stderrDecoder.end();
      if (tail) this.appendStderr(tail);
    };

    const onStdinError = (error: Error) => {
      if (this.process !== child) return;
      const stdinErr =
        this.exitError ??
        new Error(`Agent process stdin error: ${error.message}. Stderr: ${this.stderr}`);
      this.exitError = stdinErr;
      this.rejectPendingRequests(stdinErr);
    };

    child.stdout?.on?.("data", onStdoutData);
    child.stdout?.on?.("end", onStdoutEnd);
    child.stderr?.on?.("data", onStderrData);
    child.stderr?.on?.("end", onStderrEnd);
    (child.stdin as { on?: (ev: string, fn: (err: Error) => void) => void } | undefined)?.on?.(
      "error",
      onStdinError
    );

    this.cleanupStreamListeners = () => {
      const detach = (emitter: any, event: string, fn: (...args: any[]) => void) => {
        if (!emitter) return;
        if (typeof emitter.off === "function") emitter.off(event, fn);
        else if (typeof emitter.removeListener === "function") emitter.removeListener(event, fn);
      };
      detach(child.stdout, "data", onStdoutData);
      detach(child.stdout, "end", onStdoutEnd);
      detach(child.stderr, "data", onStderrData);
      detach(child.stderr, "end", onStderrEnd);
      detach(child.stdin, "error", onStdinError);
    };

    let earlyExit: Error | null = null;
    const waitBoot = new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };

      child.once?.("error", (err: Error) => {
        if (this.process !== child) return;
        const wrapped = formatSpawnProcessError(err, {
          resolvedCwd,
          cliPath,
          stderr: this.stderr
        });
        this.exitError = wrapped;
        earlyExit = wrapped;
        this.rejectPendingRequests(wrapped);
        finish();
      });

      child.once?.("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.process !== child) return;
        const exitErr = this.createProcessExitError(code, signal);
        this.exitError = exitErr;
        earlyExit = exitErr;
        this.rejectPendingRequests(exitErr);
        finish();
      });

      if (this.startupSettleMs === 0) {
        queueMicrotask(finish);
      } else {
        timer = setTimeout(finish, this.startupSettleMs);
      }
    });

    await waitBoot;

    if (earlyExit) {
      this.cleanupStreamListeners?.();
      this.cleanupStreamListeners = null;
      if (this.process === child) {
        this.process = null;
      }
      throw earlyExit;
    }

    if (child.exitCode !== null && child.exitCode !== undefined) {
      const exitErr =
        this.exitError ?? this.createProcessExitError(child.exitCode, child.signalCode ?? null);
      this.exitError = exitErr;
      this.cleanupStreamListeners?.();
      this.cleanupStreamListeners = null;
      if (this.process === child) {
        this.process = null;
      }
      throw exitErr;
    }

    if (this.options.waitForReady !== false) {
      try {
        await this.waitForReady(this.readyTimeoutMs);
      } catch (err) {
        await this.stop().catch(() => {});
        throw err;
      }
    }
  }

  getInitialState(): ManagedPiRpcState | null {
    return this.initialState;
  }

  async waitForReady(timeoutMs = this.readyTimeoutMs): Promise<ManagedPiRpcState> {
    if (this.exitError) {
      throw this.exitError;
    }
    const response = await this.send({ type: "get_state" }, timeoutMs);
    const state = this.getData<ManagedPiRpcState>(response);
    this.initialState = state ?? null;
    return state;
  }

  async stop(): Promise<void> {
    const proc = this.process;
    this.process = null;
    this.cleanupStreamListeners?.();
    this.cleanupStreamListeners = null;
    this.rejectPendingRequests(new Error("RPC client stopped"));

    if (!proc) {
      return;
    }

    const pid = proc.pid;
    let treeKilled = false;
    // 红线 #16：先按进程树统一清理（Windows taskkill /T /F、POSIX 进程组 -pid），再关闭 stdin，
    // 杜绝先关闭 stdin 导致父进程先 EOF 退出、遗留孙进程 pi-coding-agent
    if (pid && proc.exitCode == null && proc.signalCode == null) {
      const killResult = await this.killProcessTreeImpl(pid, {
        signal: "SIGKILL",
        timeoutMs: 5000,
        repoRoot: this.repoRoot
      }).catch(() => ({ pid, killed: false, reason: "kill-failed" }));
      treeKilled = Boolean(killResult?.killed);
    }

    try {
      if (proc.stdin && proc.stdin.writable && !proc.stdin.destroyed) {
        proc.stdin.end?.();
      }
    } catch {
      // catch-ok: 停止 RPC 进程时关闭 stdin 存在并发退出竞态
    }

    if (!treeKilled && proc.exitCode == null && proc.signalCode == null) {
      try {
        proc.kill?.("SIGTERM");
      } catch {
        // catch-ok: 进程可能已在发送 SIGTERM 前退出
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 400);
        if (typeof proc.once === "function") {
          proc.once("exit", finish);
        } else {
          finish();
        }
      });

      if (proc.exitCode == null && proc.signalCode == null) {
        try {
          proc.kill?.("SIGKILL");
        } catch {
          // catch-ok: 兜底强杀已退出进程时安全忽略
        }
      }
    }

    try {
      proc.stdin?.destroy?.();
      proc.stdout?.destroy?.();
      proc.stderr?.destroy?.();
    } catch {
      // catch-ok: 停止后尽力销毁子进程 stdio 流句柄
    }
  }

  onEvent(listener: (event: Record<string, any>) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  getStderr(): string {
    return this.stderr;
  }

  async prompt(
    message: string,
    images?: unknown[],
    streamingBehavior?: "steer" | "followUp"
  ): Promise<string> {
    const response = await this.send({
      type: "prompt",
      message,
      ...(images !== undefined ? { images } : {}),
      ...(streamingBehavior !== undefined ? { streamingBehavior } : {})
    });
    const data = this.getData<{ disposition?: string }>(response);
    return String(data?.disposition ?? "started");
  }

  async steer(message: string, images?: unknown[]): Promise<string> {
    const response = await this.send({
      type: "steer",
      message,
      ...(images !== undefined ? { images } : {})
    });
    const data = this.getData<{ disposition?: string }>(response);
    return String(data?.disposition ?? "queued");
  }

  async followUp(message: string, images?: unknown[]): Promise<string> {
    const response = await this.send({
      type: "follow_up",
      message,
      ...(images !== undefined ? { images } : {})
    });
    const data = this.getData<{ disposition?: string }>(response);
    return String(data?.disposition ?? "queued");
  }

  async abort(timeoutMs?: number): Promise<void> {
    const effectiveTimeout =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? timeoutMs
        : Math.min(this.requestTimeoutMs, DEFAULT_ABORT_TIMEOUT_MS);
    const response = await this.send({ type: "abort" }, effectiveTimeout, { refTimer: true });
    this.getData(response);
  }

  async clearQueue(): Promise<{ steering?: string[]; followUp?: string[] }> {
    const response = await this.send(
      { type: "clear_queue" },
      Math.min(this.requestTimeoutMs, DEFAULT_CLEAR_QUEUE_TIMEOUT_MS),
      { refTimer: true }
    );
    return this.getData<{ steering?: string[]; followUp?: string[] }>(response) ?? {};
  }

  async compact(customInstructions?: string): Promise<unknown> {
    const response = await this.send({
      type: "compact",
      ...(customInstructions !== undefined ? { customInstructions } : {})
    });
    return this.getData(response);
  }

  async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    const response = await this.send({ type: "set_model", provider, modelId });
    return this.getData<{ provider: string; id: string }>(response);
  }

  async setThinkingLevel(level: string): Promise<void> {
    const response = await this.send({ type: "set_thinking_level", level });
    this.getData(response);
  }

  async getState(): Promise<ManagedPiRpcState> {
    const response = await this.send({ type: "get_state" });
    return this.getData<ManagedPiRpcState>(response);
  }

  async getAvailableModels(): Promise<ManagedPiRpcModelInfo[]> {
    const response = await this.send({ type: "get_available_models" });
    const data = this.getData<{ models?: ManagedPiRpcModelInfo[] }>(response);
    return Array.isArray(data?.models) ? data.models : [];
  }

  async getCommands(): Promise<ManagedPiRpcCommandInfo[]> {
    const response = await this.send({ type: "get_commands" });
    const data = this.getData<{ commands?: ManagedPiRpcCommandInfo[] }>(response);
    return Array.isArray(data?.commands) ? data.commands : [];
  }

  sendExtensionUiResponse(id: string, payload: ManagedPiExtensionUiResponsePayload): boolean {
    const stdin = this.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return false;
    try {
      stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...payload })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private appendStderr(text: string): void {
    if (!text) return;
    this.stderr += text;
    if (this.stderr.length > this.maxStderrBytes) {
      this.stderr = this.stderr.slice(-this.maxStderrBytes);
    }
  }

  private handleLine(line: string): void {
    let data: Record<string, any>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      data = parsed as Record<string, any>;
    } catch (err) {
      this.options.onMalformedLine?.(line, err);
      return;
    }

    if (
      data.type === "response" &&
      typeof data.id === "string" &&
      this.pendingRequests.has(data.id)
    ) {
      const pending = this.pendingRequests.get(data.id)!;
      this.pendingRequests.delete(data.id);
      // Invoke before resolving so adapters snapshot stream counters before subsequent
      // lines in the same stdout chunk run synchronously and resolve microtasks execute.
      this.options.onRpcResponse?.(data as RpcResponseEnvelope);
      pending.resolve(data as RpcResponseEnvelope);
      return;
    }

    for (const listener of [...this.eventListeners]) {
      try {
        listener(data);
      } catch {
        // catch-ok: 隔离单个 RPC 事件监听者异常，避免影响其余订阅方
      }
    }
  }

  private createProcessExitError(
    code: number | null | undefined,
    signal: NodeJS.Signals | string | null | undefined
  ): Error {
    const cleanStderr = sanitizeRpcStartupStderr(this.stderr);
    const suffix = cleanStderr ? `. Stderr: ${cleanStderr}` : "";
    return new Error(
      `Agent process exited (code=${code ?? "null"} signal=${signal ?? "null"})${suffix}`
    );
  }

  private rejectPendingRequests(error: Error): void {
    const entries = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const entry of entries) {
      try {
        entry.reject(error);
      } catch {
        // catch-ok: 清理挂起请求时忽略单个 reject 回调抛错
      }
    }
  }

  private send(
    command: Record<string, unknown>,
    timeoutMsOverride?: number,
    options?: { refTimer?: boolean }
  ): Promise<RpcResponseEnvelope> {
    const child = this.process;
    const stdin = child?.stdin;
    if (!child || !stdin) {
      return Promise.reject(new Error("Client not started"));
    }
    if (this.exitError) {
      return Promise.reject(this.exitError);
    }
    if (child.exitCode !== null && child.exitCode !== undefined) {
      const error = this.createProcessExitError(child.exitCode, child.signalCode);
      this.exitError = error;
      return Promise.reject(error);
    }
    if (stdin.destroyed || !stdin.writable) {
      const cleanStderr = sanitizeRpcStartupStderr(this.stderr);
      const error = new Error(
        `Agent process stdin is not writable${cleanStderr ? `. Stderr: ${cleanStderr}` : ""}`
      );
      this.exitError = error;
      return Promise.reject(error);
    }

    const id = `req_${++this.requestId}`;
    const cmdName = String(command.type ?? "unknown");
    const fullCommand = { ...command, id };
    const effectiveTimeoutMs =
      typeof timeoutMsOverride === "number" && timeoutMsOverride > 0
        ? timeoutMsOverride
        : this.requestTimeoutMs;

    return new Promise<RpcResponseEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        const cleanStderr = sanitizeRpcStartupStderr(this.stderr);
        const suffix = cleanStderr ? `. Stderr: ${cleanStderr}` : "";
        reject(new Error(`Timeout waiting for response to ${cmdName}${suffix}`));
      }, effectiveTimeoutMs);
      if (!options?.refTimer) {
        timer.unref?.();
      }

      this.pendingRequests.set(id, {
        command: cmdName,
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });

      try {
        stdin.write(`${JSON.stringify(fullCommand)}\n`);
      } catch (err) {
        const writeError = err instanceof Error ? err : new Error(String(err));
        const pending = this.pendingRequests.get(id);
        this.pendingRequests.delete(id);
        pending?.reject(writeError);
      }
    });
  }

  private getData<T = unknown>(response: RpcResponseEnvelope): T {
    if (!response.success) {
      throw new Error(response.error || `Agent RPC command "${response.command ?? "unknown"}" failed`);
    }
    return response.data as T;
  }
}
