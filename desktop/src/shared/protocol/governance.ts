/**
 * 权限模式、运行时治理、信任边界、沙箱与连接器策略协议类型。
 */

export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "auto"
  | "dontAsk"
  | "bypass"
  | "zen";

export interface PermissionModeMeta {
  id: PermissionMode;
  label: string;
  labelZh: string;
  description: string;
  descriptionZh: string;
  readOnly?: boolean;
  requiresSandbox?: boolean;
  unrestricted?: boolean;
}

export const PERMISSION_MODES: readonly PermissionModeMeta[] = [
  {
    id: "default",
    label: "Default",
    labelZh: "默认审批",
    description: "Prompts on high-risk actions and sensitive path writes.",
    descriptionZh: "常规操作放行，高风险命令与敏感路径写入需审批。"
  },
  {
    id: "acceptEdits",
    label: "Accept Edits",
    labelZh: "自动接受编辑",
    description: "Auto-approves workspace edits; high-risk shell & protected paths stay guarded.",
    descriptionZh: "自动放行工作区内文件编辑；受保护路径与高风险 Bash 仍拦截。"
  },
  {
    id: "plan",
    label: "Plan Mode",
    labelZh: "只读规划",
    description: "Strict read-only exploration; produces an execution plan for confirmation.",
    descriptionZh: "强制只读探索，拦截一切写入与变更命令，输出计划卡片待确认。",
    readOnly: true
  },
  {
    id: "auto",
    label: "Auto",
    labelZh: "受控自治",
    description: "Low-friction execution bounded by Equaxis deterministic policy and cost brake.",
    descriptionZh: "受确定性安全策略与成本熔断保护的低摩擦自治执行。"
  },
  {
    id: "dontAsk",
    label: "Don't Ask",
    labelZh: "静默拒批",
    description: "Headless-strict: rejects any operation requiring interactive approval.",
    descriptionZh: "严格无头模式：自动拒绝所有需要人工审批的高风险动作。"
  },
  {
    id: "bypass",
    label: "Bypass",
    labelZh: "沙箱跳过",
    description: "Allowed only inside isolated bwrap/container/os-sandbox environments; blocked on host.",
    descriptionZh: "仅限隔离沙箱（bwrap/container/os-sandbox）内允许启用，宿主机强制禁止。",
    requiresSandbox: true
  },
  {
    id: "zen",
    label: "Zen",
    labelZh: "Zen 全放行",
    description:
      "Unrestricted mode: ignores all risk checks, protected paths, secret guards, connector blocks, and sandbox limits. Use with extreme caution.",
    descriptionZh:
      "无视所有风险并放开全部权限：跳过审批、受保护路径、明文密钥拦截、连接器限制与沙箱约束，请谨慎使用。",
    unrestricted: true
  }
] as const;

export interface PermissionCheckResult {
  ok: boolean;
  mode: PermissionMode;
  reason?: string;
  policyRuleVersion: string;
  sandboxed: boolean;
}

export interface NativeHealthResult {
  ok: boolean;
  engine: "rust" | "unavailable";
  binaryPath?: string;
  version?: string;
  latencyMs?: number;
  error?: string;
}

export interface SandboxCapabilityProfile {
  backend:
    | "windows-appcontainer"
    | "windows-restricted-token"
    | "bwrap"
    | "seatbelt"
    | "container"
    | "host";
  kernelIsolated: boolean;
  networkIsolationMode: "kernel-none" | "kernel-wfp" | "proxy-env" | "full";
  detail?: string;
}

export interface BootstrapPayload {
  defaultCwd: string;
  equaxisVersion: string;
  piVersion: string;
  sandboxed: boolean;
  /** 本机可用工具沙箱分级概况（与进程自身是否容器化的 sandboxed 区分） */
  sandboxProfile?: SandboxCapabilityProfile;
  engineHealth: NativeHealthResult;
  recentWorkspaces: string[];
}

export interface HarnessSnapshotData {
  ok: boolean;
  profile: string;
  reliabilityMode: string;
  policyRuleVersion: string;
  doctor: {
    ok: boolean;
    checks: Array<{ id: string; label: string; ok: boolean; detail: string }>;
  };
  runtime: {
    activeExtensions: number;
    traceCount: number;
    costUsd?: number;
    approvalsPending?: number;
  };
  eval: {
    samples: number;
    successRate: number | null;
    avgLatencyMs: number | null;
  };
  observability?: {
    storage: string;
    telemetryFile?: string;
    otlpEnabled: boolean;
    otlpEndpoint?: string;
    p95ToolLatencyMs: number | null;
    prefixAvgRatio: number | null;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      totalTokens: number;
    };
  };
  timestamp: string;
}

export type ExecutionEnv = "local" | "cloud" | "ssh";

export type ToolPolicyDecision = "allow" | "ask" | "block";

export type ConnectorPolicyMap = Record<string, ToolPolicyDecision>;

export type RuntimeProfileId = "raw" | "minimal" | "full";
export type ReliabilityMode = "enforce" | "audit" | "off";
export type WorktreeLocationMode = "project-local" | "global-root";

export interface WorkspaceTrustStatus {
  cwd: string;
  trusted: boolean;
  reason: "trusted" | "untrusted" | "git_fingerprint_changed";
  hasExecutableConfig: boolean;
  riskItems: string[];
  gitFingerprint: string | null;
  trustedAt: string | null;
}
