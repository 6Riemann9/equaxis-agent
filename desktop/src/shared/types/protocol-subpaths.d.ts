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
