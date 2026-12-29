declare module "#protocol/sandbox-spec" {
  export function summarizeShellExecution(raw: unknown): import("../protocol/chat.js").ShellExecution | undefined;
}

declare module "#protocol/plan-mode" {
  export const PLAN_MODE_SYSTEM_CONSTRAINT: string;
  export function buildPlanModeSystemConstraint(options?: { includeTodoHint?: boolean }): string;
  export function stripPlanModePromptWrapper(raw: unknown): string;
  export function hasStructuredImplementationPlan(assistantText: unknown): boolean;
  export function hasPlanOrChangeIntent(userPrompt: unknown): boolean;
  export function isReadOnlyQuestionPrompt(userPrompt: unknown): boolean;
  export function shouldRequestPlanConfirmation(params?: {
    userPrompt?: unknown;
    assistantText?: unknown;
    hasTodoPlan?: boolean;
    aborted?: boolean;
  }): boolean;
  export function extractPlanConfirmationContextFromMessages(rawMessages: unknown): {
    userPrompt: string;
    assistantText: string;
    hasTodoPlan: boolean;
    aborted: boolean;
  };
}

declare module "#protocol/verification" {
  export interface VerificationNotice {
    entryId: string;
    proposalEntryId?: string;
    at: number;
    text: string;
    verification: import("../protocol/chat.js").ChatVerification;
  }
  export function isReviewMessage(message: unknown): boolean;
  export function createVerificationProjection(): {
    accept(message: unknown, entryId: string, at: number): VerificationNotice | undefined;
    flush(): VerificationNotice | undefined;
    isChecking(): boolean;
    redactCheckText(text: string): string;
    redactCheckText(text: string | undefined): string | undefined;
    isCheckTool(name: string, args: unknown): boolean;
  };
}

declare module "#protocol/teleport" {
  export const TELEPORT_PROTOCOL_VERSION: 1;
  export const TELEPORT_TARGETS: readonly [
    "cli",
    "companion",
    "pwa",
    "desktop"
  ];
  export const TELEPORT_ERROR_CODES: Readonly<{
    INVALID_INPUT: "TELEPORT_INVALID_INPUT";
    SEQ_CONFLICT: "TELEPORT_SEQ_CONFLICT";
    LOCK_HELD: "TELEPORT_LOCK_HELD";
    LOCK_BUSY: "TELEPORT_LOCK_BUSY";
  }>;
  export const DEFAULT_TELEPORT_LEASE_MS: number;
  export const MAX_TELEPORT_LEASE_MS: number;

  export interface TeleportErrorDetails {
    expectedSeq?: number;
    actualSeq?: number;
    state?: import("../protocol.js").TeleportLockState;
    lock?: import("../protocol.js").TeleportLockState;
    [key: string]: unknown;
  }

  export class TeleportError extends Error {
    readonly code: string;
    readonly expectedSeq?: number;
    readonly actualSeq?: number;
    readonly state?: import("../protocol.js").TeleportLockState;
    readonly lock?: import("../protocol.js").TeleportLockState;
    constructor(code: string, message: string, details?: TeleportErrorDetails);
  }

  export function resolveDefaultTeleportStateDir(
    homeDir?: string,
    env?: NodeJS.ProcessEnv
  ): string;

  export function validateSessionId(rawSessionId: unknown): string;

  export function validateTeleportTarget(
    rawTarget: unknown,
    label?: string
  ): import("../protocol.js").TeleportTarget;

  export function validateExpectedSeq(rawExpectedSeq: unknown): number | undefined;

  export function normalizeLeaseMs(rawLeaseMs: unknown, defaultLeaseMs?: number): number;

  export function scrubTeleportText(rawText: unknown): string;

  export function sanitizeOptionalPathField(
    rawValue: unknown,
    label: string
  ): string | undefined;

  export function sanitizeOptionalIdentifier(
    rawValue: unknown,
    maxLen?: number
  ): string | undefined;

  export function isPidAlive(
    pid: number,
    options?: { processKillImpl?: typeof process.kill }
  ): boolean;

  export interface TeleportCommandOptions {
    sessionId?: unknown;
    to?: import("../protocol.js").TeleportTarget;
    target?: import("../protocol.js").TeleportTarget;
    expectedSeq?: number;
    cwd?: string;
  }

  export function buildTeleportCommand(
    inputOrSessionId: string | TeleportCommandOptions,
    maybeOptions?: Omit<TeleportCommandOptions, "sessionId">
  ): string;

