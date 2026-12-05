import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  ChatMessage,
  DesktopSessionInfo,
  DesktopSettings,
  ExecutionEnv,
  InlineReviewComment,
  ModelDescriptor,
  PermissionMode,
  PromptImageAttachment,
  SessionApprovalRuleItem,
  SessionDetailPayload,
  SlashCommandItem,
  ToolExecutionCard
} from "../shared/protocol.js";
import { AcpAdapter } from "./acp-adapter.js";
import {
  extractTextFromContent,
  extractThinkingFromContent,
  formatToolOutput,
  summarizeToolArgs,
  type AgentBackend,
  type AgentBackendFactory,
  type AgentBackendFactoryContext,
  type AgentBackendKind
} from "./agent-backend.js";
import { defaultConnectorPoliciesPath, readConnectorPolicies } from "./desktop-extras.js";
import { defaultSettingsPath, readDesktopSettings } from "./desktop-settings.js";
import type { EquaxisServices } from "./equaxis-services.js";
import {
  EventCursorRingBuffer,
  HubDaemonBackend,
  HubDaemonClient,
  type CursoredAgentEvent,
  type EventCursorQueryResult,
  type HubSessionSummary
} from "./hub-daemon-client.js";
import {
  readConfiguredProviderIds,
  readDefaultMainModel,
  readUserDefinedModels
} from "./model-config-service.js";
import type { NativeClient } from "./native-client.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  buildPlanModeSystemConstraint,
  formatInlineReviewCommentsForPrompt,
  validatePermissionModeChange
} from "./permission-modes.js";
import {
  PiRpcAdapter,
  stopRpcClientSafe,
  type PiCodingAgentModule,
  type PiRpcClientInstance
} from "./pi-rpc-adapter.js";
import { readProjectRuntimeOverrides } from "./projects-service.js";
import {
  defaultHooksConfigPath,
  defaultMcpServersPath,
  defaultUserSkillsDir
} from "./settings/shared.js";

export {
  formatToolOutput,
  stopRpcClientSafe,
  type AgentBackend,
  type AgentBackendFactory,
  type AgentBackendFactoryContext,
  type AgentBackendKind,
  type CursoredAgentEvent,
  type EventCursorQueryResult
};

export interface BackgroundApprovalItem extends ApprovalItem {
  sessionId: string;
  cwd: string;
}

export interface BackgroundTaskSessionSummary {
  sessionId: string;
  cwd: string;
  status: string;
  isRunning: boolean;
  startedAt: string;
  elapsedMs: number;
  lastCursor: number;
  managedByHub: boolean;
  detached: boolean;
  pendingApprovals: BackgroundApprovalItem[];
  pendingApprovalCount: number;
}

export interface BackgroundTasksSnapshot {
  managedByHub: boolean;
  sessions: BackgroundTaskSessionSummary[];
  pendingApprovals: BackgroundApprovalItem[];
  pendingApprovalCount: number;
  totalRunning: number;
  totalPendingApprovals: number;
  latestCursor: number;
  updatedAt: string;
}

const execFileAsync = promisify(execFile);

interface PiSessionInfoRaw {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  created: Date | string;
  modified: Date | string;
  messageCount: number;
  firstMessage: string;
}

interface PiSessionManagerInstance {
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getCwd(): string;
  getHeader(): { id?: string; cwd?: string; timestamp?: string } | null;
  getEntries(): Array<Record<string, any>>;
  getSessionName(): string | undefined;
  buildSessionProjection(): {
    messages: Array<Record<string, any>>;
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
  };
}

interface PiSessionManagerStatic {
  create(cwd: string, sessionDir?: string, options?: { id?: string }): PiSessionManagerInstance;
  open(path: string, sessionDir?: string, cwdOverride?: string): PiSessionManagerInstance;
  list(cwd: string, sessionDir?: string): Promise<PiSessionInfoRaw[]>;
  listAll(): Promise<PiSessionInfoRaw[]>;
}

interface PiCodingAgentWithSessions extends PiCodingAgentModule {
  SessionManager: PiSessionManagerStatic;
  RpcClient: new (options: {
    cliPath?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
    args?: string[];
  }) => PiRpcClientInstance;
}

interface ManagedSessionRuntime {
  sessionId: string;
  cwd: string;
  sessionFile?: string;
  backendKind: string;
  backend: AgentBackend;
  unsubscribeEvents: () => void;
  unsubscribeExit: () => void;
  isRunning: boolean;
  startedAt: string;
  startedAtMs: number;
  runStartedAtMs: number | null;
  lastRunElapsedMs: number;
  permissionMode: PermissionMode;
  permissionModeSynced: boolean;
  executionEnv: ExecutionEnv;
  sshHost?: string;
  connectorPolicySignature: string;
  projectEnvSignature: string;
  proxySignature: string;
  browserConfigSignature: string;
  runtimeConfigSignature: string;
  pendingRestart?: boolean;
  inFlightPrompts: number;
  currentModelLabel?: string;
  thinkingLevel?: string;
}

const VALID_EXECUTION_ENVS = new Set<ExecutionEnv>(["local", "cloud", "ssh"]);
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9._@:\-\[\]]+$/;
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_PROMPT_IMAGES = 8;
const MAX_SINGLE_IMAGE_BASE64_LEN = 28_000_000;
const MAX_TOTAL_IMAGE_BASE64_LEN = 28_500_000;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function sanitizePromptImages(
  raw?: PromptImageAttachment[]
): Array<{ type: "image"; data: string; mimeType: string }> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const sanitized: Array<{ type: "image"; data: string; mimeType: string }> = [];
  let totalLen = 0;
  for (const item of raw) {
    if (
      !item ||
      item.type !== "image" ||
      typeof item.data !== "string" ||
      typeof item.mimeType !== "string"
    ) {
      continue;
    }
    const mimeType = item.mimeType.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) continue;
    const data = item.data.trim().replace(/\s+/g, "");
    if (!data || data.length > MAX_SINGLE_IMAGE_BASE64_LEN || !BASE64_BODY_RE.test(data)) {
      continue;
    }
    if (totalLen + data.length > MAX_TOTAL_IMAGE_BASE64_LEN) break;
    totalLen += data.length;
    sanitized.push({ type: "image", data, mimeType });
    if (sanitized.length >= MAX_PROMPT_IMAGES) break;
  }
  return sanitized;
}

export function validateExecutionEnv(raw: unknown): ExecutionEnv {
  if (raw === undefined || raw === null || raw === "") return "local";
  if (typeof raw === "string" && VALID_EXECUTION_ENVS.has(raw as ExecutionEnv)) {
    return raw as ExecutionEnv;
  }
  throw new Error(`Invalid executionEnv: "${String(raw)}" (expected local | cloud | ssh)`);
}

export function validateSshHost(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error("sshHost must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-")) {
    throw new Error(`Unsafe sshHost rejected (must not start with "-"): "${trimmed}"`);
  }
  if (trimmed.length > 255 || !SAFE_SSH_HOST_RE.test(trimmed)) {
    throw new Error(`Invalid sshHost format: "${trimmed}"`);
  }
  return trimmed;
}

function buildConnectorPolicySnapshot(filePath: string): {
  json: string;
  signature: string;
} {
  const policies = readConnectorPolicies(filePath);
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(policies).sort()) {
    sorted[key] = policies[key];
  }
  const json = JSON.stringify(sorted);
  return { json, signature: json };
}

interface ProxyRuntimeConfig {
  mode: "system" | "direct" | "custom";
  proxyUrl: string;
  noProxy: string;
}

function buildProxyRuntimeSnapshot(settings: DesktopSettings): {
  signature: string;
  config: ProxyRuntimeConfig;
} {
  const mode = settings.system?.proxyMode ?? "system";
  if (mode === "custom") {
    const proxyUrl = String(settings.system?.proxyUrl ?? "").trim();
    const rawBypass = String(settings.system?.proxyBypassRules ?? "").trim();
    const noProxy = rawBypass
      .split(/[;\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join(",");
    if (proxyUrl) {
      return {
        signature: JSON.stringify(["custom", proxyUrl, noProxy]),
        config: { mode: "custom", proxyUrl, noProxy }
      };
    }
  }
  if (mode === "direct") {
    return {
      signature: JSON.stringify(["direct"]),
      config: { mode: "direct", proxyUrl: "", noProxy: "" }
    };
  }
  return {
    signature: JSON.stringify(["system"]),
    config: { mode: "system", proxyUrl: "", noProxy: "" }
  };
}

function buildBrowserConfigSnapshot(
  settings: DesktopSettings,
  proxy: ProxyRuntimeConfig
): { signature: string; json: string } {
  const json = JSON.stringify({
    browser: settings.browser,
    proxy
  });
  return { signature: json, json };
}

function appendConfigFileToHash(
  hash: crypto.Hash,
  label: string,
  filePath: string | undefined
): void {
  hash.update(`FILE:${label}\0`);
  if (!filePath || !filePath.trim()) {
    hash.update("UNSET\0");
    return;
  }
  const resolved = path.resolve(filePath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      hash.update(`NOT_FILE:${resolved}\0`);
      return;
    }
    const content = fs.readFileSync(resolved);
    hash.update(`PRESENT:${stat.size}\0`);
    hash.update(content);
    hash.update("\0");
  } catch {
    hash.update(`MISSING:${resolved}\0`);
  }
}

function appendSkillsDirToHash(
  hash: crypto.Hash,
  label: string,
  dirPath: string | undefined
): void {
  hash.update(`SKILLS_DIR:${label}\0`);
  if (!dirPath || !dirPath.trim()) {
    hash.update("UNSET\0");
    return;
  }
  const resolvedRoot = path.resolve(dirPath);
  try {
    const rootStat = fs.statSync(resolvedRoot);
    if (!rootStat.isDirectory()) {
      hash.update(`NOT_DIR:${resolvedRoot}\0`);
      return;
    }
  } catch {
    hash.update(`DIR_MISSING:${resolvedRoot}\0`);
    return;
  }

  const collected: Array<{ relPath: string; kind: string; mtimeMs: number; size: number }> = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      const relPath = path.relative(resolvedRoot, full).replace(/\\/g, "/");
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          collected.push({ relPath, kind: "dir", mtimeMs: st.mtimeMs, size: 0 });
          walk(full, depth + 1);
        } else if (st.isFile()) {
          collected.push({ relPath, kind: "file", mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // 忽略竞态删除或不可读条目
      }
    }
  };
  walk(resolvedRoot, 0);

  if (collected.length === 0) {
    hash.update("DIR_EMPTY\0");
    return;
  }
  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  for (const item of collected) {
    hash.update(`${item.kind}:${item.relPath}:${item.mtimeMs}:${item.size}\0`);
  }
}

