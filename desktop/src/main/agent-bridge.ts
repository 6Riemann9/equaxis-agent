import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentStreamEvent,
  ApprovalItem,
  ChatMessage,
  DesktopSessionInfo,
  DesktopSettings,
  ExecutionEnv,
  InlineReviewComment,
  ModelDescriptor,
  PermissionMode,
  PromptImageAttachment,
  SessionDetailPayload,
  SlashCommandItem,
  ToolExecutionCard
} from "../shared/protocol.js";
import { defaultConnectorPoliciesPath, readConnectorPolicies } from "./desktop-extras.js";
import { defaultSettingsPath, readDesktopSettings } from "./desktop-settings.js";
import type { EquaxisServices } from "./equaxis-services.js";
import { readUserDefinedModels } from "./model-config-service.js";
import type { NativeClient } from "./native-client.js";
import { importRepoModule, killProcessTreeSafe, resolveRepoRoot } from "./paths.js";
import { readProjectRuntimeOverrides } from "./projects-service.js";
import {
  buildPlanModeSystemConstraint,
  formatInlineReviewCommentsForPrompt,
  validatePermissionModeChange
} from "./permission-modes.js";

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

interface PiRpcClientInstance {
  process?: { pid?: number; stdin?: { writable?: boolean; destroyed?: boolean; write: (chunk: string) => void } } | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: Record<string, any>) => void): () => void;
  getStderr(): string;
  prompt(message: string, images?: unknown[], streamingBehavior?: "steer" | "followUp"): Promise<string>;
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
  getAvailableModels(): Promise<Array<{ provider: string; id: string; name?: string; contextWindow?: number; reasoning?: boolean }>>;
  getCommands(): Promise<Array<{ name: string; description?: string; source?: string }>>;
}

interface PiCodingAgentModule {
  SessionManager: PiSessionManagerStatic;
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

interface ManagedSessionRuntime {
  sessionId: string;
  cwd: string;
  sessionFile?: string;
  rpc: PiRpcClientInstance;
  unsubscribe: () => void;
  isRunning: boolean;
  permissionMode: PermissionMode;
  executionEnv: ExecutionEnv;
  sshHost?: string;
  connectorPolicySignature: string;
  projectEnvSignature: string;
  proxySignature: string;
  browserConfigSignature: string;
  currentMessageId: string | null;
  lastAssistantMessageId: string | null;
  currentModelLabel?: string;
  thinkingLevel?: string;
  activeTools: Map<string, ToolExecutionCard>;
  toolMessageByCallId: Map<string, string>;
  pendingApprovalDialogs: Map<string, PendingApprovalDialogEntry>;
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

async function stopRpcClientSafe(rpc: PiRpcClientInstance, repoRoot: string): Promise<void> {
  // 清理 RpcClient 内部未决请求定时器，规避 upstream stop() 直接 clear() 导致 30s timer 泄漏与句柄残留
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
        // ignore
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

function summarizeToolArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.command === "string") return rec.command.slice(0, 120);
  if (typeof rec.query === "string") return rec.query.slice(0, 100);
  if (typeof rec.url === "string") return rec.url.slice(0, 120);
  try {
    return JSON.stringify(rec).slice(0, 140);
  } catch {
    return "";
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
        return String((block as { text?: unknown }).text ?? "");
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractThinkingFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const chunks = content
    .map((block) => {
      if (block && typeof block === "object" && (block as { type?: string }).type === "thinking") {
        return String((block as { thinking?: unknown }).thinking ?? "");
      }
      return "";
    })
    .filter(Boolean);
  return chunks.length > 0 ? chunks.join("\n\n") : undefined;
}

function sanitizeBranchSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^\/+|\/+$/g, "");
}

function isCredentialErrorText(message: string): boolean {
  return /no api key|api key|credential|unauthorized|401|no model|not logged in|authentication/i.test(
    message
  );
}

function formatCredentialHint(rawError: string): string {
  return [
    rawError,
    "未检测到可用的模型凭证（API Key）或默认模型。请在 ~/.pi/agent/auth.json、~/.pi/agent/models.json 中配置模型提供商，或设置环境变量（如 DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY），也可在终端运行 `equaxis` 后执行 `/login` 完成登录。"
  ].join("\n\n");
}