  export function buildCommandsForAllTargets(params: {
    sessionId: string;
    expectedSeq?: number;
    cwd?: string;
  }): Record<import("../protocol.js").TeleportTarget, string>;

  export interface TeleportStatusOptions {
    sessionId?: unknown;
    stateDir?: string;
    defaultLeaseMs?: number;
    now?: () => number;
    isPidAliveImpl?: (pid: number) => boolean;
  }

  export function getSessionTeleportStatus(
    inputOrSessionId: string | TeleportStatusOptions,
    maybeOptions?: Omit<TeleportStatusOptions, "sessionId">
  ): Promise<import("../protocol.js").TeleportLockState>;

  export interface AcquireTeleportLockOptions {
    sessionId: string;
    holder?: import("../protocol.js").TeleportTarget;
    target?: import("../protocol.js").TeleportTarget;
    holderId?: string;
    pid?: number | null;
    expectedSeq?: number;
    defaultLeaseMs?: number;
    leaseMs?: number;
    cwd?: string;
    sessionFile?: string;
    note?: string;
    renew?: boolean;
    stateDir?: string;
    now?: () => number;
    isPidAliveImpl?: (pid: number) => boolean;
  }

  export function acquireSessionTeleportLock(
    options?: AcquireTeleportLockOptions
  ): Promise<{
    ok: true;
    acquired: true;
    renewed: boolean;
    staleRecovered: boolean;
    seq: number;
    lock: import("../protocol.js").TeleportLockState;
  }>;

  export interface TransferTeleportOptions {
    sessionId: string;
    to?: import("../protocol.js").TeleportTarget;
    target?: import("../protocol.js").TeleportTarget;
    from?: import("../protocol.js").TeleportTarget;
    holderId?: string;
    pid?: number | null;
    expectedSeq?: number;
    defaultLeaseMs?: number;
    leaseMs?: number;
    cwd?: string;
    sessionFile?: string;
    note?: string;
    stateDir?: string;
    now?: () => number;
    isPidAliveImpl?: (pid: number) => boolean;
  }

  export function transferSessionTeleport(
    options?: TransferTeleportOptions
  ): Promise<
    import("../protocol.js").TeleportSessionResult & {
      to: import("../protocol.js").TeleportTarget;
      previousSeq: number;
    }
  >;

  export interface ReleaseTeleportLockOptions {
    sessionId?: unknown;
    expectedSeq?: number;
    holder?: import("../protocol.js").TeleportTarget;
    holderId?: string;
    force?: boolean;
    defaultLeaseMs?: number;
    stateDir?: string;
    now?: () => number;
    isPidAliveImpl?: (pid: number) => boolean;
  }

  export function releaseSessionTeleportLock(
    inputOrSessionId: string | ReleaseTeleportLockOptions,
    maybeOptions?: Omit<ReleaseTeleportLockOptions, "sessionId">
  ): Promise<import("../protocol.js").TeleportReleaseResult>;
}

declare module "#protocol/hooks-schema" {
  export const HOOK_LIFECYCLE_EVENTS: readonly import("../protocol.js").HookLifecycleEventId[];
  export const HOOK_FAILURE_POLICIES: readonly import("../protocol.js").HookFailurePolicyId[];
  export const HOOK_RULE_SCOPES: readonly import("../protocol.js").HookRuleScope[];
  export const HOOK_EXECUTION_STATUSES: readonly import("../protocol.js").HookExecutionStatus[];
  export const HOOKS_CONFIG_SCHEMA_VERSION: 1;
  export const MIN_HOOK_TIMEOUT_MS: number;
  export const MAX_HOOK_TIMEOUT_MS: number;
  export const DEFAULT_HOOK_TIMEOUT_MS: number;
  export const MAX_HOOK_RULES: number;
  export const DEFAULT_HOOK_MAX_LOG_ENTRIES: number;
  export const DEFAULT_HOOK_MAX_OUTPUT_BYTES: number;
  export const DEFAULT_HOOKS_LOG_REL_PATH: string;
  export const HOOK_ALLOWED_ROOT_KEYS: readonly string[];
  export const HOOK_ALLOWED_RULE_KEYS: readonly string[];
  export const SAFE_HOOK_RULE_ID_RE: RegExp;