/**
 * 计算工作区与全局运行时配置（MCP / Equaxis / Hooks / Skills）的确定性 SHA-256 签名，
 * 供 AgentBridge 在配置变更时感知并触发安全的按需热重启。
 */
export function computeRuntimeConfigSignature(params: {
  cwd: string;
  mcpServersFile?: string;
  hooksGlobalFile?: string;
  userSkillsDir?: string;
}): string {
  const resolvedCwd = params.cwd ? path.resolve(params.cwd) : "";
  const hash = crypto.createHash("sha256");

  appendConfigFileToHash(hash, "global_mcp", params.mcpServersFile);
  appendConfigFileToHash(
    hash,
    "project_mcp_root",
    resolvedCwd ? path.join(resolvedCwd, ".mcp.json") : undefined
  );
  appendConfigFileToHash(
    hash,
    "project_mcp_pi",
    resolvedCwd ? path.join(resolvedCwd, ".pi", "mcp.json") : undefined
  );
  appendConfigFileToHash(
    hash,
    "project_equaxis",
    resolvedCwd ? path.join(resolvedCwd, ".pi", "equaxis.json") : undefined
  );
  appendConfigFileToHash(hash, "global_hooks", params.hooksGlobalFile);
  appendConfigFileToHash(
    hash,
    "project_hooks",
    resolvedCwd ? path.join(resolvedCwd, ".pi", "hooks.json") : undefined
  );
  appendSkillsDirToHash(hash, "user_skills", params.userSkillsDir);
  appendSkillsDirToHash(
    hash,
    "project_skills",
    resolvedCwd ? path.join(resolvedCwd, ".pi", "skills") : undefined
  );

  return hash.digest("hex");
}

interface InMemorySessionRecord {
  id: string;
  path: string;
  cwd: string;
  name: string;
  branch?: string;
  createdAt: string;
  updatedAt: string;
  permissionMode: PermissionMode;
}

function sanitizeBranchSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^\/+|\/+$/g, "");
}

/**
 * 将 Pi SessionManager 的原始会话记录映射为桌面端 ChatMessage[]。
 */
