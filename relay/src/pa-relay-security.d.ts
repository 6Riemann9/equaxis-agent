declare module "*pa-relay-security.mjs" {
  export const PA_PAIR_TTL_MS: number;
  export const PA_MAX_PAIR_ATTEMPTS: number;
  export const PA_APPROVAL_TTL_MS: number;
  export const PA_MAX_JSON_BODY_BYTES: number;
  export const PA_MAX_OFFLINE_QUEUE_PER_NODE: number;
  export const PA_MAX_OFFLINE_QUEUE_GLOBAL: number;
  export const PA_MAX_CMD_ID_LEN: number;
  export const PA_SAFE_NODE_ID_RE: RegExp;
  export const PA_DEVICE_ROLES: readonly ("node" | "client" | "desktop")[];
  export const PA_RELAY_CAPABILITIES: readonly string[];
  export const PA_SECURITY_HEADERS: Readonly<Record<string, string>>;

  export interface PaAuthSubject {
    ok?: boolean;
    kind?: "master" | "device" | string;
    deviceId?: string | null;
    device?: { role?: string } | null;
  }

  export interface NormalizedPairClaimInput {
    deviceId: string;
    deviceName: string;
    role: "node" | "client" | "desktop";
    platform: string;
    publicKey: string | null;
    pairId: string;
    pairCode: string;
  }

  export type NormalizePairClaimResult =
    | { ok: true; value: NormalizedPairClaimInput }
    | { ok: false; statusCode: 400; error: string };

  export interface ClientWsAuthResult {
    ok: boolean;
    statusCode: 200 | 401 | 403;
    error: string;
  }

  export interface NodeWsAuthResult {
    ok: boolean;
    statusCode: 200 | 400 | 401 | 403;
    error: string;
    nodeId: string;
  }

  export interface NormalizedPaProject {
    name: string;
    path: string;
  }

  export interface NormalizedPaNodeSnapshot {
    type: "node_snapshot";
    nodeId: string;
    runningCount: number;
    pendingApprovalCount: number;
    warmPool: {
      ready: boolean;
      warming: boolean;
      hits: number;
      misses: number;
      cwd: string | null;
      warmDurationMs: number | null;
    };
    sessions: Array<Record<string, unknown>>;
    pendingApprovals: Array<Record<string, unknown>>;
    updatedAt: string;
  }

  export interface PairClaimRateLimiter {
    isLocked(deviceId: string, nowMs?: number): boolean;
    recordFailure(
      deviceId: string,
      nowMs?: number
    ): { locked: boolean; attempts: number; statusCode: 401 | 429; error: "invalid_pair_code" | "pair_locked" };
    reset(deviceId: string): void;
    prune(nowMs?: number): void;
    size(): number;
  }

  export function isSafePaNodeId(value: unknown): value is string;
  export function toPublicPaRelayError(err: unknown, fallback?: string): string;
  export function canActAsPaNodeRole(role: unknown): boolean;
  export function canManagePaFleet(auth: PaAuthSubject | null | undefined): boolean;
  export function validateClientWsAuthorization(
    auth: PaAuthSubject | null | undefined
  ): ClientWsAuthResult;
  export function validateNodeWsAuthorization(
    auth: PaAuthSubject | null | undefined,
    rawNodeId: unknown
  ): NodeWsAuthResult;
  export function normalizePaCmdId(
    rawCmdId: unknown,
    options?: { prefix?: string; randomSuffix?: string }
  ): string;
  export function normalizePaProjects(rawProjects: unknown): NormalizedPaProject[];
  export function normalizePaNodeSnapshot(
    raw?: unknown,
    fallbackNodeId?: string
  ): NormalizedPaNodeSnapshot;
  export function normalizePairClaimInput(raw: unknown): NormalizePairClaimResult;
  export function createPairClaimRateLimiter(options?: {
    maxAttempts?: number;
    windowMs?: number;
    maxEntries?: number;
  }): PairClaimRateLimiter;
}