  export function projectHooksConfigPath(cwd?: string): string;
  export function projectHooksWritePath(cwd?: string): string;
  export function globalHooksConfigPath(homeDir?: string): string;
  export function defaultHooksLogPath(cwd?: string): string;

  export function isValidHookLifecycleEvent(
    event: unknown
  ): event is import("../protocol.js").HookLifecycleEventId;

  export function isValidHookFailurePolicy(
    policy: unknown
  ): policy is import("../protocol.js").HookFailurePolicyId;

  export function isValidHookRuleScope(
    scope: unknown
  ): scope is import("../protocol.js").HookRuleScope;

  export function isValidHookExecutionStatus(
    status: unknown
  ): status is import("../protocol.js").HookExecutionStatus;

  export function clampHookTimeout(rawTimeoutMs: unknown): number;
  export function isValidHookMatcher(rawMatcher: unknown): boolean;
  export function matchHookPattern(matcher: string, target: string): boolean;
  export function resolveHookEventTarget(
    event: string,
    context?: Record<string, unknown>
  ): string;

  export function validateHooksConfig(
    rawConfig: unknown,
    options?: {
      throwOnError?: boolean;
      source?: string;
      defaultScope?: import("../protocol.js").HookRuleScope;
      locale?: "zh" | "en";
    }
  ): {
    ok: boolean;
    valid: boolean;
    errors: string[];
    config: {
      version: number;
      hooks: import("../protocol.js").HookRuleRecord[];
    } | null;
  };

  export function normalizeHookExecutionLogRecord(
    rawRecord: unknown
  ): import("../protocol.js").HookExecutionLogRecord | null;
}

declare module "#protocol/pr-core" {
  export const DEFAULT_AUTOFIX_MAX_ROUNDS: number;
  export const MIN_AUTOFIX_ROUNDS: number;
  export const MAX_AUTOFIX_ROUNDS: number;
  export const DEFAULT_AUTOFIX_MAX_COST_USD: number;
  export const MAX_AUTOFIX_COST_USD: number;
  export const PR_VIEW_JSON_FIELDS: string;
  export const REVIEW_THREADS_GRAPHQL: string;

  export interface PrFailedCheckDiagnostic {
    name: string;
    workflowName?: string;
    conclusion?: string;
    detailsUrl?: string;
    runId?: string;
    logExcerpt?: string;
  }

  export interface PrUnresolvedReviewDiagnostic {
    author: string;
    state: string;
    path?: string;
    line?: number;
    body: string;
  }

  export interface PrCostBrakeState {
    enabled: boolean;
    maxCostUsd: number;
    spentUsd: number;
    remainingUsd: number;
    triggered: boolean;
  }

  export function validatePrNumber(prNumber: unknown): number;
  export function validateBranchName(branch: unknown): string;
  export function validateMergeMethod(method: unknown): "squash" | "merge" | "rebase";
  export function validateRunId(runId: unknown): string | undefined;
  export function clampAutofixRounds(maxRounds: unknown): number;
  export function normalizeExecOutput(output: unknown): { stdout: string; stderr: string };
  export function isGhMissingError(err: unknown): boolean;
  export function isNoPrError(err: unknown): boolean;
  export function isGhAuthError(err: unknown): boolean;
  export function extractRunIdFromUrl(detailsUrl: unknown): string | undefined;

  export function createUnavailablePrSnapshot(options?: {
    ghAvailable?: boolean;
    branch?: string;
    reason?: string;
  }): import("../protocol.js").PrStatusSnapshot;

  export function parsePrStatusSnapshot(
    rawInput: unknown,
    options?: { ghAvailable?: boolean; branch?: string; reason?: string }
  ): import("../protocol.js").PrStatusSnapshot;

  export function truncateTailLines(text: unknown, maxLines: number, maxChars: number): string;

  export function collectRawReviewsAndComments(
    rawPr: Record<string, unknown> | null | undefined
  ): PrUnresolvedReviewDiagnostic[];

  export function buildSafeWorktreeBranch(
    prNumber: number,
    headBranch: string,
    explicitBranch?: string
  ): string;

  export function resolveCostBrakeState(options?: {
    maxCostUsd?: number;
    spentUsd?: number;
    costBrake?: { enabled?: boolean; maxCostUsd?: number; maxSessionCostUsd?: number; spentUsd?: number };
  }): PrCostBrakeState;