export function formatToolOutput(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const rec = result as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    const txt = extractTextFromContent(rec.content);
    if (txt) return txt;
    if (typeof rec.output === "string") return rec.output;
    return "";
  }
  if (typeof rec.output === "string") return rec.output;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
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
  const tagMatch = /\[approval:([^\]]+)\]/.exec(titleRaw) ?? /\[approval:([^\]]+)\]/.exec(messageRaw);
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

/**
 * 对接根仓 @earendil-works/pi-coding-agent（SessionManager + RpcClient）与 scripts/equaxis.mjs --mode rpc。
 */
export class AgentBridge {
  private readonly repoRoot: string;
  private readonly nativeClient: NativeClient;
  private readonly services: EquaxisServices;
  private readonly runtimes = new Map<string, ManagedSessionRuntime>();
  private readonly startingRuntimes = new Map<string, Promise<ManagedSessionRuntime>>();
  private readonly inMemorySessions = new Map<string, InMemorySessionRecord>();
  private readonly authorizedSessionPaths = new Set<string>();
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly sessionModels = new Map<string, { provider: string; modelId: string }>();
  private readonly sessionThinkingLevels = new Map<string, string>();
  private readonly sessionExecutionEnvs = new Map<string, ExecutionEnv>();
  private readonly sessionSshHosts = new Map<string, string | undefined>();
  private readonly connectorPoliciesFile: string;
  private readonly settingsFile: string;
  private readonly cliPathOverride?: string;
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private piModulePromise: Promise<PiCodingAgentModule> | null = null;

  constructor(options: {
    repoRoot?: string;
    nativeClient: NativeClient;
    services: EquaxisServices;
    connectorPoliciesFile?: string;
    settingsFile?: string;
    cliPath?: string;
  }) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.nativeClient = options.nativeClient;
    this.services = options.services;
    this.connectorPoliciesFile = options.connectorPoliciesFile ?? defaultConnectorPoliciesPath();
    this.settingsFile = options.settingsFile ?? defaultSettingsPath();
    this.cliPathOverride = options.cliPath;

