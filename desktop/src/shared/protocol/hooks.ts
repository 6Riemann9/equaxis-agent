/**
 * 生命周期 Hooks 规则与执行日志协议类型。
 */

export type HookLifecycleEventId =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "SessionShutdown";

export type HookFailurePolicyId = "block" | "warn" | "ignore";

export type HookRuleScope = "project" | "global";

export type HookExecutionStatus = "ok" | "blocked" | "warn" | "error" | "timeout";

export interface HookRuleRecord {
  id: string;
  name: string;
  event: HookLifecycleEventId;
  enabled: boolean;
  matcher: string;
  command: string;
  args: string[];
  timeoutMs: number;
  onFailure: HookFailurePolicyId;
  description?: string;
  scope?: HookRuleScope;
}

export interface HookExecutionLogRecord {
  runId: string;
  timestamp: string;
  event: HookLifecycleEventId;
  ruleId: string;
  ruleName: string;
  matcher: string;
  onFailure: HookFailurePolicyId;
  target?: string;
  ok: boolean;
  status: HookExecutionStatus;
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
  blocked: boolean;
  durationMs: number;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  error?: string | null;
  reason?: string | null;
}

export interface HooksConfigData {
  version: 1;
  globalConfigPath: string;
  projectConfigPath: string;
  logPath: string;
  hooks: HookRuleRecord[];
  projectHooks: HookRuleRecord[];
  logs: HookExecutionLogRecord[];
  validationError?: string;
}