  export function buildAutofixPlanPayload(params: {
    snapshot: import("../protocol.js").PrStatusSnapshot;
    worktreeBranch: string;
    worktreePath: string;
    maxRounds: number;
    currentRound: number;
    costBrake: PrCostBrakeState;
    failedChecks?: PrFailedCheckDiagnostic[];
    unresolvedReviews?: PrUnresolvedReviewDiagnostic[];
    blocked?: boolean;
    blockReason?: string;
  }): import("../protocol.js").PrAutofixResult;

  export function evaluateAutoMergeGate(options?: {
    pr?: unknown;
    equaxisGatePassed?: boolean;
    userAutoMergeEnabled?: boolean;
  }): {
    allowed: boolean;
    reasons: string[];
    gate: import("../protocol.js").PrAutoMergeGateCheck;
    pr: import("../protocol.js").PrStatusSnapshot;
  };
}

declare module "#protocol/ssh-core" {
  export const DEFAULT_EQUAXIS_PACKAGE: string;
  export const DEFAULT_MIN_NODE_MAJOR: number;
  export const STRICT_TUNNEL_LOCAL_HOST: string;
  export const STRICT_TUNNEL_REMOTE_HOST: string;
  export const REMOTE_WORKSPACE_CHANNELS: readonly string[];
  export const DEFAULT_REMOTE_TUNNEL_SPECS: readonly Readonly<{
    channel: string;
    label: string;
    localPort: number;
    remotePort: number;
  }>[];

  export interface SshConfigHostEntry {
    alias: string;
    hostName?: string;
    user?: string;
    port?: number;
    identityFile?: string;
  }

  export interface ValidatedSshTarget {
    host: string;
    user?: string;
    port?: number;
    identityFile?: string;
    connectTimeoutSec?: number;
    strictHostKeyChecking?: string;
    controlPersistSec?: number;
    remoteCwd?: string;
  }

  export function sanitizeSshRedacted<T>(value: T): T;
  export function parseSshConfigContent(content: unknown): SshConfigHostEntry[];
  export function validateSshTarget(sshConfig: unknown): ValidatedSshTarget;
  export function shellQuotePosix(value: unknown): string;
  export function validateSshHostAlias(rawHost: unknown): string;
  export function splitSshUserAndHost(validatedHost: string): { user?: string; host: string };
  export function validateRemoteWorkspacePath(rawPath: unknown): string;
  export function validateNpmPackageSpec(rawPackage?: unknown): string;
  export function validateTcpPort(rawPort: unknown, label?: string): number;
  export function validateLoopbackTunnelBindHost(rawBindHost: unknown, label?: string): string;
  export function validateTunnelChannel(rawChannel: unknown): string;
  export function validateSshConfigPath(rawPath?: unknown): string | undefined;

  export function validateSshConnectionOptions(options: {
    host?: unknown;
    user?: unknown;
    port?: unknown;
    identityFile?: unknown;
    sshConfigPath?: unknown;
    connectTimeoutSec?: number;
    strictHostKeyChecking?: string;
  }): { validatedAlias: string; sshTarget: ValidatedSshTarget; sshConfigPath?: string };

  export function buildSshTunnelArgs(
    options?: Record<string, unknown>,
    config?: { defaultConnectTimeoutSec?: number }
  ): {
    validatedAlias: string;
    sshTarget: ValidatedSshTarget;
    sshConfigPath?: string;
    channel: string;
    localHost: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
    forwardSpec: string;
    args: string[];
  };

  export function buildRecommendedTunnelMappings(options?: {
    host?: unknown;
    user?: unknown;
    port?: unknown;
    sshConfigPath?: unknown;
    ports?: Record<string, { localPort?: number; remotePort?: number; localHost?: string; bindHost?: string; remoteHost?: string }>;
  }): Array<{
    channel: string;
    label: string;
    localHost: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
    forwardSpec: string;
    localEndpoint: string;
    sshArgs: string[];
  }>;

  export function formatSshCommandLine(command: string, args?: string[]): string;
}

declare module "#protocol/secrets" {
  export const SENSITIVE_KEY_RE: RegExp;
  export const NON_SECRET_TOKEN_COUNT_KEY_RE: RegExp;
  export const STRUCTURAL_METADATA_KEYS: ReadonlySet<string>;

  export function redactSecretText(
    text: unknown,
    options?: { mode?: "full" | "preview" | "disabled"; structuralKey?: boolean }
  ): string;