export function mapSessionMessagesToChat(rawMessages: Array<Record<string, any>>): ChatMessage[] {
  const result: ChatMessage[] = [];
  const toolIndexByCallId = new Map<string, ToolExecutionCard>();

  rawMessages.forEach((msg, idx) => {
    const role = String(msg?.role ?? "");
    const timestamp = typeof msg?.timestamp === "number" ? msg.timestamp : Date.now();
    const id = `hist_${idx}_${timestamp}`;

    if (role === "user") {
      result.push({
        id,
        role: "user",
        text: extractTextFromContent(msg.content),
        timestamp
      });
      return;
    }

    if (role === "assistant") {
      const contentArr = Array.isArray(msg.content) ? msg.content : [];
      const text = extractTextFromContent(contentArr);
      const thinking = extractThinkingFromContent(contentArr);
      const tools: ToolExecutionCard[] = [];

      for (const block of contentArr) {
        if (block && typeof block === "object" && block.type === "toolCall") {
          const card: ToolExecutionCard = {
            id: String(block.id ?? `tool_${idx}_${tools.length}`),
            name: String(block.name ?? "tool"),
            argsSummary: summarizeToolArgs(block.arguments),
            status: "done"
          };
          tools.push(card);
          toolIndexByCallId.set(card.id, card);
        }
      }

      const modelLabel =
        msg.provider && msg.model ? `${msg.provider}/${msg.model}` : undefined;

      result.push({
        id,
        role: "assistant",
        text: text || (msg.errorMessage ? `Error: ${msg.errorMessage}` : ""),
        ...(thinking ? { thinking } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        timestamp,
        ...(modelLabel ? { modelLabel } : {})
      });
      return;
    }

    if (role === "toolResult") {
      const callId = String(msg.toolCallId ?? "");
      const card = toolIndexByCallId.get(callId);
      if (card) {
        card.status = msg.isError ? "error" : "done";
        card.output = extractTextFromContent(msg.content);
      }
      return;
    }

    if (role === "bashExecution") {
      result.push({
        id,
        role: "system",
        text: `\`$ ${String(msg.command ?? "")}\`\n${String(msg.output ?? "")}`.trim(),
        timestamp
      });
      return;
    }

    if (role === "compactionSummary") {
      result.push({
        id,
        role: "system",
        text: `[Context Compacted (${Number(msg.tokensBefore ?? 0)} tokens)]\n${String(msg.summary ?? "")}`,
        timestamp
      });
      return;
    }

    if (role === "branchSummary") {
      result.push({
        id,
        role: "system",
        text: `[Branch Summary]\n${String(msg.summary ?? "")}`,
        timestamp
      });
      return;
    }

    if (role === "custom" && msg.display !== false) {
      result.push({
        id,
        role: "system",
        text: extractTextFromContent(msg.content),
        timestamp
      });
    }
  });

  return result;
}

function isSameOrInsidePath(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

function resolveExistingOrNearestReal(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function getPiSessionsRootDir(): string {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  return resolveExistingOrNearestReal(path.join(agentDir, "sessions"));
}

export interface AgentBridgeOptions {
  repoRoot?: string;
  nativeClient: NativeClient;
  services: EquaxisServices;
  connectorPoliciesFile?: string;
  settingsFile?: string;
  mcpServersFile?: string;
  hooksGlobalFile?: string;
  userSkillsDir?: string;
  piAgentHomeDir?: string;
  cliPath?: string;
  defaultBackendKind?: AgentBackendKind | string;
  backendFactory?: AgentBackendFactory;
  backendFactories?: Partial<Record<string, AgentBackendFactory>>;
  resolveBackendKind?: (sessionId: string) => AgentBackendKind | string | undefined;
  managedHubMode?: boolean;
  detachOnDispose?: boolean;
  hubClient?: HubDaemonClient;
  resolveManagedHubOptions?: () => { enabled: boolean; detachOnQuit: boolean };
  eventBufferSize?: number;
}

/**
 * 桌面端 Agent 会话桥接层：基于 `AgentBackend` 统一边界，默认经 `PiRpcAdapter`
 * 对接 `@earendil-works/pi-coding-agent` 与 `scripts/equaxis.mjs --mode rpc`，
 * 同时支持注册并调度 `AcpAdapter`、`HubDaemonBackend` 等后端。
 */
export class AgentBridge {
  private readonly repoRoot: string;
  private readonly nativeClient: NativeClient;
  private readonly services: EquaxisServices;
  private readonly runtimes = new Map<string, ManagedSessionRuntime>();
  private readonly startingRuntimes = new Map<string, Promise<ManagedSessionRuntime>>();
  private readonly stoppingRuntimes = new Map<string, Promise<void>>();
  private readonly inMemorySessions = new Map<string, InMemorySessionRecord>();
  private readonly authorizedSessionPaths = new Set<string>();
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly sessionModels = new Map<string, { provider: string; modelId: string }>();
  private readonly sessionThinkingLevels = new Map<string, string>();
  private readonly sessionExecutionEnvs = new Map<string, ExecutionEnv>();
  private readonly sessionSshHosts = new Map<string, string | undefined>();
  private readonly sessionBackendKinds = new Map<string, string>();
  private readonly connectorPoliciesFile: string;
  private readonly settingsFile: string;
  private readonly mcpServersFile: string;
  private readonly hooksGlobalFile: string;
  private readonly userSkillsDir: string;
  private readonly piAgentHomeDir?: string;
  private readonly cliPathOverride?: string;
  private readonly defaultBackendKind: string;
  private readonly defaultBackendKindExplicit: boolean;
  private readonly backendFactoryOverride?: AgentBackendFactory;
  private readonly backendFactories = new Map<string, AgentBackendFactory>();
  private readonly resolveBackendKindHook?: (
    sessionId: string
  ) => AgentBackendKind | string | undefined;
  private readonly managedHubModeDefault: boolean;
  private readonly detachOnDisposeDefault: boolean;
  private readonly resolveManagedHubOptionsHook?: () => {
    enabled: boolean;
    detachOnQuit: boolean;
  };
  private hubClientInstance?: HubDaemonClient;
  private readonly eventBuffer: EventCursorRingBuffer;
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private piModulePromise: Promise<PiCodingAgentWithSessions> | null = null;

  constructor(options: AgentBridgeOptions) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.nativeClient = options.nativeClient;
    this.services = options.services;
    this.connectorPoliciesFile = options.connectorPoliciesFile ?? defaultConnectorPoliciesPath();
    this.settingsFile = options.settingsFile ?? defaultSettingsPath();
    this.mcpServersFile = options.mcpServersFile ?? defaultMcpServersPath();
    this.hooksGlobalFile =
      options.hooksGlobalFile ??
      (options.settingsFile
        ? path.join(path.dirname(path.resolve(options.settingsFile)), "hooks.json")
        : defaultHooksConfigPath());
    this.userSkillsDir = options.userSkillsDir ?? defaultUserSkillsDir();
    this.piAgentHomeDir = options.piAgentHomeDir;
    this.cliPathOverride = options.cliPath;
    this.defaultBackendKindExplicit = options.defaultBackendKind !== undefined;
    this.defaultBackendKind = options.defaultBackendKind ?? "pi";
    this.backendFactoryOverride = options.backendFactory;
    this.resolveBackendKindHook = options.resolveBackendKind;
    this.managedHubModeDefault = Boolean(options.managedHubMode);
    this.detachOnDisposeDefault = options.detachOnDispose ?? true;
    this.resolveManagedHubOptionsHook = options.resolveManagedHubOptions;
    this.hubClientInstance = options.hubClient;
    this.eventBuffer = new EventCursorRingBuffer(options.eventBufferSize);

    if (options.backendFactories) {
      for (const [kind, factory] of Object.entries(options.backendFactories)) {
        if (factory) {
          this.backendFactories.set(kind, factory);
        }
      }
    }

    this.services.onApprovalResolved(({ id, decision }) => {
      for (const runtime of this.runtimes.values()) {
        runtime.backend.resolveApprovalDialog?.(id, decision);
      }
    });
  }

  private resolveManagedHubConfig(): { enabled: boolean; detachOnQuit: boolean } {
    let dynamic: { enabled: boolean; detachOnQuit: boolean } | undefined;
    if (this.resolveManagedHubOptionsHook) {
      try {
        dynamic = this.resolveManagedHubOptionsHook();
      } catch {
        dynamic = undefined;
      }
    }
    return {
      enabled: dynamic?.enabled ?? this.managedHubModeDefault,
      detachOnQuit: dynamic?.detachOnQuit ?? this.detachOnDisposeDefault
    };
  }

  private getOrCreateHubClient(): HubDaemonClient {
    if (!this.hubClientInstance) {
      this.hubClientInstance = new HubDaemonClient({
        repoRoot: this.repoRoot,
        autoStart: true
      });
    }
    return this.hubClientInstance;
  }

  registerBackendFactory(kind: string, factory: AgentBackendFactory): void {
    this.backendFactories.set(kind, factory);
  }

  setSessionBackendKind(sessionId: string, kind: string): void {
    this.sessionBackendKinds.set(sessionId, kind);
  }

  getSessionBackendKind(sessionId: string): string {
    const explicit = this.sessionBackendKinds.get(sessionId);
    if (explicit) return explicit;
    const hookKind = this.resolveBackendKindHook?.(sessionId);
    if (hookKind) return hookKind;
    if (this.defaultBackendKindExplicit) return this.defaultBackendKind;
    if (this.resolveManagedHubConfig().enabled) return "hub";
    return this.defaultBackendKind;
  }

  private async loadPiModule(): Promise<PiCodingAgentWithSessions> {
    if (!this.piModulePromise) {
      this.piModulePromise = importRepoModule<PiCodingAgentWithSessions>(
        "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
        this.repoRoot
      );
    }
    return this.piModulePromise;
  }

  private async createBackendForSession(
    backendKind: string,
    context: AgentBackendFactoryContext
  ): Promise<AgentBackend> {
    const registered = this.backendFactories.get(backendKind);
    if (registered) {
      return await registered(context);
    }
    if (this.backendFactoryOverride && backendKind === this.defaultBackendKind) {
      return await this.backendFactoryOverride(context);
    }
    if (backendKind === "hub") {
      return new HubDaemonBackend({
        client: this.getOrCreateHubClient()
      });
    }
    if (backendKind === "acp") {
      return new AcpAdapter({
        repoRoot: this.repoRoot,
        cwd: context.cwd,
        command: this.cliPathOverride ? process.execPath : undefined,
        args: this.cliPathOverride ? [this.cliPathOverride, "--acp"] : undefined,
        isSandboxed: () => this.services.isSandboxed()
      });
    }
    return new PiRpcAdapter({
      repoRoot: this.repoRoot,
      cliPath: this.cliPathOverride,
      isSandboxed: () => this.services.isSandboxed(),
      loadPiModule: () => this.loadPiModule()
    });
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getEventsSince(
    sinceCursor: number = 0,
    sessionId?: string,
    limit?: number
  ): EventCursorQueryResult {
    return this.eventBuffer.getSince(sinceCursor, sessionId, limit);
  }

  getLatestEventCursor(): number {
    return this.eventBuffer.getLatestCursor();
  }

  private emit(event: AgentStreamEvent): void {
    this.eventBuffer.push(event);
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅方异常不影响事件广播
      }
    }
  }

  getSessionPermissionMode(sessionId: string): PermissionMode {
    return this.sessionModes.get(sessionId) ?? "default";
  }

  async setPermissionMode(params: {
    sessionId: string;
    cwd: string;
    mode: PermissionMode;
  }) {
    const config = await this.services.loadConfigSafe(params.cwd);
    const result = await validatePermissionModeChange({
      requestedMode: params.mode,
      currentMode: this.getSessionPermissionMode(params.sessionId),
      reliabilityConfig: config?.reliability ?? {},
      sandboxed: this.services.isSandboxed(),
      repoRoot: this.repoRoot
    });

    if (result.ok && result.mode === "bypass") {
      const settings = readDesktopSettings(this.settingsFile);
      if (!settings.code.allowBypassInSandbox) {
        const currentSafe = this.getSessionPermissionMode(params.sessionId);
        return {
          ok: false,
          mode: currentSafe !== "bypass" ? currentSafe : ("default" as PermissionMode),
          reason:
            "Bypass permissions mode is disabled in Code Settings (allowBypassInSandbox = false).",
          policyRuleVersion: result.policyRuleVersion,
          sandboxed: result.sandboxed
        };
      }
    }

    if (result.ok) {
      this.sessionModes.set(params.sessionId, result.mode);
      const mem = this.inMemorySessions.get(params.sessionId);
      if (mem) mem.permissionMode = result.mode;
      const runtime = this.runtimes.get(params.sessionId);
      if (runtime) {
        if (runtime.permissionMode === result.mode && runtime.permissionModeSynced) {
          // 运行时已热同步到目标权限模式，无需重复触发 /mode
        } else if (runtime.backend.setMode) {
          let synced = false;
          try {
            const setModeRes = await runtime.backend.setMode(result.mode);
            if (typeof setModeRes === "boolean") {
              synced = setModeRes;
            } else if (typeof runtime.backend.isPermissionModeSynced === "function") {
              synced = runtime.backend.isPermissionModeSynced();
            } else {
              synced = true;
            }
          } catch {
            synced = false;
          }
          if (synced) {
            runtime.permissionMode = result.mode;
            runtime.permissionModeSynced = true;
          } else {
            runtime.permissionModeSynced = false;
          }
        } else {
          runtime.permissionModeSynced = false;
        }
      }
    }
    return result;
  }

  private async resolveBranchSafe(cwd: string): Promise<string | undefined> {
    try {
      const status = await this.nativeClient.gitStatus({ cwd });
      if (!status.isRepo) return undefined;
      if (status.branch) return status.branch;
    } catch {
      // native 引擎未就绪时回退 git CLI
    }
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd,
        windowsHide: true,
        timeout: 2000
      });
      const branch = stdout.trim();
      return branch && branch !== "HEAD" ? branch : undefined;
    } catch {
      return undefined;
    }
  }

  async sessionsList(params?: {
    cwd?: string;
    includeBranch?: boolean;
    includeHub?: boolean;
  }): Promise<DesktopSessionInfo[]> {
    const { SessionManager } = await this.loadPiModule();
    const targetCwd = params?.cwd ? path.resolve(params.cwd) : undefined;
    const includeBranch = params?.includeBranch !== false;
    const includeHub = params?.includeHub !== false;

    let persisted: PiSessionInfoRaw[] = [];
    try {
      persisted = targetCwd
        ? await SessionManager.list(targetCwd)
        : await SessionManager.listAll();
    } catch {
      persisted = [];
    }

    const hubRunningIds = new Set<string>();
    const hubConfig = this.resolveManagedHubConfig();
    if (includeHub && (hubConfig.enabled || this.hubClientInstance)) {
      try {
        const client = this.getOrCreateHubClient();
        if (this.hubClientInstance || (await client.isRunning())) {
          const hubSessions = await client.listSessions({ cwd: targetCwd });
          for (const hs of hubSessions) {
            if (hs.isRunning) {
              hubRunningIds.add(hs.sessionId);
            }
          }
        }
      } catch {
        // Hub 不可达时忽略，不影响本地会话列表展示
      }
    }

    const byId = new Map<string, DesktopSessionInfo>();

    for (const item of persisted) {
      this.authorizedSessionPaths.add(path.resolve(item.path));
      const runtime = this.runtimes.get(item.id);
      const createdAt =
        item.created instanceof Date ? item.created.toISOString() : String(item.created);
      const updatedAt =
        item.modified instanceof Date ? item.modified.toISOString() : String(item.modified);

      byId.set(item.id, {
        id: item.id,
        path: item.path,
        cwd: item.cwd || targetCwd || process.cwd(),
        name: item.name || item.firstMessage?.slice(0, 48) || `Session ${item.id.slice(0, 8)}`,
        createdAt,
        updatedAt,
        messageCount: item.messageCount ?? 0,
        firstMessage: item.firstMessage ?? "",
        isRunning: Boolean(runtime?.isRunning || hubRunningIds.has(item.id)),
        permissionMode: this.getSessionPermissionMode(item.id)
      });
    }

    for (const mem of this.inMemorySessions.values()) {
      if (targetCwd && path.resolve(mem.cwd) !== targetCwd) continue;
      if (byId.has(mem.id)) {
        const existing = byId.get(mem.id)!;
        if (mem.branch && !existing.branch) existing.branch = mem.branch;
        continue;
      }
      const runtime = this.runtimes.get(mem.id);
      byId.set(mem.id, {
        id: mem.id,
        path: mem.path,
        cwd: mem.cwd,
        name: mem.name,
        branch: mem.branch,
        createdAt: mem.createdAt,
        updatedAt: mem.updatedAt,
        messageCount: 0,
        firstMessage: "",
        isRunning: Boolean(runtime?.isRunning || hubRunningIds.has(mem.id)),
        permissionMode: this.getSessionPermissionMode(mem.id)
      });
    }

    const list = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (!includeBranch) {
      return list;
    }

    const uniqueCwds = [...new Set(list.map((s) => s.cwd).filter(Boolean))];
    const branchCache = new Map<string, string | undefined>();
    await Promise.all(
      uniqueCwds.map(async (dir) => {
        if (!fs.existsSync(dir)) return;
        branchCache.set(dir, await this.resolveBranchSafe(dir));
      })
    );

    for (const session of list) {
      if (!session.branch) {
        session.branch = branchCache.get(session.cwd);
      }
    }

    return list;
  }

  async sessionsRead(params: {
    sessionPath: string;
    permissionMode?: PermissionMode;
  }): Promise<SessionDetailPayload> {
    const { SessionManager } = await this.loadPiModule();
    const resolvedPath = path.resolve(params.sessionPath);

    const inMem = [...this.inMemorySessions.values()].find(
      (s) => path.resolve(s.path) === resolvedPath
    );

    const piSessionsRoot = getPiSessionsRootDir();
    const realTarget = resolveExistingOrNearestReal(resolvedPath);
    const isUnderPiRoot = isSameOrInsidePath(piSessionsRoot, realTarget);
    const isAuthorizedPath =
      Boolean(inMem) || this.authorizedSessionPaths.has(resolvedPath) || isUnderPiRoot;

    if (!isAuthorizedPath || path.extname(resolvedPath).toLowerCase() !== ".jsonl") {
      throw new Error(`Refusing to read session outside authorized Pi storage: ${params.sessionPath}`);
    }

    if (!fs.existsSync(resolvedPath) && inMem) {
      if (params.permissionMode) {
        await this.setPermissionMode({
          sessionId: inMem.id,
          cwd: inMem.cwd,
          mode: params.permissionMode
        });
      }
      const runtime = this.runtimes.get(inMem.id);
      const rememberedModel = this.sessionModels.get(inMem.id);
      return {
        session: {
          id: inMem.id,
          path: inMem.path,
          cwd: inMem.cwd,
          name: inMem.name,
          branch: inMem.branch,
          createdAt: inMem.createdAt,
          updatedAt: inMem.updatedAt,
          messageCount: 0,
          firstMessage: "",
          isRunning: Boolean(runtime?.isRunning),
          permissionMode: this.getSessionPermissionMode(inMem.id)
        },
        messages: [],
        ...(rememberedModel
          ? { model: { provider: rememberedModel.provider, id: rememberedModel.modelId } }
          : {})
      };
    }

    const sm = SessionManager.open(resolvedPath);
    const id = sm.getSessionId();
    const cwd = sm.getCwd();
    const header = sm.getHeader();
    const projection = sm.buildSessionProjection();
    const messages = mapSessionMessagesToChat(projection.messages);
    const firstUser = messages.find((m) => m.role === "user")?.text ?? "";

    if (params.permissionMode) {
      await this.setPermissionMode({
        sessionId: id,
        cwd,
        mode: params.permissionMode
      });
    }

    let updatedAt = header?.timestamp ?? new Date().toISOString();
    try {
      updatedAt = fs.statSync(resolvedPath).mtime.toISOString();
    } catch {
      // keep header timestamp
    }

    const runtime = this.runtimes.get(id);
    const branch = await this.resolveBranchSafe(cwd);
    const rememberedModel = !projection.model ? this.sessionModels.get(id) : undefined;
    const resolvedModel = projection.model
      ? { provider: projection.model.provider, id: projection.model.modelId }
      : rememberedModel
        ? { provider: rememberedModel.provider, id: rememberedModel.modelId }
        : undefined;

    return {
      session: {
        id,
        path: resolvedPath,
        cwd,
        name: sm.getSessionName() || firstUser.slice(0, 48) || `Session ${id.slice(0, 8)}`,
        branch,
        createdAt: header?.timestamp ?? updatedAt,
        updatedAt,
        messageCount: messages.length,
        firstMessage: firstUser,
        isRunning: Boolean(runtime?.isRunning),
        permissionMode: this.getSessionPermissionMode(id)
      },
      messages,
      model: resolvedModel,
      thinkingLevel: projection.thinkingLevel
    };
  }

  async sessionsCreate(params: {
    cwd: string;
    isolatedWorktree?: boolean;
    branchName?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
    backendKind?: AgentBackendKind | string;
  }): Promise<SessionDetailPayload> {
    let targetCwd = path.resolve(params.cwd);
    const requestedMode = params.permissionMode ?? "default";
    const executionEnv = validateExecutionEnv(params.executionEnv);
    const sshHost = validateSshHost(params.sshHost);

    const modeCheck = await validatePermissionModeChange({
      requestedMode,
      currentMode: "default",
      reliabilityConfig: (await this.services.loadConfigSafe(targetCwd))?.reliability ?? {},
      sandboxed: this.services.isSandboxed(),
      repoRoot: this.repoRoot
    });
    if (!modeCheck.ok) {
      throw new Error(modeCheck.reason ?? `Permission mode "${requestedMode}" is not allowed`);
    }

    let branch: string | undefined;
    if (params.isolatedWorktree) {
      const rawBranch =
        params.branchName?.trim() ||
        `equaxis/wt-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
      const safeBranch = sanitizeBranchSegment(rawBranch) || `equaxis/wt-${Date.now()}`;
      const wtResult = await this.nativeClient.gitWorktreeCreate({
        cwd: targetCwd,
        branch: safeBranch,
        includeSync: true
      });
      if (!wtResult.ok) {
        throw new Error(`Failed to create isolated worktree for branch "${safeBranch}"`);
      }
      targetCwd = wtResult.path;
      branch = wtResult.branch;
    } else {
      branch = await this.resolveBranchSafe(targetCwd);
    }

    const { SessionManager } = await this.loadPiModule();
    const sm = SessionManager.create(targetCwd);
    const id = sm.getSessionId();
    const sessionPath =
      sm.getSessionFile() ?? path.join(os.tmpdir(), `equaxis-session-${id}.jsonl`);
    const now = new Date().toISOString();
    const name = branch ? `Session (${branch})` : `Session ${id.slice(0, 8)}`;

    this.sessionModes.set(id, modeCheck.mode);
    this.sessionExecutionEnvs.set(id, executionEnv);
    if (sshHost !== undefined) {
      this.sessionSshHosts.set(id, sshHost);
    }
    if (params.backendKind) {
      this.sessionBackendKinds.set(id, params.backendKind);
    }

    const record: InMemorySessionRecord = {
      id,
      path: sessionPath,
      cwd: targetCwd,
      name,
      branch,
      createdAt: now,
      updatedAt: now,
      permissionMode: modeCheck.mode
    };
    this.authorizedSessionPaths.add(path.resolve(sessionPath));
    this.inMemorySessions.set(id, record);

    const defaultMain = readDefaultMainModel(targetCwd, this.piAgentHomeDir);
    if (defaultMain) {
      this.sessionModels.set(id, {
        provider: defaultMain.provider,
        modelId: defaultMain.id
      });
    }

    return {
      session: {
        ...record,
        messageCount: 0,
        firstMessage: "",
        isRunning: false
      },
      messages: [],
      ...(defaultMain ? { model: { provider: defaultMain.provider, id: defaultMain.id } } : {})
    };
  }

  getPendingApprovals(cwd?: string): ApprovalItem[] {
    const resolvedFilter = cwd ? path.resolve(cwd) : null;
    const seen = new Set<string>();
    const items: ApprovalItem[] = [];
    for (const runtime of this.runtimes.values()) {
      if (resolvedFilter && path.resolve(runtime.cwd) !== resolvedFilter) continue;
      for (const item of runtime.backend.getPendingApprovals?.() ?? []) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }
    return items;
  }

  listSessionApprovalRules(sessionId?: string, cwd?: string): SessionApprovalRuleItem[] {
    const cleanSessionId = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "";
    const resolvedFilter = !cleanSessionId && cwd && cwd.trim() ? path.resolve(cwd) : null;
    const targets = cleanSessionId
      ? [this.runtimes.get(cleanSessionId)].filter((r): r is ManagedSessionRuntime => Boolean(r))
      : [...this.runtimes.values()];
    const rules: SessionApprovalRuleItem[] = [];
    const seen = new Set<string>();
    for (const runtime of targets) {
      if (resolvedFilter && path.resolve(runtime.cwd) !== resolvedFilter) continue;
      for (const rule of runtime.backend.listSessionApprovalRules?.() ?? []) {
        const key = `${runtime.sessionId}:${rule.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rules.push({ ...rule, sessionId: rule.sessionId ?? runtime.sessionId });
      }
    }
    return rules;
  }

  async revokeSessionApprovalRule(params: {
    sessionId?: string;
    cwd?: string;
    id?: string;
    signature?: string;
  }): Promise<{ ok: boolean; removed: number; rules: SessionApprovalRuleItem[] }> {
    const cleanSessionId =
      typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : "";
    const resolvedFilter =
      !cleanSessionId && params.cwd && params.cwd.trim() ? path.resolve(params.cwd) : null;
    const targetKey =
      (typeof params.id === "string" && params.id.trim() ? params.id.trim() : "") ||
      (typeof params.signature === "string" && params.signature.trim() ? params.signature.trim() : "") ||
      undefined;
    const targets = cleanSessionId
      ? [this.runtimes.get(cleanSessionId)].filter((r): r is ManagedSessionRuntime => Boolean(r))
      : [...this.runtimes.values()];

    let removed = 0;
    for (const runtime of targets) {
      if (resolvedFilter && path.resolve(runtime.cwd) !== resolvedFilter) continue;
      if (typeof runtime.backend.revokeSessionApprovalRule === "function") {
        removed += Number(await runtime.backend.revokeSessionApprovalRule(targetKey)) || 0;
      }
    }
    return {
      ok: true,
      removed,
      rules: this.listSessionApprovalRules(cleanSessionId || undefined, params.cwd)
    };
  }

  private async ensureRuntime(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    backendKind: string;
    permissionMode: PermissionMode;
    executionEnv: ExecutionEnv;
    sshHost?: string;
    connectorPolicySignature: string;
    connectorPoliciesJson: string;
    projectEnvSignature: string;
    projectEnv: Record<string, string>;
    proxySignature: string;
    proxyConfig: ProxyRuntimeConfig;
    browserConfigSignature: string;
    browserConfigJson: string;
    runtimeConfigSignature: string;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
  }): Promise<ManagedSessionRuntime> {
    const matchesImmediateConfig = (rt: ManagedSessionRuntime) =>
      rt.backend.isAlive() &&
      rt.backendKind === params.backendKind &&
      rt.executionEnv === params.executionEnv &&
      (rt.sshHost ?? undefined) === (params.sshHost ?? undefined) &&
      rt.connectorPolicySignature === params.connectorPolicySignature &&
      rt.proxySignature === params.proxySignature &&
      rt.browserConfigSignature === params.browserConfigSignature &&
      rt.permissionMode === params.permissionMode &&
      rt.permissionModeSynced;

    const matchesConfig = (rt: ManagedSessionRuntime) =>
      matchesImmediateConfig(rt) &&
      !rt.pendingRestart &&
      rt.projectEnvSignature === params.projectEnvSignature &&
      rt.runtimeConfigSignature === params.runtimeConfigSignature;

    while (this.startingRuntimes.has(params.sessionId)) {
      const inFlight = await this.startingRuntimes.get(params.sessionId)!;
      if (matchesConfig(inFlight)) {
        inFlight.permissionMode = params.permissionMode;
        return inFlight;
      }
      if (matchesImmediateConfig(inFlight) && inFlight.isRunning) {
        if (!inFlight.pendingRestart) {
          inFlight.pendingRestart = true;
          this.emit({
            sessionId: params.sessionId,
            type: "system_notice",
            level: "info",
            message:
              "Configuration changed while turn is running; runtime will restart after the current turn completes."
          });
        }
        return inFlight;
      }
    }

    const existing = this.runtimes.get(params.sessionId);
    if (existing && matchesConfig(existing)) {
      existing.permissionMode = params.permissionMode;
      return existing;
    }
    if (existing && matchesImmediateConfig(existing) && existing.isRunning) {
      if (!existing.pendingRestart) {
        existing.pendingRestart = true;
        this.emit({
          sessionId: params.sessionId,
          type: "system_notice",
          level: "info",
          message:
            "Configuration changed while turn is running; runtime will restart after the current turn completes."
        });
      }
      return existing;
    }

    const startPromise = this.createRuntimeInternal(params);
    this.startingRuntimes.set(params.sessionId, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this.startingRuntimes.get(params.sessionId) === startPromise) {
        this.startingRuntimes.delete(params.sessionId);
      }
    }
  }

  private async stopRuntimeEntry(
    runtime: ManagedSessionRuntime,
    terminateRemote: boolean = true
  ): Promise<void> {
    const wasRunning = runtime.isRunning;
    runtime.unsubscribeEvents();
    runtime.unsubscribeExit();
    runtime.isRunning = false;
    runtime.runStartedAtMs = null;
    try {
      await runtime.backend.stop({ terminateRemote });
    } finally {
      if (wasRunning) {
        this.emit({ sessionId: runtime.sessionId, type: "status", isRunning: false });
      }
    }
  }

  private schedulePendingRestartTeardown(runtime: ManagedSessionRuntime): void {
    if (runtime.inFlightPrompts > 0 || runtime.isRunning) return;
    if (this.runtimes.get(runtime.sessionId) !== runtime) return;
    this.runtimes.delete(runtime.sessionId);
    const prevStop = this.stoppingRuntimes.get(runtime.sessionId);
    const stopPromise = (async () => {
      if (prevStop) {
        await prevStop.catch(() => {});
      }
      await this.stopRuntimeEntry(runtime, true).catch(() => {});
    })();
    this.stoppingRuntimes.set(runtime.sessionId, stopPromise);
    void stopPromise.finally(() => {
      if (this.stoppingRuntimes.get(runtime.sessionId) === stopPromise) {
        this.stoppingRuntimes.delete(runtime.sessionId);
      }
    });
  }

  private async createRuntimeInternal(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    backendKind: string;
    permissionMode: PermissionMode;
    executionEnv: ExecutionEnv;
    sshHost?: string;
    connectorPolicySignature: string;
    connectorPoliciesJson: string;
    projectEnvSignature: string;
    projectEnv: Record<string, string>;
    proxySignature: string;
    proxyConfig: ProxyRuntimeConfig;
    browserConfigSignature: string;
    browserConfigJson: string;
    runtimeConfigSignature: string;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
  }): Promise<ManagedSessionRuntime> {
    const pendingStop = this.stoppingRuntimes.get(params.sessionId);
    if (pendingStop) {
      await pendingStop.catch(() => {});
    }

    const existing = this.runtimes.get(params.sessionId);
    if (existing) {
      this.runtimes.delete(params.sessionId);
      await this.stopRuntimeEntry(existing);
    }

    const resolvedCwd = path.resolve(params.cwd);
    const backend = await this.createBackendForSession(params.backendKind, {
      sessionId: params.sessionId,
      cwd: resolvedCwd,
      repoRoot: this.repoRoot,
      sandboxed: this.services.isSandboxed(),
      permissionMode: params.permissionMode,
      cliPath: this.cliPathOverride
    });

    const backendEnv: Record<string, string | undefined> = {
      ...process.env,
      ...params.projectEnv,
      EQUAXIS_DESKTOP_PERMISSION_MODE: params.permissionMode,
      EQUAXIS_DESKTOP_EXECUTION_ENV: params.executionEnv,
      EQUAXIS_DESKTOP_CONNECTOR_POLICIES: params.connectorPoliciesJson,
      EQUAXIS_DESKTOP_BROWSER_CONFIG: params.browserConfigJson
    };
    if (params.proxyConfig.mode === "custom" && params.proxyConfig.proxyUrl) {
      backendEnv.HTTP_PROXY = params.proxyConfig.proxyUrl;
      backendEnv.HTTPS_PROXY = params.proxyConfig.proxyUrl;
      backendEnv.ALL_PROXY = params.proxyConfig.proxyUrl;
      backendEnv.http_proxy = params.proxyConfig.proxyUrl;
      backendEnv.https_proxy = params.proxyConfig.proxyUrl;
      backendEnv.all_proxy = params.proxyConfig.proxyUrl;
      if (params.proxyConfig.noProxy) {
        backendEnv.NO_PROXY = params.proxyConfig.noProxy;
        backendEnv.no_proxy = params.proxyConfig.noProxy;
      }
    } else if (params.proxyConfig.mode === "direct") {
      // 显式置 undefined 覆盖 process.env 中继承的代理环境变量
      backendEnv.HTTP_PROXY = undefined;
      backendEnv.HTTPS_PROXY = undefined;
      backendEnv.ALL_PROXY = undefined;
      backendEnv.http_proxy = undefined;
      backendEnv.https_proxy = undefined;
      backendEnv.all_proxy = undefined;
      backendEnv.NO_PROXY = undefined;
      backendEnv.no_proxy = undefined;
    }
    if (params.executionEnv === "ssh" && params.sshHost) {
      backendEnv.EQUAXIS_DESKTOP_SSH_HOST = params.sshHost;
    } else if (process.env.EQUAXIS_DESKTOP_SSH_HOST !== undefined) {
      backendEnv.EQUAXIS_DESKTOP_SSH_HOST = "";
    }

    const targetModel = params.model ?? this.sessionModels.get(params.sessionId);
    const targetThinking = params.thinkingLevel ?? this.sessionThinkingLevels.get(params.sessionId);

    const nowIsoStr = new Date().toISOString();
    const nowMs = Date.now();
    const runtime: ManagedSessionRuntime = {
      sessionId: params.sessionId,
      cwd: resolvedCwd,
      sessionFile: params.sessionFile,
      backendKind: params.backendKind,
      backend,
      unsubscribeEvents: () => {},
      unsubscribeExit: () => {},
      isRunning: false,
      startedAt: nowIsoStr,
      startedAtMs: nowMs,
      runStartedAtMs: null,
      lastRunElapsedMs: 0,
      permissionMode: params.permissionMode,
      permissionModeSynced: true,
      executionEnv: params.executionEnv,
      sshHost: params.executionEnv === "ssh" ? params.sshHost : undefined,
      connectorPolicySignature: params.connectorPolicySignature,
      projectEnvSignature: params.projectEnvSignature,
      proxySignature: params.proxySignature,
      browserConfigSignature: params.browserConfigSignature,
      runtimeConfigSignature: params.runtimeConfigSignature,
      pendingRestart: false,
      inFlightPrompts: 0,
      currentModelLabel:
        targetModel?.provider && targetModel?.modelId
          ? `${targetModel.provider}/${targetModel.modelId}`
          : undefined,
      thinkingLevel: targetThinking
    };

    runtime.unsubscribeEvents = backend.onEvent((ev) => {
      if (ev.type === "status") {
        const nextRunning = Boolean(ev.isRunning);
        if (nextRunning && !runtime.isRunning) {
          runtime.runStartedAtMs = Date.now();
        } else if (!nextRunning && runtime.isRunning) {
          if (runtime.runStartedAtMs) {
            runtime.lastRunElapsedMs = Math.max(0, Date.now() - runtime.runStartedAtMs);
          }
          runtime.runStartedAtMs = null;
        }
        runtime.isRunning = nextRunning;
        if (!ev.isRunning && !runtime.sessionFile && backend.isAlive()) {
          void backend
            .getState()
            .then((st) => {
              if (this.runtimes.get(params.sessionId) !== runtime) return;
              if (st?.sessionFile) {
                runtime.sessionFile = st.sessionFile;
                this.authorizedSessionPaths.add(path.resolve(st.sessionFile));
                const mem = this.inMemorySessions.get(params.sessionId);
                if (mem) {
                  mem.path = st.sessionFile;
                  mem.updatedAt = new Date().toISOString();
                }
              }
            })
            .catch(() => {
              // ignore
            });
        }
      } else if (ev.type === "message_start" && ev.modelLabel) {
        runtime.currentModelLabel = ev.modelLabel;
      }
      this.emit(ev);
      if (ev.type === "status" && !ev.isRunning && runtime.pendingRestart) {
        this.schedulePendingRestartTeardown(runtime);
      }
    });

    runtime.unsubscribeExit =
      backend.onExit?.(() => {
        if (this.runtimes.get(params.sessionId) !== runtime) return;
        runtime.unsubscribeEvents();
        runtime.unsubscribeExit();
        this.runtimes.delete(params.sessionId);
        if (runtime.isRunning) {
          runtime.isRunning = false;
          this.emit({ sessionId: params.sessionId, type: "status", isRunning: false });
        }
      }) ?? (() => {});

    try {
      await backend.start({
        sessionId: params.sessionId,
        cwd: resolvedCwd,
        sessionFile: params.sessionFile,
        permissionMode: params.permissionMode,
        model: targetModel,
        thinkingLevel: targetThinking,
        executionEnv: params.executionEnv,
        sshHost: params.executionEnv === "ssh" ? params.sshHost : undefined,
        env: backendEnv
      });
    } catch (err) {
      runtime.unsubscribeEvents();
      runtime.unsubscribeExit();
      throw err;
    }

    this.runtimes.set(params.sessionId, runtime);
    return runtime;
  }

  private async buildCodeReviewPrompt(cwd: string, extraInstructions: string): Promise<string> {
    let diffSummary = "";
    try {
      const diff = await this.nativeClient.gitDiff({ cwd });
      const lines: string[] = [];
      for (const file of diff.files.slice(0, 20)) {
        lines.push(`File: ${file.path} (${file.status}, +${file.added} -${file.removed})`);
        for (const hunk of file.hunks.slice(0, 8)) {
          lines.push(hunk.header);
          for (const line of hunk.lines.slice(0, 60)) {
            const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
            lines.push(`${prefix}${line.content}`);
          }
        }
      }
      diffSummary = lines.join("\n").slice(0, 18000);
    } catch {
      try {
        const { stdout } = await execFileAsync("git", ["diff", "--stat"], {
          cwd,
          windowsHide: true,
          timeout: 3000
        });
        diffSummary = stdout.trim().slice(0, 12000);
      } catch {
        diffSummary = "";
      }
    }

    return [
      "Perform a focused senior-engineer code review of the current workspace changes.",
      "Check correctness, edge cases, security boundaries, resource lifecycle, and missing tests.",
      "Cite exact file paths and line numbers for every finding, ranked by severity (P0/P1/P2).",
      extraInstructions ? `Additional user focus:\n${extraInstructions}` : "",
      diffSummary
        ? `Current diff context:\n\`\`\`diff\n${diffSummary}\n\`\`\``
        : "Inspect `git status` and `git diff` in the workspace first."
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private buildRuntimeSnapshotForCwd(cwd: string) {
    const policySnapshot = buildConnectorPolicySnapshot(this.connectorPoliciesFile);
    const projectOverrides = readProjectRuntimeOverrides(cwd);
    const desktopSettings = readDesktopSettings(this.settingsFile);
    const proxySnapshot = buildProxyRuntimeSnapshot(desktopSettings);
    const browserSnapshot = buildBrowserConfigSnapshot(desktopSettings, proxySnapshot.config);
    const runtimeConfigSignature = computeRuntimeConfigSignature({
      cwd,
      mcpServersFile: this.mcpServersFile,
      hooksGlobalFile: this.hooksGlobalFile,
      userSkillsDir: this.userSkillsDir
    });
    return {
      policySnapshot,
      projectOverrides,
      desktopSettings,
      proxySnapshot,
      browserSnapshot,
      runtimeConfigSignature
    };
  }

  async agentSend(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: PermissionMode;
    reviewComments?: InlineReviewComment[];
    images?: PromptImageAttachment[];
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
    backendKind?: AgentBackendKind | string;
  }): Promise<{ accepted: boolean; disposition?: string }> {
    const executionEnv =
      params.executionEnv !== undefined
        ? validateExecutionEnv(params.executionEnv)
        : (this.sessionExecutionEnvs.get(params.sessionId) ?? "local");
    const sshHost =
      params.sshHost !== undefined
        ? validateSshHost(params.sshHost)
        : this.sessionSshHosts.get(params.sessionId);

    const modeCheck = await this.setPermissionMode({
      sessionId: params.sessionId,
      cwd: params.cwd,
      mode: params.permissionMode
    });
    if (!modeCheck.ok) {
      throw new Error(modeCheck.reason ?? `Permission mode "${params.permissionMode}" is denied`);
    }

    if (params.backendKind) {
      this.sessionBackendKinds.set(params.sessionId, params.backendKind);
    }
    const backendKind = params.backendKind ?? this.getSessionBackendKind(params.sessionId);

    this.sessionExecutionEnvs.set(params.sessionId, executionEnv);
    if (sshHost !== undefined || params.sshHost !== undefined) {
      this.sessionSshHosts.set(params.sessionId, sshHost);
    }

    const prevSessionModel = this.sessionModels.get(params.sessionId);
    const prevSessionThinking = this.sessionThinkingLevels.get(params.sessionId);
    if (params.model?.provider && params.model?.modelId) {
      this.sessionModels.set(params.sessionId, params.model);
    }
    if (params.thinkingLevel) {
      this.sessionThinkingLevels.set(params.sessionId, params.thinkingLevel);
    }

    const {
      policySnapshot,
      projectOverrides,
      desktopSettings,
      proxySnapshot,
      browserSnapshot,
      runtimeConfigSignature
    } = this.buildRuntimeSnapshotForCwd(params.cwd);
    const effectiveSshHost = executionEnv === "ssh" ? sshHost : undefined;
    const prevRuntime = this.runtimes.get(params.sessionId) ?? null;
    const runtime = await this.ensureRuntime({
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: params.sessionFile,
      backendKind,
      permissionMode: modeCheck.mode,
      executionEnv,
      sshHost: effectiveSshHost,
      connectorPolicySignature: policySnapshot.signature,
      connectorPoliciesJson: policySnapshot.json,
      projectEnvSignature: projectOverrides.envSignature,
      projectEnv: projectOverrides.env,
      proxySignature: proxySnapshot.signature,
      proxyConfig: proxySnapshot.config,
      browserConfigSignature: browserSnapshot.signature,
      browserConfigJson: browserSnapshot.json,
      runtimeConfigSignature,
      model: params.model,
      thinkingLevel: params.thinkingLevel
    });
    const reusedRuntime = prevRuntime !== null && runtime === prevRuntime;

    if (reusedRuntime && params.model?.provider && params.model?.modelId && runtime.backend.setModel) {
      const targetLabel = `${params.model.provider}/${params.model.modelId}`;
      if (runtime.currentModelLabel !== targetLabel) {
        try {
          await runtime.backend.setModel(params.model.provider, params.model.modelId);
          runtime.currentModelLabel = targetLabel;
        } catch (err) {
          if (prevSessionModel) {
            this.sessionModels.set(params.sessionId, prevSessionModel);
          } else {
            this.sessionModels.delete(params.sessionId);
          }
          const reason = err instanceof Error ? err.message : String(err);
          const retained = runtime.currentModelLabel ?? "current model";
          this.emit({
            sessionId: params.sessionId,
            type: "system_notice",
            level: "warn",
            message: `Failed to switch model to "${targetLabel}" (${reason}); keeping ${retained}.`
          });
        }
      }
    }
    if (
      reusedRuntime &&
      params.thinkingLevel &&
      runtime.thinkingLevel !== params.thinkingLevel &&
      runtime.backend.setThinkingLevel
    ) {
      try {
        await runtime.backend.setThinkingLevel(params.thinkingLevel);
        runtime.thinkingLevel = params.thinkingLevel;
      } catch (err) {
        if (prevSessionThinking !== undefined) {
          this.sessionThinkingLevels.set(params.sessionId, prevSessionThinking);
        } else {
          this.sessionThinkingLevels.delete(params.sessionId);
        }
        const reason = err instanceof Error ? err.message : String(err);
        const retained = runtime.thinkingLevel ?? "current thinking level";
        this.emit({
          sessionId: params.sessionId,
          type: "system_notice",
          level: "warn",
          message: `Failed to set thinking level to "${params.thinkingLevel}" (${reason}); keeping ${retained}.`
        });
      }
    }

    const trimmed = params.message.trim();
    let outgoing = params.message;
    if (trimmed === "/code-review" || trimmed.startsWith("/code-review ")) {
      const rest = trimmed.slice("/code-review".length).trim();
      outgoing = await this.buildCodeReviewPrompt(params.cwd, rest);
    }

    const reviewBlock = formatInlineReviewCommentsForPrompt(params.reviewComments);
    if (reviewBlock) {
      outgoing = `${outgoing}\n\n${reviewBlock}`;
    }

    const prefParts: string[] = [];
    if (desktopSettings.profile.globalInstructions.trim()) {
      prefParts.push(`User instructions:\n${desktopSettings.profile.globalInstructions.trim()}`);
    }
    if (desktopSettings.cowork.globalInstructions.trim()) {
      prefParts.push(`Cowork instructions:\n${desktopSettings.cowork.globalInstructions.trim()}`);
    }
    if (projectOverrides.instructions) {
      prefParts.push(`Project instructions:\n${projectOverrides.instructions}`);
    }
    if (desktopSettings.code.outputStyle !== "default") {
      const styleGuide: Record<string, string> = {
        concise: "Keep responses terse, direct, and minimal.",
        detailed: "Provide thorough explanations, edge cases, and structured rationale.",
        technical: "Use precise engineering terminology, symbols, and verification commands."
      };
      prefParts.push(
        `Preferred output style (${desktopSettings.code.outputStyle}): ${styleGuide[desktopSettings.code.outputStyle] ?? ""}`
      );
    }
    if (!desktopSettings.code.summaryAndNextSteps) {
      prefParts.push("Do not append a trailing summary or suggested next steps section.");
    }
    if (prefParts.length > 0) {
      outgoing = `<equaxis_user_preferences>\n${prefParts.join("\n\n")}\n</equaxis_user_preferences>\n\n${outgoing}`;
    }

    if (modeCheck.mode === "plan") {
      outgoing = `${buildPlanModeSystemConstraint()}\n\nUser request:\n${outgoing}`;
    }

    const streamingBehavior = runtime.isRunning ? "steer" : undefined;
    const rpcImages = sanitizePromptImages(params.images);
    runtime.inFlightPrompts += 1;
    try {
      const result = await runtime.backend.prompt({
        message: outgoing,
        images: rpcImages.length > 0 ? rpcImages : undefined,
        streamingBehavior
      });
      return {
        accepted: true,
        disposition: result.disposition ?? "started"
      };
    } finally {
      runtime.inFlightPrompts = Math.max(0, runtime.inFlightPrompts - 1);
      if (runtime.pendingRestart && !runtime.isRunning && runtime.inFlightPrompts === 0) {
        this.schedulePendingRestartTeardown(runtime);
      }
    }
  }

  /**
   * 重新挂载/接管一个已在 Hub Daemon 运行的托管会话并开始从单调游标续订事件流。
   */
  async reattachManagedSession(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<void> {
    const executionEnv =
      params.executionEnv !== undefined
        ? validateExecutionEnv(params.executionEnv)
        : (this.sessionExecutionEnvs.get(params.sessionId) ?? "local");
    const sshHost =
      params.sshHost !== undefined
        ? validateSshHost(params.sshHost)
        : this.sessionSshHosts.get(params.sessionId);
    const permissionMode =
      params.permissionMode ?? this.getSessionPermissionMode(params.sessionId);

    const {
      policySnapshot,
      projectOverrides,
      proxySnapshot,
      browserSnapshot,
      runtimeConfigSignature
    } = this.buildRuntimeSnapshotForCwd(params.cwd);

    await this.ensureRuntime({
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: params.sessionFile,
      backendKind: "hub",
      permissionMode,
      executionEnv,
      sshHost: executionEnv === "ssh" ? sshHost : undefined,
      connectorPolicySignature: policySnapshot.signature,
      connectorPoliciesJson: policySnapshot.json,
      projectEnvSignature: projectOverrides.envSignature,
      projectEnv: projectOverrides.env,
      proxySignature: proxySnapshot.signature,
      proxyConfig: proxySnapshot.config,
      browserConfigSignature: browserSnapshot.signature,
      browserConfigJson: browserSnapshot.json,
      runtimeConfigSignature
    });
  }

  async agentAbort(params: { sessionId: string }): Promise<void> {
    const runtime = this.runtimes.get(params.sessionId);
    if (runtime) {
      await runtime.backend.abort();
      return;
    }
    if (this.resolveManagedHubConfig().enabled || this.hubClientInstance) {
      try {
        const client = this.getOrCreateHubClient();
        if (this.hubClientInstance || (await client.isRunning())) {
          await client.abortSession(params.sessionId);
        }
      } catch {
        // 远端会话不存在或未运行时静默忽略
      }
    }
  }

  async agentCompact(params: { sessionId: string; customInstructions?: string }): Promise<void> {
    const runtime = this.runtimes.get(params.sessionId);
    if (!runtime) {
      throw new Error("Session has no active agent process to compact");
    }
    if (!runtime.backend.compact) {
      throw new Error(`Agent backend "${runtime.backendKind}" does not support compaction`);
    }
    await runtime.backend.compact(params.customInstructions);
  }

  async agentSetModel(params: {
    sessionId: string;
    provider: string;
    modelId: string;
  }): Promise<void> {
    const prevModel = this.sessionModels.get(params.sessionId);
    const runtime = this.runtimes.get(params.sessionId);
    if (runtime?.backend.setModel) {
      try {
        await runtime.backend.setModel(params.provider, params.modelId);
        runtime.currentModelLabel = `${params.provider}/${params.modelId}`;
      } catch (err) {
        if (prevModel) {
          this.sessionModels.set(params.sessionId, prevModel);
        } else {
          this.sessionModels.delete(params.sessionId);
        }
        throw err;
      }
    }
    this.sessionModels.set(params.sessionId, {
      provider: params.provider,
      modelId: params.modelId
    });
  }

  async agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void> {
    const prevLevel = this.sessionThinkingLevels.get(params.sessionId);
    const runtime = this.runtimes.get(params.sessionId);
    if (runtime?.backend.setThinkingLevel) {
      try {
        await runtime.backend.setThinkingLevel(params.level);
        runtime.thinkingLevel = params.level;
      } catch (err) {
        if (prevLevel !== undefined) {
          this.sessionThinkingLevels.set(params.sessionId, prevLevel);
        } else {
          this.sessionThinkingLevels.delete(params.sessionId);
        }
        throw err;
      }
    }
    this.sessionThinkingLevels.set(params.sessionId, params.level);
  }

  async modelsList(opts?: { cwd?: string }): Promise<ModelDescriptor[]> {
    const merged = new Map<string, ModelDescriptor>();
    const homeDir = this.piAgentHomeDir ?? os.homedir();
    const addModel = (m: ModelDescriptor) => {
      const key = `${m.provider}::${m.id}`;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, m);
        return;
      }
      merged.set(key, {
        ...prev,
        ...m,
        name: m.name || prev.name,
        contextWindow: m.contextWindow ?? prev.contextWindow,
        reasoning: m.reasoning ?? prev.reasoning
      });
    };

    // 优先询问运行中的活跃后端，若无活跃进程则回落根仓模型目录
    let loadedFromRuntime = false;
    for (const runtime of this.runtimes.values()) {
      if (!runtime.backend.getAvailableModels) continue;
      try {
        const models = await runtime.backend.getAvailableModels();
        if (Array.isArray(models) && models.length > 0) {
          for (const m of models) {
            addModel(m);
          }
          loadedFromRuntime = true;
          break;
        }
      } catch {
        // try next or fallback to local catalog
      }
    }

    if (!loadedFromRuntime) {
      try {
        const modelSlots = await importRepoModule<{
          loadModelCatalog: (
            homeDir?: string
          ) => Map<string, Map<string, { name?: string | null }>>;
        }>("src/model-slots.mjs", this.repoRoot);
        const catalog = modelSlots.loadModelCatalog(homeDir);
        for (const [provider, models] of catalog.entries()) {
          for (const [id, info] of models.entries()) {
            addModel({
              provider,
              id,
              name: info?.name || id
            });
          }
        }
      } catch {
        // ignore catalog read errors
      }
    }

    // 始终叠加用户最新在 ~/.pi/agent/models.json 新增/修改的自定义模型（无需重启运行中 Agent）
    const userModels = readUserDefinedModels(homeDir);
    const userDefinedKeys = new Set<string>();
    for (const userModel of userModels) {
      userDefinedKeys.add(`${userModel.provider}::${userModel.id}`);
      addModel(userModel);
    }

    // 读取已完成配置的服务商与工作区默认主模型，确保默认模型与自定义模型永不被尾部截断丢弃
    const configuredProviders = readConfiguredProviderIds(homeDir);
    const defaultMain = readDefaultMainModel(opts?.cwd, homeDir);
    if (defaultMain) {
      const defaultKey = `${defaultMain.provider}::${defaultMain.id}`;
      if (!merged.has(defaultKey)) {
        addModel({
          provider: defaultMain.provider,
          id: defaultMain.id,
          name: defaultMain.id
        });
      }
    }

    const defaultModels: ModelDescriptor[] = [];
    const configuredCustomModels: ModelDescriptor[] = [];
    const configuredBuiltinModels: ModelDescriptor[] = [];
    const unconfiguredModels: ModelDescriptor[] = [];

    for (const item of merged.values()) {
      if (defaultMain && item.provider === defaultMain.provider && item.id === defaultMain.id) {
        defaultModels.push(item);
        continue;
      }
      const key = `${item.provider}::${item.id}`;
      if (userDefinedKeys.has(key)) {
        configuredCustomModels.push(item);
      } else if (configuredProviders.has(item.provider)) {
        configuredBuiltinModels.push(item);
      } else {
        unconfiguredModels.push(item);
      }
    }

    return [
      ...defaultModels,
      ...configuredCustomModels,
      ...configuredBuiltinModels,
      ...unconfiguredModels.slice(0, 260)
    ];
  }

  async commandsList(params: { cwd: string }): Promise<SlashCommandItem[]> {
    const byName = new Map<string, SlashCommandItem>();

    // 内置桌面快捷斜杠命令
    byName.set("code-review", {
      name: "code-review",
      description: "Review workspace git diff with Equaxis senior review checklist",
      source: "builtin"
    });
    byName.set("compact", {
      name: "compact",
      description: "Compact conversation context to free token budget",
      source: "builtin"
    });

    // 若该 cwd 有活跃后端会话，优先收集真实扩展/模板/技能命令
    const resolvedCwd = path.resolve(params.cwd);
    for (const runtime of this.runtimes.values()) {
      if (path.resolve(runtime.cwd) !== resolvedCwd || !runtime.backend.getCommands) continue;
      try {
        const cmds = await runtime.backend.getCommands();
        for (const cmd of cmds) {
          byName.set(cmd.name, cmd);
        }
      } catch {
        // ignore and supplement from contracts
      }
    }

    // 通过 src/runtime-profiles.mjs 与 contracts.json 计算当前工作区实际激活的扩展命令
    try {
      const [config, profilesMod] = await Promise.all([
        this.services.loadConfigSafe(resolvedCwd),
        importRepoModule<{
          profileExtensionSelection: (
            profile: string,
            selection?: { enabled?: string[]; disabled?: string[] }
          ) => { enabled: string[] } | null;
        }>("src/runtime-profiles.mjs", this.repoRoot).catch(() => null)
      ]);
      const profile = String(config?.runtime?.profile ?? "standard");
      const selection = profilesMod
        ? profilesMod.profileExtensionSelection(profile, config?.extensions)
        : { enabled: [] };

      const manifestRel = String(config?.extensions?.manifest ?? ".pi/extensions/contracts.json");
      const manifestPath = path.resolve(this.repoRoot, manifestRel);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        extensions?: Array<{ id?: string; failureMode?: string; provides?: string[] }>;
      };

      const disabled = new Set<string>(
        Array.isArray(config?.extensions?.disabled) ? config.extensions.disabled : []
      );
      const enabledSet = selection ? new Set<string>(selection.enabled) : null;

      for (const ext of manifest.extensions ?? []) {
        if (!ext.id || disabled.has(ext.id)) continue;
        if (selection === null) {
          if (ext.failureMode !== "fatal") continue;
        } else if (profile !== "full" && enabledSet && enabledSet.size > 0) {
          if (!enabledSet.has(ext.id) && ext.failureMode !== "fatal") continue;
        }

        for (const cap of ext.provides ?? []) {
          if (!cap.startsWith("command:")) continue;
          const cmdName = cap.slice("command:".length);
          if (!byName.has(cmdName)) {
            byName.set(cmdName, {
              name: cmdName,
              description: `Equaxis ${ext.id} command`,
              source: "extension"
            });
          }
        }
      }
    } catch {
      // ignore missing manifest
    }

    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * 仅停止指定会话的运行中子进程（迁移前释放文件占用，保留内存索引）。
   */
  async stopSessionRuntime(sessionId: string): Promise<void> {
    const starting = this.startingRuntimes.get(sessionId);
    if (starting) {
      this.startingRuntimes.delete(sessionId);
      try {
        const rt = await starting;
        await this.stopRuntimeEntry(rt);
      } catch {
        // ignore startup failure during cleanup
      }
    }

    const runtime = this.runtimes.get(sessionId);
    if (runtime) {
      this.runtimes.delete(sessionId);
      await this.stopRuntimeEntry(runtime, true);
      return;
    }

    const pendingStop = this.stoppingRuntimes.get(sessionId);
    if (pendingStop) {
      await pendingStop.catch(() => {});
      return;
    }

    if (this.resolveManagedHubConfig().enabled || this.hubClientInstance) {
      try {
        const client = this.getOrCreateHubClient();
        if (this.hubClientInstance || (await client.isRunning())) {
          await client.stopSession(sessionId);
        }
      } catch {
        // 远端会话未在 Hub 运行时静默忽略
      }
    }
  }

  /**
   * 停止并清理指定会话关联的运行中进程及内存缓存（永久删除前调用）。
   */
  async stopAndForgetSession(sessionId: string): Promise<void> {
    await this.stopSessionRuntime(sessionId);

    const inMem = this.inMemorySessions.get(sessionId);
    if (inMem) {
      this.authorizedSessionPaths.delete(path.resolve(inMem.path));
      this.inMemorySessions.delete(sessionId);
    }

    this.sessionModes.delete(sessionId);
    this.sessionModels.delete(sessionId);
    this.sessionThinkingLevels.delete(sessionId);
    this.sessionExecutionEnvs.delete(sessionId);
    this.sessionSshHosts.delete(sessionId);
    this.sessionBackendKinds.delete(sessionId);
  }

  /**
   * 同步更新已迁移会话在桥接层中的授权路径与内存 cwd 索引。
   */
  updateSessionPathAndCwd(
    sessionId: string,
    oldPath: string,
    newPath: string,
    newCwd: string
  ): void {
    if (oldPath) {
      this.authorizedSessionPaths.delete(path.resolve(oldPath));
    }
    this.authorizedSessionPaths.add(path.resolve(newPath));
    const inMem = this.inMemorySessions.get(sessionId);
    if (inMem) {
      inMem.path = path.resolve(newPath);
      inMem.cwd = path.resolve(newCwd);
      inMem.updatedAt = new Date().toISOString();
    }
  }

  /**
   * 汇总当前后台运行中或由 Hub Daemon 托管的会话快照与待审批列表。
   */
  async getBackgroundTasksSnapshot(): Promise<BackgroundTasksSnapshot> {
    const hubConfig = this.resolveManagedHubConfig();
    let hubSessions: HubSessionSummary[] = [];
    if (hubConfig.enabled || this.hubClientInstance) {
      try {
        const client = this.getOrCreateHubClient();
        if (this.hubClientInstance || (await client.isRunning())) {
          hubSessions = await client.listSessions();
        }
      } catch {
        hubSessions = [];
      }
    }

    const bySession = new Map<string, BackgroundTaskSessionSummary>();

    for (const hs of hubSessions) {
      const pendingApprovals: BackgroundApprovalItem[] = (hs.pendingApprovals ?? []).map((item) => ({
        id: String(item.id || item.approvalId || ""),
        toolName: String(item.toolName ?? "tool"),
        summary: String(item.summary ?? ""),
        risk: String(item.risk ?? "high"),
        createdAt: String(item.createdAt ?? new Date().toISOString()),
        status: String(item.status ?? "pending"),
        sessionId: hs.sessionId,
        cwd: hs.cwd
      }));
      bySession.set(hs.sessionId, {
        sessionId: hs.sessionId,
        cwd: hs.cwd,
        status: hs.status,
        isRunning: Boolean(hs.isRunning),
        startedAt: hs.startedAt,
        elapsedMs: Math.max(0, Number(hs.elapsedMs ?? 0)),
        lastCursor: Number(hs.lastCursor ?? 0),
        managedByHub: true,
        detached: Boolean(hs.detached),
        pendingApprovals,
        pendingApprovalCount: pendingApprovals.length
      });
    }

    for (const runtime of this.runtimes.values()) {
      const localApprovals: BackgroundApprovalItem[] = (
        runtime.backend.getPendingApprovals?.() ?? []
      ).map((item) => ({
        ...item,
        sessionId: runtime.sessionId,
        cwd: runtime.cwd
      }));

      const existing = bySession.get(runtime.sessionId);
      if (existing) {
        const seenIds = new Set(existing.pendingApprovals.map((a) => a.id));
        for (const item of localApprovals) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            existing.pendingApprovals.push(item);
          }
        }
        existing.pendingApprovalCount = existing.pendingApprovals.length;
        const localCursor = runtime.backend.getLastCursor?.() ?? 0;
        if (localCursor > existing.lastCursor) {
          existing.lastCursor = localCursor;
        }
        continue;
      }

      const elapsedMs = runtime.isRunning
        ? Math.max(0, Date.now() - (runtime.runStartedAtMs ?? runtime.startedAtMs))
        : runtime.lastRunElapsedMs > 0
          ? runtime.lastRunElapsedMs
          : Math.max(0, Date.now() - runtime.startedAtMs);
      const managedByHub = runtime.backendKind === "hub";
      const status =
        localApprovals.length > 0
          ? "waiting_approval"
          : runtime.isRunning
            ? "running"
            : "idle";

      bySession.set(runtime.sessionId, {
        sessionId: runtime.sessionId,
        cwd: runtime.cwd,
        status,
        isRunning: runtime.isRunning,
        startedAt: runtime.startedAt,
        elapsedMs,
        lastCursor: runtime.backend.getLastCursor?.() ?? 0,
        managedByHub,
        detached: false,
        pendingApprovals: localApprovals,
        pendingApprovalCount: localApprovals.length
      });
    }

    const sessions = [...bySession.values()];
    const pendingApprovals: BackgroundApprovalItem[] = [];
    const seenApprovalKeys = new Set<string>();
    for (const sess of sessions) {
      for (const item of sess.pendingApprovals) {
        const key = `${item.sessionId}::${item.id}`;
        if (seenApprovalKeys.has(key)) continue;
        seenApprovalKeys.add(key);
        pendingApprovals.push(item);
      }
    }

    return {
      managedByHub: hubConfig.enabled || sessions.some((s) => s.managedByHub),
      sessions,
      pendingApprovals,
      pendingApprovalCount: pendingApprovals.length,
      totalRunning: sessions.filter((s) => s.isRunning).length,
      totalPendingApprovals: pendingApprovals.length,
      latestCursor: this.eventBuffer.getLatestCursor(),
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * 跨本地活跃后端与 Hub 托管会话解决指定后台待审批请求。
   */
  async resolveBackgroundApproval(
    approvalId: string,
    decision: "approve" | "deny",
    sessionId?: string
  ): Promise<{
    ok: boolean;
    approvalId: string;
    decision: "approve" | "deny";
    sessionId?: string;
  }> {
    const cleanId = String(approvalId ?? "").trim();
    if (!cleanId) {
      return { ok: false, approvalId: cleanId, decision };
    }

    const targetRuntimes = sessionId
      ? [this.runtimes.get(sessionId)].filter((r): r is ManagedSessionRuntime => Boolean(r))
      : [...this.runtimes.values()];

    for (const runtime of targetRuntimes) {
      const backend = runtime.backend as AgentBackend & {
        resolveApprovalRemote?: (id: string, d: "approve" | "deny") => Promise<boolean>;
      };
      if (typeof backend.resolveApprovalRemote === "function") {
        const ok = await backend.resolveApprovalRemote(cleanId, decision).catch(() => false);
        if (ok) {
          return { ok: true, approvalId: cleanId, decision, sessionId: runtime.sessionId };
        }
      } else if (runtime.backend.resolveApprovalDialog?.(cleanId, decision)) {
        return { ok: true, approvalId: cleanId, decision, sessionId: runtime.sessionId };
      }
    }

    const hubConfig = this.resolveManagedHubConfig();
    if (hubConfig.enabled || this.hubClientInstance) {
      try {
        const client = this.getOrCreateHubClient();
        if (this.hubClientInstance || (await client.isRunning())) {
          const res = await client.resolveApproval({
            approvalId: cleanId,
            decision,
            ...(sessionId ? { sessionId } : {})
          });
          return {
            ok: Boolean(res.ok),
            approvalId: cleanId,
            decision,
            sessionId: res.sessionId ?? sessionId
          };
        }
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          throw err;
        }
      }
    }

    return { ok: false, approvalId: cleanId, decision, ...(sessionId ? { sessionId } : {}) };
  }

  async dispose(options?: { detachOnly?: boolean }): Promise<void> {
    const hubConfig = this.resolveManagedHubConfig();
    const shouldDetachOnly = hubConfig.enabled && (options?.detachOnly ?? hubConfig.detachOnQuit);

    const startingEntries = [...this.startingRuntimes.values()];
    this.startingRuntimes.clear();
    const stoppingEntries = [...this.stoppingRuntimes.values()];
    this.stoppingRuntimes.clear();
    const entries = [...this.runtimes.values()];
    this.runtimes.clear();

    const cleanupRuntime = async (runtime: ManagedSessionRuntime): Promise<void> => {
      runtime.unsubscribeEvents();
      runtime.unsubscribeExit();
      if (shouldDetachOnly) {
        if (typeof runtime.backend.detach === "function") {
          await runtime.backend.detach();
          return;
        }
        if (runtime.backendKind === "hub") {
          await runtime.backend.stop();
          return;
        }
      }
      await runtime.backend.stop({ terminateRemote: !shouldDetachOnly });
    };

    await Promise.all([
      ...stoppingEntries.map((p) => p.catch(() => {})),
      ...entries.map((runtime) => cleanupRuntime(runtime)),
      ...startingEntries.map(async (promise) => {
        try {
          const runtime = await promise;
          await cleanupRuntime(runtime);
        } catch {
          // ignore failed startup during dispose
        }
      })
    ]);

    if (
      shouldDetachOnly &&
      this.hubClientInstance &&
      entries.every((r) => typeof r.backend.detach !== "function")
    ) {
      await this.hubClientInstance.detach([]).catch(() => {});
    }
  }
}
