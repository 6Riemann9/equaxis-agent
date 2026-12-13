import type {
  ApprovalItem,
  ExecutionEnv,
  PermissionMode
} from "../../shared/protocol.js";
import type {
  AgentBackend,
  AgentBackendFactory,
  AgentBackendKind
} from "../agent-backend.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { HubDaemonClient } from "../hub-daemon-client.js";
import type { NativeClient } from "../native-client.js";
import type {
  PiCodingAgentModule,
  PiRpcClientInstance
} from "../pi-rpc-adapter.js";
import type { ProjectRuntimeOverrides } from "../projects-service.js";
import type { DesktopSettings } from "../../shared/protocol.js";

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
  runStartedAtMs?: number;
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

export interface PiSessionInfoRaw {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  created: Date | string;
  modified: Date | string;
  messageCount: number;
  firstMessage: string;
}

export interface PiSessionManagerInstance {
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

export interface PiSessionManagerStatic {
  create(cwd: string, sessionDir?: string, options?: { id?: string }): PiSessionManagerInstance;
  open(path: string, sessionDir?: string, cwdOverride?: string): PiSessionManagerInstance;
  list(cwd: string, sessionDir?: string): Promise<PiSessionInfoRaw[]>;
  listAll(sessionDir?: string): Promise<PiSessionInfoRaw[]>;
}

export interface PiCodingAgentWithSessions extends PiCodingAgentModule {
  SessionManager: PiSessionManagerStatic;
  RpcClient: new (options: {
    cliPath?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
    args?: string[];
  }) => PiRpcClientInstance;
}

export interface ManagedSessionRuntime {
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
  abortPromise?: Promise<void> | null;
  inFlightPrompts: number;
  preparingPrompts: number;
  injectedVaultProviders?: Set<string>;
  currentModelLabel?: string;
  thinkingLevel?: string;
  /** 当前运行态已知最近一次已注入的 `<equaxis_user_preferences>` 块，未变化时免重复拼入 */
  lastInjectedPreferencesBlock?: string;
  /** 最近一次活跃（构建、事件回流、发送消息或读取会话）时间戳 */
  lastActiveAtMs: number;
}

export interface ProxyRuntimeConfig {
  mode: "system" | "direct" | "custom";
  proxyUrl: string;
  noProxy: string;
}

export interface InMemorySessionRecord {
  id: string;
  path: string;
  cwd: string;
  name: string;
  branch?: string;
  createdAt: string;
  updatedAt: string;
  permissionMode: PermissionMode;
}

export interface RuntimeConfigSnapshot {
  policySnapshot: { json: string; signature: string };
  projectOverrides: ProjectRuntimeOverrides;
  desktopSettings: DesktopSettings;
  proxySnapshot: { signature: string; config: ProxyRuntimeConfig };
  browserSnapshot: { signature: string; json: string };
  runtimeConfigSignature: string;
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
  /** 空闲会话 Runtime 超时回收阈值（毫秒），默认 15 分钟；<= 0 关闭按 TTL 回收 */
  idleTtlMs?: number;
  /** 并发活跃 Runtime 上限（超出按 LRU 回收空闲子进程），默认 6；<= 0 不限上限 */
  maxActiveRuntimes?: number;
  /** 后台空闲扫表周期（毫秒），默认 60 秒；<= 0 不启动周期定时器 */
  runtimeSweepIntervalMs?: number;
  /** 自定义受保护会话判定钩子（返回 true 时跳过空闲淘汰） */
  isSessionProtected?: (sessionId: string) => boolean;
  /** 测试可注入时间源（默认 Date.now） */
  nowImpl?: () => number;
}
