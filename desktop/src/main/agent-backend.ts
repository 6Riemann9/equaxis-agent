import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  ExecutionEnv,
  ModelDescriptor,
  PermissionMode,
  SessionApprovalRuleItem,
  SlashCommandItem
} from "../shared/protocol.js";

export type AgentBackendKind = "pi" | "acp" | "hub";

export type AgentPromptStreamingBehavior = "steer" | "followUp";

export interface TraceContext {
  traceId?: string;
  parentSpanId?: string;
  spanId?: string;
}

export interface AgentBackendStartOptions {
  sessionId: string;
  cwd: string;
  sessionFile?: string;
  permissionMode?: PermissionMode;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  executionEnv?: ExecutionEnv;
  sshHost?: string;
  env?: Record<string, string | undefined>;
  args?: string[];
  traceContext?: TraceContext;
}

export interface AgentBackendPromptParams {
  message: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  streamingBehavior?: AgentPromptStreamingBehavior;
  traceContext?: TraceContext;
}

export interface AgentBackendPromptResult {
  disposition?: string;
  stopReason?: string;
}

export interface AgentBackendState {
  isRunning: boolean;
  sessionId?: string;
  remoteSessionId?: string;
  sessionFile?: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  permissionMode?: PermissionMode;
  pid?: number;
}

export interface AgentBackendExitEvent {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * 后端无关的 Agent 运行时统一契约（Pi RPC / ACP 等均实现此接口）。
 */
export interface AgentBackend {
  readonly kind: AgentBackendKind;
  start(options: AgentBackendStartOptions): Promise<void>;
  stop(options?: { terminateRemote?: boolean }): Promise<void>;
  detach?(): Promise<void>;
  getLastCursor?(): number;
  isAlive(): boolean;
  prompt(params: AgentBackendPromptParams): Promise<AgentBackendPromptResult>;
  abort(): Promise<void>;
  compact?(customInstructions?: string): Promise<unknown>;
  setModel?(provider: string, modelId: string): Promise<{ provider: string; id: string } | void>;
  setThinkingLevel?(level: string): Promise<string | void>;
  setMode?(mode: PermissionMode): Promise<boolean | void>;
  isPermissionModeSynced?(): boolean;
  getState(): Promise<AgentBackendState>;
  getAvailableModels?(): Promise<ModelDescriptor[]>;
  getCommands?(): Promise<SlashCommandItem[]>;
  getStderr?(): string;
  onEvent(listener: (event: AgentStreamEvent) => void): () => void;
  onExit?(listener: (info: AgentBackendExitEvent) => void): () => void;
  resolveApprovalDialog?(approvalId: string, decision: ApprovalDecision, responseValue?: string): boolean;
  getPendingApprovals?(): ApprovalItem[];
  listSessionApprovalRules?(): SessionApprovalRuleItem[];
  revokeSessionApprovalRule?(idOrSignature?: string): number | Promise<number>;
}

export interface AgentBackendFactoryContext {
  sessionId: string;
  cwd: string;
  repoRoot: string;
  sandboxed: boolean;
  permissionMode: PermissionMode;
  cliPath?: string;
}

export type AgentBackendFactory = (
  context: AgentBackendFactoryContext
) => AgentBackend | Promise<AgentBackend>;

export function generateBackendMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function summarizeToolArgs(args: unknown): string {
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

export function extractTextFromContent(content: unknown): string {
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

export function extractThinkingFromContent(content: unknown): string | undefined {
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

export function isCredentialErrorText(message: string): boolean {
  return /no api key|api key|credential|unauthorized|401|no model|not logged in|authentication/i.test(
    message
  );
}

export function formatCredentialHint(rawError: string): string {
  if (/\b401\b|unauthorized|invalid[_ ]api[_ ]key|authentication[_ ]error/i.test(rawError)) {
    return "[MODEL_AUTH_REJECTED] The model provider rejected the credential. Check the API key in model settings.";
  }
  return "[MODEL_AUTH_MISSING] Configure a model provider or sign in with /login.";
}
