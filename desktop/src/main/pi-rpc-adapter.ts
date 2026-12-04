import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
  risk: string;
  createdAt: string;
  isEscalation: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface StructuredApprovalEventPayload {
  version: number;
  kind: "approval.request" | "sandbox.escalation";
  approvalId: string;
  toolCallId?: string;
  toolName: string;
  risk: "low" | "medium" | "high" | "blocked";
  reason: string;
  summary: string;
  isEscalation: boolean;
  escalationKind?: string;
  blockedTarget?: string;
  currentTier?: string;
  requestedTier?: string;
  rememberForSession: boolean;
  createdAt: string;
}

interface ApprovalEventsProtocolModule {
  APPROVAL_PROTOCOL_VERSION: number;
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: string;
  STRUCTURED_APPROVAL_STATUS_PREFIX?: string;
  STRUCTURED_APPROVAL_KINDS?: readonly string[];
  parseStructuredApprovalStatus: (
    statusKey: unknown,
    statusText: unknown
  ) => StructuredApprovalEventPayload | null;
  parseLegacyApprovalMeta: (
    titleRaw: unknown,
    messageRaw: unknown,
    fallbackId: unknown
  ) => StructuredApprovalEventPayload;
}

interface StagedStructuredApprovalEntry {
  event: StructuredApprovalEventPayload;
  receivedAt: number;
}

const APPROVAL_PROTOCOL_REL = ["packages", "protocol", "approval-events.mjs"] as const;
const APPROVAL_PROTOCOL_STATUS_KEY = "equaxis.event";
const APPROVAL_PROTOCOL_STATUS_PREFIX = "equaxis.event:v1:";
const STRUCTURED_EVENT_TTL_MS = 60_000;
const MAX_STAGED_STRUCTURED_EVENTS = 32;
const FALLBACK_VALID_RISKS = new Set(["low", "medium", "high", "blocked"]);
const FALLBACK_VALID_KINDS = new Set(["approval.request", "sandbox.escalation"]);

const FALLBACK_SECRET_RULES: ReadonlyArray<{
  pattern: RegExp;
  replace: (match: string, ...captures: string[]) => string | null;
}> = [
  {
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
    replace: (_match, prefix, secret) =>
      String(secret).includes("[REDACTED") ? null : `${prefix}[REDACTED]@`
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eqc1_[A-Za-z0-9_-]{8,})\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
    replace: (_match, prefix, token) =>
      String(token).includes("[REDACTED") ? null : `${prefix}[REDACTED]`
  },
  {
    pattern:
      /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
    replace: (_match, keyName, sep, quote, val) =>
      String(val).includes("[REDACTED") ? null : `${keyName}${sep}${quote}[REDACTED]${quote}`
  }
];

