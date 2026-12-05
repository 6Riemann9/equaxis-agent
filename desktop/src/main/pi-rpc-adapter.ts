import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  ApprovalOutcome,
  ModelDescriptor,
  PermissionMode,
  SessionApprovalRuleItem,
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
import { ManagedPiRpcClient } from "./pi-rpc-transport.js";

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
  method: "select" | "confirm" | "input" | "editor";
  options?: string[];
  toolName: string;
  summary: string;
  risk: string;
  createdAt: string;
  isEscalation: boolean;
  isApproval: boolean;
  reason?: string;
  ruleId?: string;
  allowHint?: string;
  signature?: string;
  timeoutMs?: number;
  rememberForSession?: boolean;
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
  ruleId?: string;
  allowHint?: string;
  timeoutMs?: number;
  sessionSignature?: string;
  rememberForSession: boolean;
  createdAt: string;
}

export interface StructuredApprovalResolvedPayload {
  version: number;
  kind: "approval.resolved";
  approvalId: string;
  toolCallId?: string;
  toolName?: string;
  outcome: ApprovalOutcome;
  reason: string;
  rememberForSession?: boolean;
  resolvedAt: string;
}

export type ParsedStructuredApprovalPayload =
  | StructuredApprovalEventPayload
  | StructuredApprovalResolvedPayload;