    this.services.onApprovalResolved(({ id, decision }) => {
      for (const runtime of this.runtimes.values()) {
        let dialog = runtime.pendingApprovalDialogs.get(id);
        let dialogKey = id;
        if (!dialog) {
          for (const [k, candidate] of runtime.pendingApprovalDialogs.entries()) {
            if (candidate.id === id) {
              dialog = candidate;
              dialogKey = k;
              break;
            }
          }
        }
        if (!dialog) continue;

        if (dialog.timer) clearTimeout(dialog.timer);
        runtime.pendingApprovalDialogs.delete(dialogKey);
        this.sendExtensionUiResponse(
          runtime,
          dialog.id,
          dialog.method === "confirm"
            ? { confirmed: decision === "approve" }
            : pickSelectOptionForDecision(dialog.options, decision)
        );
        this.emit({
          sessionId: runtime.sessionId,
          type: "approval_resolved",
          id: dialog.approvalId,
          decision
        });
      }
    });
  }

  private async loadPiModule(): Promise<PiCodingAgentModule> {
    if (!this.piModulePromise) {
      this.piModulePromise = importRepoModule<PiCodingAgentModule>(
        "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
        this.repoRoot
      );
    }
    return this.piModulePromise;
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AgentStreamEvent): void {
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
      if (runtime) runtime.permissionMode = result.mode;
    }
    return result;
  }

  private async resolveBranchSafe(cwd: string): Promise<string | undefined> {
    try {
      const status = await this.nativeClient.gitStatus({ cwd });
      if (status.isRepo && status.branch) return status.branch;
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

  async sessionsList(params?: { cwd?: string }): Promise<DesktopSessionInfo[]> {
    const { SessionManager } = await this.loadPiModule();
    const targetCwd = params?.cwd ? path.resolve(params.cwd) : undefined;

    let persisted: PiSessionInfoRaw[] = [];
    try {
      persisted = targetCwd
        ? await SessionManager.list(targetCwd)
        : await SessionManager.listAll();
    } catch {
      persisted = [];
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
        isRunning: Boolean(runtime?.isRunning),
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
        isRunning: Boolean(runtime?.isRunning),
        permissionMode: this.getSessionPermissionMode(mem.id)
      });
    }

    const list = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
        messages: []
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
      model: projection.model
        ? { provider: projection.model.provider, id: projection.model.modelId }
        : undefined,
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

    return {
      session: {
        ...record,
        messageCount: 0,
        firstMessage: "",
        isRunning: false
      },
      messages: []
    };
  }

  private sendExtensionUiResponse(
    runtime: ManagedSessionRuntime,
    id: string,
    payload: { value: string } | { confirmed: boolean } | { cancelled: true }
  ): void {
    const stdin = runtime.rpc.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return;
    try {
      stdin.write(JSON.stringify({ type: "extension_ui_response", id, ...payload }) + "\n");
    } catch {
      // ignore write race during shutdown
    }
  }

  private clearPendingApprovals(runtime: ManagedSessionRuntime, reason?: string): void {
    for (const [key, dialog] of runtime.pendingApprovalDialogs.entries()) {
      if (dialog.timer) clearTimeout(dialog.timer);
      runtime.pendingApprovalDialogs.delete(key);
      this.sendExtensionUiResponse(runtime, dialog.id, { cancelled: true });
      this.emit({
        sessionId: runtime.sessionId,
        type: "approval_resolved",
        id: dialog.approvalId,
        decision: "deny"
      });
    }
    if (reason && runtime.pendingApprovalDialogs.size > 0) {
      runtime.pendingApprovalDialogs.clear();
    }
  }

  getPendingApprovals(cwd?: string): ApprovalItem[] {
    const resolvedFilter = cwd ? path.resolve(cwd) : null;
    const seen = new Set<string>();
    const items: ApprovalItem[] = [];
    for (const runtime of this.runtimes.values()) {
      if (resolvedFilter && path.resolve(runtime.cwd) !== resolvedFilter) continue;
      for (const dialog of runtime.pendingApprovalDialogs.values()) {
        if (seen.has(dialog.approvalId)) continue;
        seen.add(dialog.approvalId);
        items.push({
          id: dialog.approvalId,
          toolName: dialog.toolName,
          summary: dialog.summary,
          risk: "high",
          createdAt: dialog.createdAt,
          status: "pending"
        });
      }
    }
    return items;
  }

  private handleRpcEvent(runtime: ManagedSessionRuntime, raw: Record<string, any>): void {
    const sessionId = runtime.sessionId;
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
        const mode = runtime.permissionMode;
        const rawTitle = String(raw.title ?? "");
        const rawMessage = String(raw.message ?? "");
        const meta = parseApprovalMeta(rawTitle, rawMessage, reqId);

        if (mode === "plan" || mode === "dontAsk") {
          this.sendExtensionUiResponse(runtime, reqId, { cancelled: true });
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
          (!meta.isEscalation && mode === "auto") || (mode === "bypass" && this.services.isSandboxed());

        if (allowAutoApprove) {
          if (method === "confirm") {
            this.sendExtensionUiResponse(runtime, reqId, { confirmed: true });
          } else {
            const opts = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
            this.sendExtensionUiResponse(
              runtime,
              reqId,
              pickSelectOptionForDecision(opts, "approve")
            );
          }
          return;
        }

        // default / acceptEdits 或任意模式下需要人工审校的 sandbox-escalation：挂起并与审批队列双向关联
        const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
        const timeoutMs =
          typeof raw.timeout === "number" && raw.timeout > 0 ? raw.timeout : 120_000;
        const createdAt = new Date().toISOString();

        const existing = runtime.pendingApprovalDialogs.get(meta.approvalId);
        if (existing?.timer) clearTimeout(existing.timer);

        const timer = setTimeout(() => {
          const current = runtime.pendingApprovalDialogs.get(meta.approvalId);
          if (!current || current.id !== reqId) return;
          runtime.pendingApprovalDialogs.delete(meta.approvalId);
          this.sendExtensionUiResponse(runtime, reqId, { cancelled: true });
          this.emit({
            sessionId,
            type: "approval_resolved",
            id: meta.approvalId,
            decision: "deny"
          });
        }, timeoutMs);
        timer.unref?.();

        runtime.pendingApprovalDialogs.set(meta.approvalId, {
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
        this.sendExtensionUiResponse(runtime, reqId, { cancelled: true });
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
      runtime.isRunning = true;
      this.emit({ sessionId, type: "status", isRunning: true });
      return;
    }

    if (type === "message_start") {
      const msg = raw.message as Record<string, any> | undefined;
      if (msg?.role === "assistant") {
        const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        runtime.currentMessageId = messageId;
        runtime.lastAssistantMessageId = messageId;
        const modelLabel =
          msg.provider && msg.model ? `${msg.provider}/${msg.model}` : runtime.currentModelLabel;
        runtime.currentModelLabel = modelLabel;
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
      const messageId =
        runtime.currentMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      runtime.currentMessageId = messageId;
      runtime.lastAssistantMessageId = messageId;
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
        runtime.currentMessageId ??
        runtime.lastAssistantMessageId ??
        `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (!runtime.currentMessageId && !runtime.lastAssistantMessageId) {
        runtime.currentMessageId = messageId;
      }
      runtime.lastAssistantMessageId = messageId;
      const tool: ToolExecutionCard = {
        id: String(raw.toolCallId ?? `tool_${Date.now()}`),
        name: String(raw.toolName ?? "tool"),
        argsSummary: summarizeToolArgs(raw.args),
        status: "running",
        startedAt: Date.now()
      };
      runtime.activeTools.set(tool.id, tool);
      runtime.toolMessageByCallId.set(tool.id, messageId);
      this.emit({ sessionId, type: "tool_start", messageId, tool });
      return;
    }

    if (type === "tool_execution_update") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId =
        runtime.toolMessageByCallId.get(toolId) ??
        runtime.currentMessageId ??
        runtime.lastAssistantMessageId;
      if (!messageId) return;
      const output = formatToolOutput(raw.partialResult);
      this.emit({ sessionId, type: "tool_update", messageId, toolId, output });
      return;
    }

    if (type === "tool_execution_end") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId =
        runtime.toolMessageByCallId.get(toolId) ??
        runtime.currentMessageId ??
        runtime.lastAssistantMessageId;
      runtime.activeTools.delete(toolId);
      runtime.toolMessageByCallId.delete(toolId);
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
          runtime.currentMessageId ?? runtime.lastAssistantMessageId ?? `msg_${Date.now()}`;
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
          runtime.permissionMode === "plan" && stopReason !== "toolUse" && stopReason !== "error";
        this.emit({
          sessionId,
          type: "message_end",
          messageId,
          ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
          ...(planPending ? { planPending: true } : {})
        });
        runtime.currentMessageId = null;
      }
      return;
    }

    if (type === "agent_end") {
      this.emit({ sessionId, type: "agent_end" });
      return;
    }

    if (type === "agent_settled") {
      runtime.isRunning = false;
      runtime.activeTools.clear();
      runtime.toolMessageByCallId.clear();
      this.emit({ sessionId, type: "status", isRunning: false });
      if (!runtime.sessionFile) {
        void runtime.rpc
          .getState()
          .then((st) => {
            if (this.runtimes.get(sessionId) !== runtime) return;
            if (st?.sessionFile) {
              runtime.sessionFile = st.sessionFile;
              this.authorizedSessionPaths.add(path.resolve(st.sessionFile));
              const mem = this.inMemorySessions.get(sessionId);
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
    }
  }

  private async ensureRuntime(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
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
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
  }): Promise<ManagedSessionRuntime> {
    while (this.startingRuntimes.has(params.sessionId)) {
      const inFlight = await this.startingRuntimes.get(params.sessionId)!;
      if (
        inFlight.rpc.process &&
        inFlight.rpc.process.stdin?.writable &&
        inFlight.executionEnv === params.executionEnv &&
        (inFlight.sshHost ?? undefined) === (params.sshHost ?? undefined) &&
        inFlight.connectorPolicySignature === params.connectorPolicySignature &&
        inFlight.projectEnvSignature === params.projectEnvSignature &&
        inFlight.proxySignature === params.proxySignature &&
        inFlight.browserConfigSignature === params.browserConfigSignature
      ) {
        inFlight.permissionMode = params.permissionMode;
        return inFlight;
      }
    }

    const existing = this.runtimes.get(params.sessionId);
    if (
      existing &&
      existing.rpc.process &&
      existing.rpc.process.stdin?.writable &&
      existing.executionEnv === params.executionEnv &&
      (existing.sshHost ?? undefined) === (params.sshHost ?? undefined) &&
      existing.connectorPolicySignature === params.connectorPolicySignature &&
      existing.projectEnvSignature === params.projectEnvSignature &&
      existing.proxySignature === params.proxySignature &&
      existing.browserConfigSignature === params.browserConfigSignature
    ) {
      existing.permissionMode = params.permissionMode;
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

  private async createRuntimeInternal(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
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
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
  }): Promise<ManagedSessionRuntime> {
    const existing = this.runtimes.get(params.sessionId);
    if (existing) {
      this.clearPendingApprovals(existing, "runtime replaced");
      existing.unsubscribe();
      await stopRpcClientSafe(existing.rpc, this.repoRoot);
      this.runtimes.delete(params.sessionId);
    }

    const { RpcClient } = await this.loadPiModule();
    const cliPath = this.cliPathOverride ?? path.join(this.repoRoot, "scripts", "equaxis.mjs");
    const resolvedCwd = path.resolve(params.cwd);
    const args: string[] = ["--no-banner"];

    if (params.sessionFile && fs.existsSync(params.sessionFile)) {
      args.push("--session", params.sessionFile);
    } else if (/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(params.sessionId)) {
      args.push("--session-id", params.sessionId);
    }

    const rpcEnv: Record<string, string | undefined> = {
      ...process.env,
      ...params.projectEnv,
      EQUAXIS_DESKTOP_PERMISSION_MODE: params.permissionMode,
      EQUAXIS_DESKTOP_EXECUTION_ENV: params.executionEnv,
      EQUAXIS_DESKTOP_CONNECTOR_POLICIES: params.connectorPoliciesJson,
      EQUAXIS_DESKTOP_BROWSER_CONFIG: params.browserConfigJson
    };
    if (params.proxyConfig.mode === "custom" && params.proxyConfig.proxyUrl) {
      rpcEnv.HTTP_PROXY = params.proxyConfig.proxyUrl;
      rpcEnv.HTTPS_PROXY = params.proxyConfig.proxyUrl;
      rpcEnv.ALL_PROXY = params.proxyConfig.proxyUrl;
      rpcEnv.http_proxy = params.proxyConfig.proxyUrl;
      rpcEnv.https_proxy = params.proxyConfig.proxyUrl;
      rpcEnv.all_proxy = params.proxyConfig.proxyUrl;
      if (params.proxyConfig.noProxy) {
        rpcEnv.NO_PROXY = params.proxyConfig.noProxy;
        rpcEnv.no_proxy = params.proxyConfig.noProxy;
      }
    } else if (params.proxyConfig.mode === "direct") {
      // RpcClient merges `{ ...process.env, ...options.env }`, so keys must be
      // explicitly shadowed as `undefined` rather than deleted.
      rpcEnv.HTTP_PROXY = undefined;
      rpcEnv.HTTPS_PROXY = undefined;
      rpcEnv.ALL_PROXY = undefined;
      rpcEnv.http_proxy = undefined;
      rpcEnv.https_proxy = undefined;
      rpcEnv.all_proxy = undefined;
      rpcEnv.NO_PROXY = undefined;
      rpcEnv.no_proxy = undefined;
    }
    if (params.executionEnv === "ssh" && params.sshHost) {
      rpcEnv.EQUAXIS_DESKTOP_SSH_HOST = params.sshHost;
    } else if (process.env.EQUAXIS_DESKTOP_SSH_HOST !== undefined) {
      rpcEnv.EQUAXIS_DESKTOP_SSH_HOST = "";
    }

    const rpc = new RpcClient({
      cliPath,
      cwd: resolvedCwd,
      env: rpcEnv,
      args
    });

    const runtime: ManagedSessionRuntime = {
      sessionId: params.sessionId,
      cwd: resolvedCwd,
      sessionFile: params.sessionFile,
      rpc,
      unsubscribe: () => {},
      isRunning: false,
      permissionMode: params.permissionMode,
      executionEnv: params.executionEnv,
      sshHost: params.executionEnv === "ssh" ? params.sshHost : undefined,
      connectorPolicySignature: params.connectorPolicySignature,
      projectEnvSignature: params.projectEnvSignature,
      proxySignature: params.proxySignature,
      browserConfigSignature: params.browserConfigSignature,
      currentMessageId: null,
      lastAssistantMessageId: null,
      activeTools: new Map(),
      toolMessageByCallId: new Map(),
      pendingApprovalDialogs: new Map()
    };

    runtime.unsubscribe = rpc.onEvent((ev) => {
      this.handleRpcEvent(runtime, ev);
    });

    try {
      await rpc.start();
    } catch (err) {
      runtime.unsubscribe();
      const raw = err instanceof Error ? err.message : String(err);
      const stderr = rpc.getStderr();
      const combined = stderr ? `${raw}\n${stderr}` : raw;
      throw new Error(isCredentialErrorText(combined) ? formatCredentialHint(combined) : combined);
    }

    const proc = rpc.process as
      | (PiRpcClientInstance["process"] & { once?: (ev: string, cb: () => void) => void })
      | null
      | undefined;
    proc?.once?.("exit", () => {
      if (this.runtimes.get(params.sessionId) !== runtime) return;
      this.clearPendingApprovals(runtime, "agent process exited");
      runtime.unsubscribe();
      runtime.activeTools.clear();
      runtime.toolMessageByCallId.clear();
      this.runtimes.delete(params.sessionId);
      if (runtime.isRunning) {
        runtime.isRunning = false;
        this.emit({ sessionId: params.sessionId, type: "status", isRunning: false });
      }
    });

    this.runtimes.set(params.sessionId, runtime);

    const targetModel = params.model ?? this.sessionModels.get(params.sessionId);
    if (targetModel?.provider && targetModel?.modelId) {
      try {
        await rpc.setModel(targetModel.provider, targetModel.modelId);
        runtime.currentModelLabel = `${targetModel.provider}/${targetModel.modelId}`;
      } catch {
        // 首次设置模型失败时不阻塞会话继续，由后续提示处理
      }
    }

    const targetThinking = params.thinkingLevel ?? this.sessionThinkingLevels.get(params.sessionId);
    if (targetThinking) {
      try {
        await rpc.setThinkingLevel(targetThinking);
        runtime.thinkingLevel = targetThinking;
      } catch {
        // ignore unsupported thinking level on selected model
      }
    }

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
      diffSummary ? `Current diff context:\n\`\`\`diff\n${diffSummary}\n\`\`\`` : "Inspect `git status` and `git diff` in the workspace first."
    ]
      .filter(Boolean)
      .join("\n\n");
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

    this.sessionExecutionEnvs.set(params.sessionId, executionEnv);
    if (sshHost !== undefined || params.sshHost !== undefined) {
      this.sessionSshHosts.set(params.sessionId, sshHost);
    }

    if (params.model?.provider && params.model?.modelId) {
      this.sessionModels.set(params.sessionId, params.model);
    }
    if (params.thinkingLevel) {
      this.sessionThinkingLevels.set(params.sessionId, params.thinkingLevel);
    }

    const policySnapshot = buildConnectorPolicySnapshot(this.connectorPoliciesFile);
    const projectOverrides = readProjectRuntimeOverrides(params.cwd);
    const desktopSettings = readDesktopSettings(this.settingsFile);
    const proxySnapshot = buildProxyRuntimeSnapshot(desktopSettings);
    const browserSnapshot = buildBrowserConfigSnapshot(desktopSettings, proxySnapshot.config);
    const effectiveSshHost = executionEnv === "ssh" ? sshHost : undefined;
    const prevRuntime = this.runtimes.get(params.sessionId) ?? null;
    const runtime = await this.ensureRuntime({
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: params.sessionFile,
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
      model: params.model,
      thinkingLevel: params.thinkingLevel
    });
    const reusedRuntime = prevRuntime !== null && runtime === prevRuntime;

    if (reusedRuntime && params.model?.provider && params.model?.modelId) {
      const targetLabel = `${params.model.provider}/${params.model.modelId}`;
      if (runtime.currentModelLabel !== targetLabel) {
        try {
          await runtime.rpc.setModel(params.model.provider, params.model.modelId);
          runtime.currentModelLabel = targetLabel;
        } catch {
          // ignore if runtime rejects switch mid-stream
        }
      }
    }
    if (reusedRuntime && params.thinkingLevel && runtime.thinkingLevel !== params.thinkingLevel) {
      try {
        await runtime.rpc.setThinkingLevel(params.thinkingLevel);
        runtime.thinkingLevel = params.thinkingLevel;
      } catch {
        // ignore unsupported thinking level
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

    try {
      const streamingBehavior = runtime.isRunning ? "steer" : undefined;
      const rpcImages = sanitizePromptImages(params.images);
      const disposition = await runtime.rpc.prompt(
        outgoing,
        rpcImages.length > 0 ? rpcImages : undefined,
        streamingBehavior
      );
      if (disposition === "started") {
        runtime.isRunning = true;
        this.emit({ sessionId: params.sessionId, type: "status", isRunning: true });
      }
      return { accepted: true, disposition };
    } catch (err) {
      runtime.isRunning = false;
      this.emit({ sessionId: params.sessionId, type: "status", isRunning: false });
      const raw = err instanceof Error ? err.message : String(err);
      const formatted = isCredentialErrorText(raw) ? formatCredentialHint(raw) : raw;
      this.emit({ sessionId: params.sessionId, type: "error", message: formatted });
      throw new Error(formatted);
    }
  }

  async agentAbort(params: { sessionId: string }): Promise<void> {
    const runtime = this.runtimes.get(params.sessionId);
    if (!runtime) return;
    this.clearPendingApprovals(runtime, "agent aborted");
    await runtime.rpc.abort();
    runtime.isRunning = false;
    runtime.activeTools.clear();
    runtime.toolMessageByCallId.clear();
    this.emit({ sessionId: params.sessionId, type: "status", isRunning: false });
  }

  async agentCompact(params: { sessionId: string; customInstructions?: string }): Promise<void> {
    const runtime = this.runtimes.get(params.sessionId);
    if (!runtime) {
      throw new Error("Session has no active agent process to compact");
    }
    await runtime.rpc.compact(params.customInstructions);
  }

  async agentSetModel(params: {
    sessionId: string;
    provider: string;
    modelId: string;
  }): Promise<void> {
    this.sessionModels.set(params.sessionId, {
      provider: params.provider,
      modelId: params.modelId
    });
    const runtime = this.runtimes.get(params.sessionId);
    if (!runtime) return;
    await runtime.rpc.setModel(params.provider, params.modelId);
    runtime.currentModelLabel = `${params.provider}/${params.modelId}`;
  }

  async agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void> {
    this.sessionThinkingLevels.set(params.sessionId, params.level);
    const runtime = this.runtimes.get(params.sessionId);
    if (!runtime) return;
    await runtime.rpc.setThinkingLevel(params.level);
    runtime.thinkingLevel = params.level;
  }

  async modelsList(): Promise<ModelDescriptor[]> {
    const merged = new Map<string, ModelDescriptor>();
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

    // 优先询问运行中的 RpcClient，若无活跃进程则回落根仓模型目录
    let loadedFromRuntime = false;
    for (const runtime of this.runtimes.values()) {
      try {
        const models = await runtime.rpc.getAvailableModels();
        if (Array.isArray(models) && models.length > 0) {
          for (const m of models) {
            addModel({
              provider: String(m.provider),
              id: String(m.id),
              name: String(m.name ?? m.id),
              contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
              reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined
            });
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
          loadModelCatalog: () => Map<string, Map<string, { name?: string | null }>>;
        }>("src/model-slots.mjs", this.repoRoot);
        const catalog = modelSlots.loadModelCatalog();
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
    for (const userModel of readUserDefinedModels()) {
      addModel(userModel);
    }

    return [...merged.values()].slice(0, 260);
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

    // 若该 cwd 有活跃 RPC 会话，优先收集真实扩展/模板/技能命令
    const resolvedCwd = path.resolve(params.cwd);
    for (const runtime of this.runtimes.values()) {
      if (path.resolve(runtime.cwd) !== resolvedCwd) continue;
      try {
        const cmds = await runtime.rpc.getCommands();
        for (const cmd of cmds) {
          const src =
            cmd.source === "extension" || cmd.source === "prompt" || cmd.source === "skill"
              ? cmd.source
              : "extension";
          byName.set(cmd.name, {
            name: cmd.name,
            description: cmd.description ?? "",
            source: src
          });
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
        this.clearPendingApprovals(rt, "session stopped");
        rt.unsubscribe();
        await stopRpcClientSafe(rt.rpc, this.repoRoot);
      } catch {
        // ignore startup failure during cleanup
      }
    }

    const runtime = this.runtimes.get(sessionId);
    if (runtime) {
      this.runtimes.delete(sessionId);
      this.clearPendingApprovals(runtime, "session stopped");
      runtime.unsubscribe();
      await stopRpcClientSafe(runtime.rpc, this.repoRoot);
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

  async dispose(): Promise<void> {
    const entries = [...this.runtimes.values()];
    this.runtimes.clear();

    await Promise.all(
      entries.map(async (runtime) => {
        this.clearPendingApprovals(runtime, "bridge disposed");
        runtime.unsubscribe();
        await stopRpcClientSafe(runtime.rpc, this.repoRoot);
      })
    );
  }
}