function fallbackRedactText(raw: unknown, maxLen: number, singleLine = false): string {
  if (raw === undefined || raw === null) return "";
  let text = String(raw);
  if (text.length > 8192) text = text.slice(0, 8192);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  for (const rule of FALLBACK_SECRET_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    text = text.replace(re, (match, ...args) => {
      const captures =
        typeof args[args.length - 1] === "string" ? args.slice(0, -2) : args.slice(0, -3);
      const replaced = rule.replace(match, ...captures);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  text = singleLine ? text.replace(/[\r\n\t]+/g, " ") : text.replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;
  if (maxLen <= 1) return trimmed.slice(0, maxLen);
  let cut = trimmed.slice(0, maxLen - 1);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

// 打包态脱离根仓时的离线安全兜底实现（语义与 packages/protocol/approval-events.mjs 保持一致）
const FALLBACK_APPROVAL_PROTOCOL: ApprovalEventsProtocolModule = {
  APPROVAL_PROTOCOL_VERSION: 1,
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: APPROVAL_PROTOCOL_STATUS_KEY,
  STRUCTURED_APPROVAL_STATUS_PREFIX: APPROVAL_PROTOCOL_STATUS_PREFIX,
  STRUCTURED_APPROVAL_KINDS: ["approval.request", "sandbox.escalation"],
  parseStructuredApprovalStatus(statusKey: unknown, statusText: unknown) {
    if (statusKey !== APPROVAL_PROTOCOL_STATUS_KEY || typeof statusText !== "string") return null;
    const trimmed = statusText.trim();
    if (!trimmed || trimmed.length > 16 * 1024 || !trimmed.startsWith(APPROVAL_PROTOCOL_STATUS_PREFIX)) {
      return null;
    }
    const jsonPart = trimmed.slice(APPROVAL_PROTOCOL_STATUS_PREFIX.length).trim();
    if (!jsonPart) return null;
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(jsonPart);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      raw = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    if (raw.version !== undefined && raw.version !== 1) return null;
    const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
    if (!FALLBACK_VALID_KINDS.has(kind)) return null;
    const approvalId =
      typeof raw.approvalId === "string" ? fallbackRedactText(raw.approvalId, 128, true) : "";
    if (!approvalId) return null;
    if (raw.isEscalation !== undefined && typeof raw.isEscalation !== "boolean") return null;
    if (kind === "sandbox.escalation" && raw.isEscalation === false) return null;
    if (raw.rememberForSession !== undefined && typeof raw.rememberForSession !== "boolean") return null;
    let toolName =
      typeof raw.toolName === "string" ? fallbackRedactText(raw.toolName, 64, true) : "";
    if (!toolName) {
      if (kind === "sandbox.escalation") toolName = "sandbox_escalation";
      else return null;
    }
    const rawRisk = typeof raw.risk === "string" ? raw.risk.trim().toLowerCase() : "high";
    if (raw.risk !== undefined && raw.risk !== null && !FALLBACK_VALID_RISKS.has(rawRisk)) {
      return null;
    }
    const risk = (FALLBACK_VALID_RISKS.has(rawRisk) ? rawRisk : "high") as
      | "low"
      | "medium"
      | "high"
      | "blocked";
    const reason =
      (typeof raw.reason === "string" ? fallbackRedactText(raw.reason, 512) : "") ||
      (kind === "sandbox.escalation" ? "Blocked by sandbox policy" : "Approval required");
    const summary =
      (typeof raw.summary === "string" ? fallbackRedactText(raw.summary, 1024) : "") || reason;
    const createdAt =
      typeof raw.createdAt === "string" && Number.isFinite(Date.parse(raw.createdAt))
        ? fallbackRedactText(raw.createdAt, 64, true)
        : new Date().toISOString();
    const toolCallId =
      typeof raw.toolCallId === "string"
        ? fallbackRedactText(raw.toolCallId, 128, true) || undefined
        : undefined;
    const escalationKind =
      typeof raw.escalationKind === "string"
        ? fallbackRedactText(raw.escalationKind, 64, true) || undefined
        : undefined;
    const blockedTarget =
      typeof raw.blockedTarget === "string"
        ? fallbackRedactText(raw.blockedTarget, 512, true) || undefined
        : undefined;
    const currentTier =
      typeof raw.currentTier === "string"
        ? fallbackRedactText(raw.currentTier, 64, true) || undefined
        : undefined;
    const requestedTier =
      typeof raw.requestedTier === "string"
        ? fallbackRedactText(raw.requestedTier, 64, true) || undefined
        : undefined;

    return {
      version: 1,
      kind: kind as "approval.request" | "sandbox.escalation",
      approvalId,
      ...(toolCallId ? { toolCallId } : {}),
      toolName,
      risk,
      reason,
      summary,
      isEscalation: kind === "sandbox.escalation" ? true : raw.isEscalation === true,
      ...(escalationKind ? { escalationKind } : {}),
      ...(blockedTarget ? { blockedTarget } : {}),
      ...(currentTier ? { currentTier } : {}),
      ...(requestedTier ? { requestedTier } : {}),
      rememberForSession: raw.rememberForSession === true,
      createdAt
    };
  },
  parseLegacyApprovalMeta(titleRaw: unknown, messageRaw: unknown, fallbackId: unknown) {
    const title = typeof titleRaw === "string" ? titleRaw : String(titleRaw ?? "");
    const message = typeof messageRaw === "string" ? messageRaw : String(messageRaw ?? "");
    const combined = `${title}\n${message}`;
    const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
    const tagMatch =
      /\[approval:([^\]]+)\]/.exec(title) ?? /\[approval:([^\]]+)\]/.exec(message);
    const taggedId = tagMatch?.[1] ? fallbackRedactText(tagMatch[1], 128, true) : "";
    const fallbackClean = fallbackRedactText(fallbackId, 128, true);
    const approvalId = taggedId || fallbackClean || `apr-${crypto.randomUUID().slice(0, 12)}`;
    const cleanedTitle = title
      .replace(/\[approval:[^\]]+\]/g, "")
      .replace(/\[sandbox-escalation\]/gi, "")
      .trim();
    const cleanedMessage = message
      .replace(/\[approval:[^\]]+\]/g, "")
      .replace(/\[sandbox-escalation\]/gi, "")
      .trim();
    const toolMatch = /High-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
    const toolName = isEscalation
      ? "sandbox_escalation"
      : fallbackRedactText(toolMatch?.[1] ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool"), 64, true) ||
        "tool";
    const summary =
      fallbackRedactText(cleanedMessage || cleanedTitle || "Requires explicit confirmation", 1024) ||
      "Requires explicit confirmation";
    const reason = fallbackRedactText(cleanedTitle || summary, 512) || summary;
    const escKindMatch = isEscalation ? /Sandbox Escalation\s*\(([^)]+)\)/i.exec(cleanedTitle) : null;
    const escalationKind = escKindMatch?.[1]
      ? fallbackRedactText(escKindMatch[1].toLowerCase(), 64, true)
      : undefined;

    return {
      version: 1,
      kind: isEscalation ? "sandbox.escalation" : "approval.request",
      approvalId,
      ...(taggedId ? { toolCallId: taggedId } : {}),
      toolName,
      risk: "high",
      reason,
      summary,
      isEscalation,
      ...(escalationKind ? { escalationKind } : {}),
      rememberForSession: false,
      createdAt: new Date().toISOString()
    };
  }
};