interface ApprovalEventsProtocolModule {
  APPROVAL_PROTOCOL_VERSION: number;
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: string;
  STRUCTURED_APPROVAL_STATUS_PREFIX?: string;
  STRUCTURED_APPROVAL_KINDS?: readonly string[];
  parseStructuredApprovalStatus: (
    statusKey: unknown,
    statusText: unknown
  ) => ParsedStructuredApprovalPayload | null;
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
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const STRUCTURED_EVENT_TTL_MS = 60_000;
const MAX_STAGED_STRUCTURED_EVENTS = 32;
const FALLBACK_VALID_RISKS = new Set(["low", "medium", "high", "blocked"]);
const FALLBACK_VALID_KINDS = new Set(["approval.request", "sandbox.escalation"]);
const FALLBACK_VALID_OUTCOMES = new Set<ApprovalOutcome>([
  "approved",
  "denied",
  "timeout",
  "cancelled"
]);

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

function formatUnexpectedExitErrorMessage(
  code: number | null,
  signal: NodeJS.Signals | null,
  rawStderr: string
): string {
  const exitParts: string[] = [];
  if (code !== null) exitParts.push(`exit code ${code}`);
  if (signal) exitParts.push(`signal ${signal}`);
  const exitSummary = exitParts.length > 0 ? exitParts.join(", ") : "unknown status";

  const lines = String(rawStderr ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const tailLines = lines.slice(-15);
  const tailJoined = tailLines.join("\n");
  const redactedTail = tailJoined ? fallbackRedactText(tailJoined.slice(-8192), 4096, false) : "";

  if (!redactedTail) {
    return `Agent process exited unexpectedly (${exitSummary}).`;
  }
  return `Agent process exited unexpectedly (${exitSummary}).\nStderr (last ${tailLines.length} line${tailLines.length === 1 ? "" : "s"}):\n${redactedTail}`;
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
    const approvalId =
      typeof raw.approvalId === "string" ? fallbackRedactText(raw.approvalId, 128, true) : "";
    if (!approvalId) return null;

    if (kind === "approval.resolved") {
      const outcomeRaw =
        typeof raw.outcome === "string" ? raw.outcome.trim().toLowerCase() : "cancelled";
      if (!FALLBACK_VALID_OUTCOMES.has(outcomeRaw as ApprovalOutcome)) return null;
      const outcome = outcomeRaw as ApprovalOutcome;
      if (raw.rememberForSession !== undefined && typeof raw.rememberForSession !== "boolean") {
        return null;
      }
      const toolCallId =
        typeof raw.toolCallId === "string"
          ? fallbackRedactText(raw.toolCallId, 128, true) || undefined
          : undefined;
      const toolName =
        typeof raw.toolName === "string"
          ? fallbackRedactText(raw.toolName, 64, true) || undefined
          : undefined;
      const reason =
        (typeof raw.reason === "string" ? fallbackRedactText(raw.reason, 512) : "") ||
        (outcome === "timeout"
          ? "Approval timed out"
          : outcome === "approved"
            ? "Approved"
            : outcome === "denied"
              ? "Denied"
              : "Cancelled");
      const rawTs = raw.resolvedAt ?? raw.createdAt;
      const resolvedAt =
        typeof rawTs === "string" && Number.isFinite(Date.parse(rawTs))
          ? fallbackRedactText(rawTs, 64, true)
          : new Date().toISOString();
      return {
        version: 1,
        kind: "approval.resolved",
        approvalId,
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        outcome,
        reason,
        ...(raw.rememberForSession === true ? { rememberForSession: true } : {}),
        resolvedAt
      };
    }

    if (!FALLBACK_VALID_KINDS.has(kind)) return null;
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
    const ruleId =
      typeof raw.ruleId === "string"
        ? fallbackRedactText(raw.ruleId, 128, true) || undefined
        : undefined;
    const sessionSignature =
      typeof raw.sessionSignature === "string"
        ? fallbackRedactText(raw.sessionSignature, 512, true) || undefined
        : undefined;
    const allowHint =
      typeof raw.allowHint === "string"
        ? fallbackRedactText(raw.allowHint, 512) || undefined
        : undefined;
    const timeoutMs =
      typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 0
        ? Math.trunc(raw.timeoutMs)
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
      ...(ruleId ? { ruleId } : {}),
      ...(allowHint ? { allowHint } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(sessionSignature ? { sessionSignature } : {}),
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
    const riskLevelMatch = /\b(Low|Medium|High)-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
    const blockedMatch = !riskLevelMatch ? /\bBlocked\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle) : null;
    const risk = (
      riskLevelMatch
        ? riskLevelMatch[1].toLowerCase()
        : blockedMatch
          ? "blocked"
          : "high"
    ) as "low" | "medium" | "high" | "blocked";
    const parsedTool = riskLevelMatch?.[2] ?? blockedMatch?.[1];
    const toolName = isEscalation
      ? "sandbox_escalation"
      : fallbackRedactText(parsedTool ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool"), 64, true) ||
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
      risk,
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
    // catch-ok: packaged runtime or environments without sync require(esm) fall back to async preload or offline parser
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
  } catch (err) {
    console.warn(
      `[pi-rpc-adapter] failed to preload approval-events protocol; falling back offline: ${fallbackRedactText(
        err instanceof Error ? err.message : String(err),
        240,
        true
      )}`
    );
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

function pickSelectOptionForDecision(
  options: string[] | undefined,
  decision: ApprovalDecision
): { value: string } | { cancelled: true } {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    if (decision === "approve_session") return { value: "Approve for this session" };
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
  }
  if (decision === "approve_session") {
    const sessionOpt =
      list.find((o) => /(session|always|本会话|记住)/i.test(o.trim())) ??
      list.find((o) => /^(approve|allow|yes|retry|once)/i.test(o.trim())) ??
      list[0];
    return { value: sessionOpt };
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

function deriveFallbackSessionSignature(toolName: string, summary: string): string {
  const cleanTool = String(toolName ?? "tool").trim().toLowerCase() || "tool";
  const cleanSummary = String(summary ?? "").trim();
  if (!cleanSummary) return cleanTool;
  if (cleanTool === "bash" || cleanTool === "exec" || cleanTool === "shell") {
    const firstCmd = cleanSummary.split(/\r?\n|&&|\|\||;/)[0]?.trim() ?? "";
    const tokens = firstCmd.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    const head = (tokens[idx] ?? cleanTool).replace(/^["']|["']$/g, "");
    const base = path.basename(head).toLowerCase() || head.toLowerCase();
    const sub = tokens[idx + 1] && !tokens[idx + 1].startsWith("-") ? ` ${tokens[idx + 1].toLowerCase()}` : "";
    return `${cleanTool}:${base}${sub}`;
  }
  const normalizedTarget = cleanSummary.replace(/\\/g, "/").slice(0, 120);
  return `${cleanTool}:${normalizedTarget}`;
}

export function isApprovalDialogRequest(
  raw: Record<string, any>,
  approvalEvent?: StructuredApprovalEventPayload | null
): boolean {
  if (approvalEvent) return true;
  if (raw?.isApproval === true) return true;
  const rawKind = typeof raw?.kind === "string" ? raw.kind.trim() : "";
  if (rawKind === "approval.request" || rawKind === "sandbox.escalation") return true;
  if (typeof raw?.approvalId === "string" && raw.approvalId.trim().length > 0) return true;
  const combined = `${String(raw?.title ?? "")}\n${String(raw?.message ?? "")}`;
  return (
    /\[approval:[^\]]+\]/i.test(combined) ||
    /\[sandbox-escalation\]/i.test(combined) ||
    /\b(?:low|medium|high)-risk\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bblocked\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bsandbox escalation\b/i.test(combined)
  );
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
  private permissionModeSynced = false;
  private isRunning = false;
  private stopping = false;
  private currentMessageId: string | null = null;
  private lastAssistantMessageId: string | null = null;
  private currentModelLabel?: string;
  private thinkingLevel?: string;
  private agentStartCounter = 0;
  private settledCounter = 0;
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
    this.isRunning = false;
    this.currentMessageId = null;
    this.lastAssistantMessageId = null;
    this.currentModelLabel = undefined;
    this.thinkingLevel = undefined;
    this.activeTools.clear();
    this.toolMessageByCallId.clear();
    this.clearStagedStructuredEvents();
    this.sessionApprovalRules.length = 0;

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

      this.clearPendingApprovals("agent process exited");
      this.clearStagedStructuredEvents();
      this.permissionModeSynced = false;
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
        code: normalizedCode,
        signal: normalizedSignal
      });
    });

    if (options.model?.provider && options.model?.modelId) {
      const targetModel = `${options.model.provider}/${options.model.modelId}`;
      try {
        await rpc.setModel(options.model.provider, options.model.modelId);
        this.currentModelLabel = targetModel;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const retained = this.currentModelLabel ?? "current default model";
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

    const startSeqBefore = this.agentStartCounter;
    const settledSeqBefore = this.settledCounter;
    try {
      const disposition = await this.rpc.prompt(
        params.message,
        params.images,
        params.streamingBehavior
      );
      if (disposition === "started") {
        const alreadySettled = this.settledCounter > settledSeqBefore;
        const alreadyStarted = this.agentStartCounter > startSeqBefore;
        if (alreadySettled) {
          if (!alreadyStarted) {
            this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
          }
          this.isRunning = false;
          this.emit({ sessionId: this.sessionId, type: "status", isRunning: false });
        } else {
          this.isRunning = true;
          this.emit({ sessionId: this.sessionId, type: "status", isRunning: true });
        }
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

  isPermissionModeSynced(): boolean {
    return this.permissionModeSynced;
  }

  async setMode(mode: PermissionMode): Promise<boolean> {
    if (this.permissionMode === mode && this.permissionModeSynced && this.isAlive()) {
      return true;
    }
    this.permissionMode = mode;
    if (!this.rpc || !this.isAlive() || this.isRunning) {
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

  resolveApprovalDialog(approvalId: string, decision: ApprovalDecision): boolean {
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
    if (
      decision === "approve_session" &&
      dialog.isApproval &&
      !dialog.isEscalation &&
      dialog.risk !== "blocked"
    ) {
      const sig = dialog.signature || deriveFallbackSessionSignature(dialog.toolName, dialog.summary);
      this.recordSessionApprovalRule(dialog.toolName, sig);
    }

    const responsePayload =
      dialog.method === "confirm"
        ? { confirmed: decision === "approve" || decision === "approve_session" }
        : dialog.method === "select"
          ? pickSelectOptionForDecision(dialog.options, decision)
          : decision === "deny"
            ? ({ cancelled: true } as const)
            : { value: "" };

    this.sendExtensionUiResponse(dialog.id, responsePayload);
    const outcome: ApprovalOutcome = decision === "deny" ? "denied" : "approved";
    this.emit({
      sessionId: this.sessionId,
      type: "approval_resolved",
      id: dialog.approvalId,
      decision,
      outcome,
      reason:
        decision === "deny"
          ? "Denied by user"
          : decision === "approve_session"
            ? "Approved for this session"
            : "Approved by user"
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
        status: "pending",
        ...(dialog.reason ? { reason: dialog.reason } : {}),
        ...(dialog.ruleId ? { ruleId: dialog.ruleId } : {}),
        ...(dialog.allowHint ? { allowHint: dialog.allowHint } : {}),
        ...(dialog.signature ? { signature: dialog.signature } : {}),
        ...(dialog.timeoutMs !== undefined ? { timeoutMs: dialog.timeoutMs } : {}),
        isEscalation: dialog.isEscalation,
        ...(dialog.rememberForSession !== undefined
          ? { rememberForSession: dialog.rememberForSession }
          : {})
      });
    }
    return items;
  }

  listSessionApprovalRules(): SessionApprovalRuleItem[] {
    return this.sessionApprovalRules.map((rule) => ({ ...rule }));
  }

  async revokeSessionApprovalRule(idOrSignature?: string): Promise<number> {
    const target = typeof idOrSignature === "string" ? idOrSignature.trim() : "";
    let removed = 0;
    if (!target || target === "*") {
      removed = this.sessionApprovalRules.length;
      this.sessionApprovalRules.length = 0;
    } else {
      for (let i = this.sessionApprovalRules.length - 1; i >= 0; i -= 1) {
        const rule = this.sessionApprovalRules[i];
        if (rule.id === target || rule.signature === target) {
          this.sessionApprovalRules.splice(i, 1);
          removed += 1;
        }
      }
    }
    if (this.rpc && this.isAlive() && !this.isRunning) {
      try {
        const commands =
          typeof this.rpc.getCommands === "function" ? await this.rpc.getCommands() : [];
        const hasCmd = Array.isArray(commands)
          ? commands.some((cmd) => String(cmd?.name ?? "").replace(/^\//, "") === "approval-rules")
          : false;
        if (hasCmd) {
          await this.rpc.prompt(target ? `/approval-rules revoke ${target}` : "/approval-rules clear");
        }
      } catch (err) {
        console.warn(
          `[pi-rpc-adapter] failed to sync approval-rules revoke via RPC: ${fallbackRedactText(
            err instanceof Error ? err.message : String(err),
            240,
            true
          )}`
        );
      }
    }
    return removed;
  }

  private recordSessionApprovalRule(toolName: string, signature: string): SessionApprovalRuleItem {
    const cleanSig = String(signature ?? "").trim();
    const existing = this.sessionApprovalRules.find((r) => r.signature === cleanSig);
    if (existing) return existing;
    const rule: SessionApprovalRuleItem = {
      id: `sar_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
      signature: cleanSig,
      toolName: String(toolName ?? "tool").trim() || "tool",
      createdAt: new Date().toISOString(),
      matchCount: 0,
      ...(this.sessionId ? { sessionId: this.sessionId } : {})
    };
    this.sessionApprovalRules.push(rule);
    return rule;
  }

  private findMatchingSessionApprovalRule(signature: string): SessionApprovalRuleItem | undefined {
    const cleanSig = String(signature ?? "").trim();
    if (!cleanSig) return undefined;
    return this.sessionApprovalRules.find((rule) => rule.signature === cleanSig);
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

  private handleStructuredApprovalResolved(payload: StructuredApprovalResolvedPayload): void {
    let dialogKey = payload.approvalId;
    let dialog = this.pendingApprovalDialogs.get(dialogKey);
    if (!dialog && payload.toolCallId) {
      dialog = this.pendingApprovalDialogs.get(payload.toolCallId);
      if (dialog) dialogKey = payload.toolCallId;
    }
    if (!dialog) return;

    if (dialog.timer) clearTimeout(dialog.timer);
    this.pendingApprovalDialogs.delete(dialogKey);

    if (payload.outcome === "approved" && payload.rememberForSession && dialog.signature) {
      this.recordSessionApprovalRule(dialog.toolName, dialog.signature);
    }

    const decision: ApprovalDecision =
      payload.outcome === "approved"
        ? payload.rememberForSession
          ? "approve_session"
          : "approve"
        : "deny";

    this.emit({
      sessionId: this.sessionId,
      type: "approval_resolved",
      id: dialog.approvalId,
      decision,
      outcome: payload.outcome,
      reason: payload.reason
    });

    if (payload.outcome === "timeout") {
      this.emit({
        sessionId: this.sessionId,
        type: "system_notice",
        level: "warn",
        message: `审批已超时 (${dialog.toolName}): ${payload.reason || dialog.summary}`
      });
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
        decision: "deny",
        outcome: "cancelled",
        reason: reason || "Approval cancelled"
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
          if (parsed && parsed.kind === "approval.resolved") {
            this.handleStructuredApprovalResolved(parsed);
            return;
          }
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

      if (method === "confirm" || method === "select" || method === "input" || method === "editor") {
        const mode = this.permissionMode;
        const rawTitle = String(raw.title ?? "");
        const rawMessage = String(raw.message ?? "");
        const protocol = resolveApprovalProtocol(this.explicitRepoRoot);
        const stagedEvent =
          method === "confirm" || method === "select"
            ? this.consumeStructuredApprovalEvent(raw, rawTitle, rawMessage, reqId)
            : null;
        const isApproval = isApprovalDialogRequest(raw, stagedEvent);

        if (!isApproval) {
          // A12: 非审批类的 ask-user 提问（select / confirm / input / editor）在 plan / dontAsk 下不误杀为 cancelled:true，
          // 而是挂起为待用户交互条目，避免自动化提问流程被强制中止。
          const approvalId = reqId || `ask-${crypto.randomUUID().slice(0, 12)}`;
          const rawTimeout =
            typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0
              ? Math.trunc(raw.timeout)
              : 0;
          const summary = rawMessage.trim() || rawTitle.trim() || `${method} requested`;
          const createdAt = new Date().toISOString();
          const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
          const existing = this.pendingApprovalDialogs.get(approvalId);
          if (existing?.timer) clearTimeout(existing.timer);
          const timer =
            rawTimeout > 0
              ? setTimeout(() => {
                  const current = this.pendingApprovalDialogs.get(approvalId);
                  if (!current || current.id !== reqId) return;
                  this.pendingApprovalDialogs.delete(approvalId);
                  this.sendExtensionUiResponse(reqId, { cancelled: true });
                  this.emit({
                    sessionId,
                    type: "approval_resolved",
                    id: approvalId,
                    decision: "deny",
                    outcome: "timeout",
                    reason: "审批已超时"
                  });
                }, rawTimeout)
              : undefined;
          timer?.unref?.();

          this.pendingApprovalDialogs.set(approvalId, {
            id: reqId,
            approvalId,
            method: method as "select" | "confirm" | "input" | "editor",
            options,
            toolName: "ask_user",
            summary,
            risk: "low",
            createdAt,
            isEscalation: false,
            isApproval: false,
            reason: rawTitle.trim() || summary,
            timeoutMs: rawTimeout,
            timer
          });
          this.emit({
            sessionId,
            type: "approval_requested",
            approval: {
              id: approvalId,
              toolName: "ask_user",
              summary,
              risk: "low",
              createdAt,
              status: "pending",
              ...(rawTitle.trim() ? { reason: rawTitle.trim() } : {}),
              timeoutMs: rawTimeout,
              isEscalation: false,
              rememberForSession: false
            }
          });
          return;
        }

        const approvalEvent =
          stagedEvent ?? protocol.parseLegacyApprovalMeta(rawTitle, rawMessage, reqId);
        const isEscalation =
          approvalEvent.kind === "sandbox.escalation" || approvalEvent.isEscalation === true;
        const risk = approvalEvent.risk || "high";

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

        // A3: auto 模式下高风险 (risk === "high" / "blocked") 与提权请求 (isEscalation) 绝不自动批准，
        // 仅允许 auto 放行非提权的低/中风险请求，或真正隔离沙箱内的 bypass 模式放行。
        const allowAutoApprove =
          (mode === "bypass" && this.isSandboxedFn()) ||
          (mode === "auto" && !isEscalation && risk !== "high" && risk !== "blocked");

        const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
        if (allowAutoApprove) {
          if (method === "confirm") {
            this.sendExtensionUiResponse(reqId, { confirmed: true });
          } else if (method === "select") {
            this.sendExtensionUiResponse(reqId, pickSelectOptionForDecision(options, "approve"));
          } else {
            this.sendExtensionUiResponse(reqId, { value: "" });
          }
          return;
        }

        const signature =
          approvalEvent.sessionSignature ||
          deriveFallbackSessionSignature(approvalEvent.toolName, approvalEvent.summary);
        if (!isEscalation && risk !== "blocked" && signature) {
          const matchedRule = this.findMatchingSessionApprovalRule(signature);
          if (matchedRule) {
            matchedRule.matchCount = (matchedRule.matchCount ?? 0) + 1;
            if (method === "confirm") {
              this.sendExtensionUiResponse(reqId, { confirmed: true });
            } else if (method === "select") {
              this.sendExtensionUiResponse(reqId, pickSelectOptionForDecision(options, "approve"));
            } else {
              this.sendExtensionUiResponse(reqId, { value: "" });
            }
            return;
          }
        }

        const rawTimeout =
          typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout >= 0
            ? Math.trunc(raw.timeout)
            : undefined;
        const structuredTimeout =
          typeof approvalEvent.timeoutMs === "number" &&
          Number.isFinite(approvalEvent.timeoutMs) &&
          approvalEvent.timeoutMs >= 0
            ? Math.trunc(approvalEvent.timeoutMs)
            : undefined;
        const effectiveTimeoutMs = rawTimeout ?? structuredTimeout ?? DEFAULT_APPROVAL_TIMEOUT_MS;
        const createdAt = approvalEvent.createdAt || new Date().toISOString();

        const existing = this.pendingApprovalDialogs.get(approvalEvent.approvalId);
        if (existing?.timer) clearTimeout(existing.timer);

        const timer =
          effectiveTimeoutMs > 0
            ? setTimeout(() => {
                const current = this.pendingApprovalDialogs.get(approvalEvent.approvalId);
                if (!current || current.id !== reqId) return;
                this.pendingApprovalDialogs.delete(approvalEvent.approvalId);
                this.sendExtensionUiResponse(reqId, { cancelled: true });
                this.emit({
                  sessionId,
                  type: "approval_resolved",
                  id: approvalEvent.approvalId,
                  decision: "deny",
                  outcome: "timeout",
                  reason: "审批已超时"
                });
                this.emit({
                  sessionId,
                  type: "system_notice",
                  level: "warn",
                  message: `审批已超时 (${approvalEvent.toolName}): ${approvalEvent.summary}`
                });
              }, effectiveTimeoutMs)
            : undefined;
        timer?.unref?.();

        this.pendingApprovalDialogs.set(approvalEvent.approvalId, {
          id: reqId,
          approvalId: approvalEvent.approvalId,
          method: method as "select" | "confirm" | "input" | "editor",
          options,
          toolName: approvalEvent.toolName,
          summary: approvalEvent.summary,
          risk,
          createdAt,
          isEscalation,
          isApproval: true,
          reason: approvalEvent.reason,
          ruleId: approvalEvent.ruleId,
          allowHint: approvalEvent.allowHint,
          signature,
          timeoutMs: effectiveTimeoutMs,
          rememberForSession: approvalEvent.rememberForSession,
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
            status: "pending",
            reason: approvalEvent.reason,
            ...(approvalEvent.ruleId ? { ruleId: approvalEvent.ruleId } : {}),
            ...(approvalEvent.allowHint ? { allowHint: approvalEvent.allowHint } : {}),
            ...(signature ? { signature } : {}),
            timeoutMs: effectiveTimeoutMs,
            isEscalation,
            rememberForSession: approvalEvent.rememberForSession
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
      this.agentStartCounter += 1;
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
      this.settledCounter += 1;
      this.isRunning = false;
      this.activeTools.clear();
      this.toolMessageByCallId.clear();
      this.emit({ sessionId, type: "status", isRunning: false });
    }
  }
}
