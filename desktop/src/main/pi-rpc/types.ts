import type { ApprovalOutcome, PermissionMode } from "../../shared/protocol.js";
import type {
  ParsedStructuredApprovalPayload,
  StructuredApprovalEventPayload,
  StructuredApprovalResolvedPayload
} from "../equaxis-event-router.js";
import type { ManagedPiRpcModelInfo } from "../pi-rpc-transport.js";

export type {
  ParsedStructuredApprovalPayload,
  StructuredApprovalEventPayload,
  StructuredApprovalResolvedPayload
};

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
  abort(timeoutMs?: number): Promise<void>;
  clearQueue?(): Promise<unknown>;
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
    pendingMessageCount?: number;
  }>;
  getAvailableModels(): Promise<ManagedPiRpcModelInfo[]>;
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

export interface PendingApprovalDialogEntry {
  id: string;
  approvalId: string;
  toolCallId?: string;
  method: "select" | "confirm" | "input" | "editor";
  options?: string[];
  placeholder?: string;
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

export interface ApprovalEventsProtocolModule {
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

export interface StagedStructuredApprovalEntry {
  event: StructuredApprovalEventPayload;
  receivedAt: number;
}

export interface PiRpcAdapterOptions {
  repoRoot?: string;
  cliPath?: string;
  sandboxed?: boolean;
  isSandboxed?: () => boolean;
  loadPiModule?: () => Promise<PiCodingAgentModule>;
}

export type ExtensionUiResponsePayload =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true };

export type PiRpcPermissionMode = PermissionMode;
export type PiRpcApprovalOutcome = ApprovalOutcome;