const approvalProtocolCache = new Map<string, ApprovalEventsProtocolModule>();

function resolveEffectiveApprovalRepoRoot(explicitRepoRoot?: string): string | null {
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }
  const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
  if (envRoot) {
    const resolved = path.resolve(envRoot);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const resolved = resolveRepoRoot();
  return resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
}

function resolveApprovalProtocolFilePath(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  const repoRoot = resolveEffectiveApprovalRepoRoot(explicitRepoRoot);
  if (!repoRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(repoRoot, ...APPROVAL_PROTOCOL_REL);
  if (!fs.existsSync(modulePath)) {
    return { repoRoot, modulePath: null };
  }
  return { repoRoot, modulePath };
}

function isValidApprovalProtocolModule(
  mod: Partial<ApprovalEventsProtocolModule> | null | undefined
): mod is ApprovalEventsProtocolModule {
  return Boolean(
    mod &&
      typeof mod.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY === "string" &&
      typeof mod.parseStructuredApprovalStatus === "function" &&
      typeof mod.parseLegacyApprovalMeta === "function"
  );
}

function tryLoadApprovalProtocolSync(explicitRepoRoot?: string): ApprovalEventsProtocolModule | null {
  const { repoRoot, modulePath } = resolveApprovalProtocolFilePath(explicitRepoRoot);
  if (!repoRoot || !modulePath) {
    return null;
  }
  const cached = approvalProtocolCache.get(repoRoot);
  if (cached) {
    return cached;
  }
  try {
    const baseUrl =
      typeof import.meta?.url === "string" && import.meta.url
        ? import.meta.url
        : pathToFileURL(process.argv[1] || process.cwd()).href;
    const req = createRequire(baseUrl);
    const loaded = req(modulePath) as Partial<ApprovalEventsProtocolModule> | null;
    if (isValidApprovalProtocolModule(loaded)) {
      approvalProtocolCache.set(repoRoot, loaded);
      return loaded;
    }
  } catch {
    // 脱离根仓或运行环境不支持同步 require(esm) 时由异步预热或安全兜底接管
  }
  return null;
}

function resolveApprovalProtocol(explicitRepoRoot?: string): ApprovalEventsProtocolModule {
  return tryLoadApprovalProtocolSync(explicitRepoRoot) ?? FALLBACK_APPROVAL_PROTOCOL;
}

/**
 * 异步预热 `packages/protocol/approval-events.mjs` 单一事实源并写入同步解析缓存。
 * 脱离根仓打包态无法加载时返回 `false`，由本地离线兜底无缝接管。
 */
export async function preloadApprovalEventsProtocol(repoRoot?: string): Promise<boolean> {
  const { repoRoot: effectiveRoot, modulePath } = resolveApprovalProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  if (approvalProtocolCache.has(effectiveRoot)) {
    return true;
  }
  try {
    const loaded = await importRepoModule<Partial<ApprovalEventsProtocolModule>>(
      "packages/protocol/approval-events.mjs",
      effectiveRoot
    );
    if (isValidApprovalProtocolModule(loaded)) {
      approvalProtocolCache.set(effectiveRoot, loaded);
      return true;
    }
  } catch {
    // 脱离根仓或加载失败时安全降级为离线兜底实现
  }
  return false;
}

/**
 * 只读检查当前有效工作区是否已命中并缓存 `packages/protocol/approval-events.mjs`。
 */
export function isApprovalEventsProtocolLoaded(repoRoot?: string): boolean {
  const { repoRoot: effectiveRoot, modulePath } = resolveApprovalProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  return approvalProtocolCache.has(effectiveRoot);
}

/**
 * 返回当前结构化审批事件解析命中的来源标识（`"packages/protocol/approval-events.mjs"` 或 `"fallback"`）。
 */
export function getApprovalEventsProtocolSource(
  repoRoot?: string
): "packages/protocol/approval-events.mjs" | "fallback" {
  return isApprovalEventsProtocolLoaded(repoRoot)
    ? "packages/protocol/approval-events.mjs"
    : "fallback";
}

/**
 * 返回结构化审批协议加载诊断详情，便于互操作与打包态离线兜底测试校验。
 */
export function getApprovalEventsProtocolDiagnostics(repoRoot?: string): {
  loaded: boolean;
  source: "packages/protocol/approval-events.mjs" | "fallback";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveApprovalProtocolFilePath(repoRoot);
  const loaded = Boolean(
    effectiveRoot && modulePath && approvalProtocolCache.has(effectiveRoot)
  );
  return {
    loaded,
    source: loaded ? "packages/protocol/approval-events.mjs" : "fallback",
    repoRoot: effectiveRoot,
    modulePath
  };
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
  private readonly explicitRepoRoot?: string;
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
  private readonly stagedStructuredEvents: StagedStructuredApprovalEntry[] = [];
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
    this.clearStagedStructuredEvents();

    const [{ RpcClient }] = await Promise.all([
      this.loadPiModule(),
      preloadApprovalEventsProtocol(this.explicitRepoRoot)
    ]);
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
      this.clearStagedStructuredEvents();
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
    this.clearStagedStructuredEvents();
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
    this.clearStagedStructuredEvents();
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
        risk: dialog.risk || "high",
        createdAt: dialog.createdAt,
        status: "pending"
      });
    }
    return items;
  }

  private pruneStagedStructuredEvents(now: number = Date.now()): void {
    if (this.stagedStructuredEvents.length === 0) return;
    let writeIdx = 0;
    for (let i = 0; i < this.stagedStructuredEvents.length; i += 1) {
      const entry = this.stagedStructuredEvents[i];
      if (now - entry.receivedAt <= STRUCTURED_EVENT_TTL_MS) {
        this.stagedStructuredEvents[writeIdx] = entry;
        writeIdx += 1;
      }
    }
    this.stagedStructuredEvents.length = writeIdx;
    while (this.stagedStructuredEvents.length > MAX_STAGED_STRUCTURED_EVENTS) {
      this.stagedStructuredEvents.shift();
    }
  }

  private clearStagedStructuredEvents(): void {
    this.stagedStructuredEvents.length = 0;
  }

  private consumeStructuredApprovalEvent(
    raw: Record<string, any>,
    rawTitle: string,
    rawMessage: string,
    reqId: string
  ): StructuredApprovalEventPayload | null {
    this.pruneStagedStructuredEvents();
    if (this.stagedStructuredEvents.length === 0) {
      return null;
    }

    const explicitApprovalId =
      typeof raw.approvalId === "string" && raw.approvalId.trim()
        ? raw.approvalId.trim()
        : "";

    let matchIndex = -1;
    if (explicitApprovalId) {
      matchIndex = this.stagedStructuredEvents.findIndex(
        (entry) =>
          entry.event.approvalId === explicitApprovalId ||
          entry.event.toolCallId === explicitApprovalId
      );
    }

    if (matchIndex === -1 && reqId) {
      matchIndex = this.stagedStructuredEvents.findIndex(
        (entry) => entry.event.approvalId === reqId || entry.event.toolCallId === reqId
      );
    }

    if (matchIndex === -1) {
      matchIndex = this.stagedStructuredEvents.findIndex((entry) => {
        const id = entry.event.approvalId;
        const tcId = entry.event.toolCallId;
        return (
          rawTitle.includes(`[approval:${id}]`) ||
          rawMessage.includes(`[approval:${id}]`) ||
          (tcId
            ? rawTitle.includes(`[approval:${tcId}]`) || rawMessage.includes(`[approval:${tcId}]`)
            : false)
        );
      });
    }

    const chosen =
      matchIndex !== -1
        ? this.stagedStructuredEvents.splice(matchIndex, 1)[0]
        : this.stagedStructuredEvents.shift();

    return chosen?.event ?? null;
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
      if (method === "setStatus") {
        const statusKey = typeof raw.statusKey === "string" ? raw.statusKey : "";
        const protocol = resolveApprovalProtocol(this.explicitRepoRoot);
        if (statusKey === protocol.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY) {
          this.pruneStagedStructuredEvents();
          const rawText = raw.statusText;
          if (typeof rawText !== "string" || !rawText.trim()) {
            this.clearStagedStructuredEvents();
            return;
          }
          const parsed = protocol.parseStructuredApprovalStatus(statusKey, rawText);
          if (parsed) {
            const existingIdx = this.stagedStructuredEvents.findIndex(
              (entry) => entry.event.approvalId === parsed.approvalId
            );
            if (existingIdx !== -1) {
              this.stagedStructuredEvents.splice(existingIdx, 1);
            }
            this.stagedStructuredEvents.push({ event: parsed, receivedAt: Date.now() });
            this.pruneStagedStructuredEvents();
          }
        }
        return;
      }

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
        const protocol = resolveApprovalProtocol(this.explicitRepoRoot);
        const approvalEvent =
          this.consumeStructuredApprovalEvent(raw, rawTitle, rawMessage, reqId) ??
          protocol.parseLegacyApprovalMeta(rawTitle, rawMessage, reqId);
        const isEscalation =
          approvalEvent.kind === "sandbox.escalation" || approvalEvent.isEscalation === true;

        if (mode === "plan" || mode === "dontAsk") {
          this.sendExtensionUiResponse(reqId, { cancelled: true });
          this.emit({
            sessionId,
            type: "system_notice",
            level: "warn",
            message: `Blocked interactive approval in ${mode} mode: ${approvalEvent.summary}`
          });
          return;
        }

        // 结构化 sandbox.escalation / isEscalation 请求严禁在 auto 模式下自动批准；仅真正隔离沙箱下的 bypass 允许放行
        const allowAutoApprove =
          (!isEscalation && mode === "auto") ||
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
        const createdAt = approvalEvent.createdAt || new Date().toISOString();
        const risk = approvalEvent.risk || "high";

        const existing = this.pendingApprovalDialogs.get(approvalEvent.approvalId);
        if (existing?.timer) clearTimeout(existing.timer);

        const timer = setTimeout(() => {
          const current = this.pendingApprovalDialogs.get(approvalEvent.approvalId);
          if (!current || current.id !== reqId) return;
          this.pendingApprovalDialogs.delete(approvalEvent.approvalId);
          this.sendExtensionUiResponse(reqId, { cancelled: true });
          this.emit({
            sessionId,
            type: "approval_resolved",
            id: approvalEvent.approvalId,
            decision: "deny"
          });
        }, timeoutMs);
        timer.unref?.();

        this.pendingApprovalDialogs.set(approvalEvent.approvalId, {
          id: reqId,
          approvalId: approvalEvent.approvalId,
          method: method as "select" | "confirm",
          options,
          toolName: approvalEvent.toolName,
          summary: approvalEvent.summary,
          risk,
          createdAt,
          isEscalation,
          timer
        });

        this.emit({
          sessionId,
          type: "approval_requested",
          approval: {
            id: approvalEvent.approvalId,
            toolName: approvalEvent.toolName,
            summary: approvalEvent.summary,
            risk,
            createdAt,
            status: "pending"
          }
        });
        this.emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: isEscalation
            ? `Sandbox escalation requested: ${approvalEvent.summary} — please approve or deny.`
            : `Approval requested (${approvalEvent.toolName}): ${approvalEvent.summary}`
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