  export function containsSecretText(
    text: unknown,
    options?: { structuralKey?: boolean }
  ): boolean;
}

declare module "#protocol/path-safety" {
  export function isSameOrInside(rootDir: string, targetPath: string): boolean;
  export function assertSafePathSegments(
    rawPath: string,
    options?: {
      allowEmpty?: boolean;
      allowAbsolute?: boolean;
      allowDrivePrefix?: boolean;
      rejectUnc?: boolean;
      rejectTraversal?: boolean;
    }
  ): string[];
  export function resolveSafeRealPath(
    targetAbs: string,
    rootAbs: string,
    options?: { maxSymlinkDepth?: number }
  ): string;
  export function assertPathInsideBase(
    targetPath: string,
    rootDir: string,
    options?: {
      allowEmpty?: boolean;
      allowAbsolute?: boolean;
      allowDrivePrefix?: boolean;
      rejectUnc?: boolean;
      rejectTraversal?: boolean;
      maxSymlinkDepth?: number;
      rootRelPath?: string;
    }
  ): {
    root: string;
    absPath: string;
    realPath: string;
    relPath: string;
  };
}

declare module "#protocol/schedule-spec" {
  export const EVERY_INTERVAL_RE: RegExp;
  export interface ParsedCron {
      minutes: Set<number>;
      hours: Set<number>;
      daysOfMonth: Set<number>;
      months: Set<number>;
      daysOfWeek: Set<number>;
      domWildcard: boolean;
      dowWildcard: boolean;
  }
  /**
   * 解析 `every <N>s|m|h` 间隔表达式为毫秒数；不匹配或非正整数时返回 null。
   */
  export function parseEveryIntervalMs(schedule: string): number | null;
  /**
   * 解析标准 5 段 Cron 表达式（分 时 日 月 周，支持 `*`、`*\/n`、`a-b`、`a,b` 与周日 `0`/`7` 等价）。
   */
  export function parseCronExpression(expr: string): ParsedCron | null;
  /**
   * 校验定时任务表达式（支持标准 5 段式 Cron 或 `every <N>s|m|h` 间隔）。
   */
  export function isValidScheduleExpression(expr: string): boolean;
  export function validateScheduleExpression(expr: string): {
      ok: true;
  } | {
      ok: false;
      error: string;
  };
  /**
   * 判断定时任务在当前时刻是否到期（支持 5 段 Cron 与 `every <N>s|m|h`）。
   */
  export function isScheduleDue(schedule: string, now?: Date, lastRunAt?: string): boolean;
  /**
   * 计算定时任务下一次预计触发时间的 ISO 字符串。
   */
  export function computeNextRunAt(schedule: string, now?: Date, lastRunAt?: string): string | null;
}
declare module "#protocol/file-lease" {
  export function acquireFileLease(file:string, options?:{ staleTtlMs?: number }): (()=>void) | null;
  export function withFileLease<T>(file:string, fn:()=>Promise<T>, timeoutMs?:number, options?:{ staleTtlMs?: number }): Promise<T>;
  export function withFileLeaseSync<T>(file:string, fn:()=>T, options?:{ timeoutMs?: number; staleTtlMs?: number }): T;
}
declare module "#protocol/equaxis-paths" {
  export function expandLeadingTilde(rawPath: string | undefined | null, homeDir: string): string;
  export function resolveUserHomeDir(homeDir?: string, env?: NodeJS.ProcessEnv, platform?: string): string;
  export function resolveExplicitAgentDir(env?: NodeJS.ProcessEnv, homeDir?: string, platform?: string): string;
  export function resolveEquaxisHomeDir(homeDir?: string, env?: NodeJS.ProcessEnv, platform?: string): string;
  export function resolveEquaxisAgentDir(homeDir?: string, env?: NodeJS.ProcessEnv, platform?: string): string;
  export function resolvePersonalHomeDir(homeDir?: string, env?: NodeJS.ProcessEnv, platform?: string): string;
  export function resolvePersonalWorkspaceDir(homeDir?: string, env?: NodeJS.ProcessEnv, platform?: string): string;
  export function isPersonalWorkspace(
    targetPath: string | undefined | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv; platform?: string }
  ): boolean;
}
declare module "#sandbox/spawn-managed" {
  export function spawnManaged(
    command: string,
    args?: readonly string[],
    options?: Record<string, unknown>
  ): import("node:child_process").ChildProcess;
}
