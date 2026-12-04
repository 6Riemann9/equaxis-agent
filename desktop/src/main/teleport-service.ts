import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  TeleportLockState,
  TeleportReleaseResult,
  TeleportSessionInput,
  TeleportSessionResult,
  TeleportTarget
} from "../shared/protocol.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";

/** 支持接力的目标端列表 */
export const TELEPORT_TARGETS: readonly TeleportTarget[] = [
  "cli",
  "companion",
  "pwa",
  "desktop"
] as const;
const TELEPORT_TARGET_SET = new Set<string>(TELEPORT_TARGETS);

/** 默认租约时长（5 分钟） */
export const DEFAULT_TELEPORT_LEASE_MS = 5 * 60 * 1000;
/** 最大租约时长（7 天） */
export const MAX_TELEPORT_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_VALID_PID = 2_147_483_647;
const TX_LOCK_STALE_MS = 5_000;
const TX_LOCK_WAIT_TIMEOUT_MS = 2_000;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const SAFE_CLI_ARG_RE = /^[A-Za-z0-9_./\\:-]+$/;
const EQ_TOKEN_RE = /\beqc1_[A-Za-z0-9_-]{8,}\b/g;

// 打包态脱离根仓时的自包含脱敏兜底规则（与 packages/protocol/teleport.mjs 保持同步）
const FALLBACK_SECRET_RULES: ReadonlyArray<{
  pattern: RegExp;
  replace: (match: string, ...captures: string[]) => string | null;
}> = [
  {
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
    replace: (_match, prefix, secret) =>
      String(secret).includes("[REDACTED") ? null : `${prefix}[REDACTED]@`
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
    replace: (_match, prefix, token) =>
      String(token).includes("[REDACTED") ? null : `${prefix}[REDACTED]`
  },
  {
    pattern:
      /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
    replace: (_match, keyName, sep, quote, val) =>
      String(val).includes("[REDACTED") ? null : `${keyName}${sep}${quote}[REDACTED]${quote}`
  }
];

const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const inProcessQueues = new Map<string, Promise<unknown>>();

const TELEPORT_PROTOCOL_REL = ["packages", "protocol", "teleport.mjs"] as const;

interface TeleportProtocolModule {
  TELEPORT_PROTOCOL_VERSION?: number;
  TELEPORT_TARGETS?: readonly TeleportTarget[];
  TELEPORT_ERROR_CODES?: Record<string, string>;
  DEFAULT_TELEPORT_LEASE_MS?: number;
  MAX_TELEPORT_LEASE_MS?: number;
  resolveDefaultTeleportStateDir?: (homeDir?: string, env?: NodeJS.ProcessEnv) => string;
  validateSessionId: (rawSessionId: unknown) => string;
  validateTeleportTarget: (rawTarget: unknown, label?: string) => TeleportTarget;
  validateExpectedSeq: (rawExpectedSeq: unknown) => number | undefined;
  scrubTeleportText: (rawText: unknown) => string;
  isPidAlive: (pid: number, opts?: { processKillImpl?: typeof process.kill }) => boolean;
  buildTeleportCommand: (inputOrSessionId: unknown, maybeOptions?: Record<string, unknown>) => string;
  buildCommandsForAllTargets?: (params: {
    sessionId: string;
    expectedSeq?: number;
    cwd?: string;
  }) => Record<TeleportTarget, string>;
  getSessionTeleportStatus: (
    inputOrSessionId: unknown,
    maybeOptions?: Record<string, unknown>
  ) => Promise<TeleportLockState>;
  acquireSessionTeleportLock: (options: Record<string, unknown>) => Promise<{
    ok: true;
    acquired: true;
    renewed: boolean;
    staleRecovered: boolean;
    seq: number;
    lock: TeleportLockState;
  }>;
  transferSessionTeleport: (
    options: Record<string, unknown>
  ) => Promise<TeleportSessionResult & { to?: TeleportTarget; previousSeq?: number }>;
  releaseSessionTeleportLock: (
    inputOrSessionId: unknown,
    maybeOptions?: Record<string, unknown>
  ) => Promise<TeleportReleaseResult>;
}

const teleportProtocolCache = new Map<string, TeleportProtocolModule>();

function resolveEffectiveTeleportRepoRoot(explicitRepoRoot?: string): string | null {
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }
  const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
  if (envRoot) {
    // 显式指定 EQUAXIS_REPO_ROOT 但路径不存在时，禁止回退向上爬找源码仓，确保打包态兜底可测可用
    const resolved = path.resolve(envRoot);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const resolved = resolveRepoRoot();
  return resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
}

function resolveTeleportProtocolFilePath(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  const repoRoot = resolveEffectiveTeleportRepoRoot(explicitRepoRoot);
  if (!repoRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(repoRoot, ...TELEPORT_PROTOCOL_REL);
  if (!fs.existsSync(modulePath)) {
    return { repoRoot, modulePath: null };
  }
  return { repoRoot, modulePath };
}

function isValidTeleportProtocolModule(
  mod: Partial<TeleportProtocolModule> | null | undefined
): mod is TeleportProtocolModule {
  return Boolean(
    mod &&
      typeof mod.validateSessionId === "function" &&
      typeof mod.validateTeleportTarget === "function" &&
      typeof mod.validateExpectedSeq === "function" &&
      typeof mod.scrubTeleportText === "function" &&
      typeof mod.buildTeleportCommand === "function" &&
      typeof mod.getSessionTeleportStatus === "function" &&
      typeof mod.acquireSessionTeleportLock === "function" &&
      typeof mod.transferSessionTeleport === "function" &&
      typeof mod.releaseSessionTeleportLock === "function"
  );
}

function tryLoadTeleportProtocolSync(explicitRepoRoot?: string): TeleportProtocolModule | null {
  const { repoRoot, modulePath } = resolveTeleportProtocolFilePath(explicitRepoRoot);
  if (!repoRoot || !modulePath) {
    return null;
  }
  const cached = teleportProtocolCache.get(repoRoot);
  if (cached) {
    return cached;
  }
  try {
    const baseUrl =
      typeof import.meta?.url === "string" && import.meta.url
        ? import.meta.url
        : pathToFileURL(process.argv[1] || process.cwd()).href;
    const req = createRequire(baseUrl);
    const loaded = req(modulePath) as Partial<TeleportProtocolModule> | null;
    if (isValidTeleportProtocolModule(loaded)) {
      teleportProtocolCache.set(repoRoot, loaded);
      return loaded;
    }
  } catch {
    // 脱离根仓或运行环境不支持同步加载 ESM 时静默回退到本地兜底
  }
  return null;
}

async function loadTeleportProtocol(explicitRepoRoot?: string): Promise<TeleportProtocolModule | null> {
  const { repoRoot, modulePath } = resolveTeleportProtocolFilePath(explicitRepoRoot);
  if (!repoRoot || !modulePath) {
    return null;
  }
  const cached = teleportProtocolCache.get(repoRoot);
  if (cached) {
    return cached;
  }
  try {
    const loaded = await importRepoModule<Partial<TeleportProtocolModule>>(
      "packages/protocol/teleport.mjs",
      repoRoot
    );
    if (isValidTeleportProtocolModule(loaded)) {
      teleportProtocolCache.set(repoRoot, loaded);
      return loaded;
    }
  } catch {
    // 打包态缺失根仓模块时安全回退离线兜底
  }
  return null;
}

/**
 * 异步预热 `#protocol/teleport` 单一事实源模块并写入桌面主进程缓存。
 * 脱离根仓打包态且无法加载时返回 `false`，由本地兜底逻辑无缝接管。
 */
export async function preloadTeleportProtocol(repoRoot?: string): Promise<boolean> {
  return (await loadTeleportProtocol(repoRoot)) !== null;
}

/**
 * 只读检查当前有效工作区是否已命中并缓存 `#protocol/teleport` 协议模块。
 */
export function isTeleportProtocolLoaded(repoRoot?: string): boolean {
  const { repoRoot: effectiveRoot, modulePath } = resolveTeleportProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  return teleportProtocolCache.has(effectiveRoot);
}

/**
 * 返回当前 Teleport 服务命中的协议来源标识（`"#protocol/teleport"` 或 `"fallback"`）。
 */
export function getTeleportProtocolSource(repoRoot?: string): "#protocol/teleport" | "fallback" {
  return isTeleportProtocolLoaded(repoRoot) ? "#protocol/teleport" : "fallback";
}

/**
 * 返回 Teleport 协议单一事实源诊断详情，便于互操作与打包态测试校验。
 */
export function getTeleportProtocolDiagnostics(repoRoot?: string): {
  loaded: boolean;
  source: "#protocol/teleport" | "fallback";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveTeleportProtocolFilePath(repoRoot);
  const loaded = Boolean(effectiveRoot && modulePath && teleportProtocolCache.has(effectiveRoot));
  return {
    loaded,
    source: loaded ? "#protocol/teleport" : "fallback",
    repoRoot: effectiveRoot,
    modulePath
  };
}

export class TeleportServiceError extends Error {
  readonly code: string;
  readonly expectedSeq?: number;
  readonly actualSeq?: number;
  readonly lock?: TeleportLockState;

  constructor(
    code: string,
    message: string,
    details: { expectedSeq?: number; actualSeq?: number; lock?: TeleportLockState } = {}
  ) {
    super(message);
    this.name = "TeleportServiceError";
    this.code = code;
    this.expectedSeq = details.expectedSeq;
    this.actualSeq = details.actualSeq;
    this.lock = details.lock;
  }
}

/**
 * 将协议层抛出的 `TeleportError` 映射为桌面端统一的 `TeleportServiceError`，
 * 完整保留 `code`、`expectedSeq`、`actualSeq` 与 `lock` 现场信息。
 */
function mapTeleportError(error: unknown): Error {
  if (error instanceof TeleportServiceError) {
    return error;
  }
  if (error && typeof error === "object") {
    const rec = error as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      expectedSeq?: unknown;
      actualSeq?: unknown;
      lock?: unknown;
      state?: unknown;
    };
    const isProtocolErr =
      rec.name === "TeleportError" ||
      (typeof rec.code === "string" && rec.code.startsWith("TELEPORT_"));
    if (isProtocolErr) {
      const lockValue = (rec.lock ?? rec.state) as TeleportLockState | undefined;
      return new TeleportServiceError(
        typeof rec.code === "string" ? rec.code : "TELEPORT_INTERNAL_ERROR",
        typeof rec.message === "string" ? rec.message : String(error),
        {
          ...(typeof rec.expectedSeq === "number" ? { expectedSeq: rec.expectedSeq } : {}),
          ...(typeof rec.actualSeq === "number" ? { actualSeq: rec.actualSeq } : {}),
          ...(lockValue !== undefined ? { lock: lockValue } : {})
        }
      );
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

export interface TeleportServiceOptions {
  stateDir?: string;
  leaseMs?: number;
  now?: () => number;
  isPidAliveImpl?: (pid: number) => boolean;
  repoRoot?: string;
}

interface RawLockRecord {
  version: number;
  sessionId: string;
  holder: TeleportTarget;
  holderId: string;
  pid: number | null;
  hostname?: string;
  cwd?: string;
  sessionFile?: string;
  note?: string;
  seq: number;
  leaseMs: number;
  acquiredAt: string;
  updatedAt: string;
  expiresAt: string;
}

interface RawStateRecord {
  version: number;
  sessionId: string;
  seq: number;
  lastTarget: TeleportTarget | null;
  lastHolderId?: string | null;
  cwd?: string;
  sessionFile?: string;
  updatedAt: string;
  releasedAt: string | null;
}

interface JsonReadResult<T> {
  exists: boolean;
  corrupt: boolean;
  data: T | null;
}

function pauseSyncMs(ms: number): void {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // 环境禁用 SharedArrayBuffer 时跳过阻塞等待
  }
}

function pauseAsyncMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withInProcessMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  inProcessQueues.set(key, next);
  const cleanup = () => {
    if (inProcessQueues.get(key) === next) {
      inProcessQueues.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

function runWithFsRetry<T>(fn: () => T, maxAttempts = 5, delayMs = 8): T | null {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      if (!WINDOWS_RETRY_CODES.has(error?.code) || attempt === maxAttempts) {
        lastError = error;
        break;
      }
      pauseSyncMs(delayMs * attempt);
    }
  }
  throw lastError;
}

function stripWinExtendedPrefix(p: string): string {
  const str = String(p ?? "");
  if (str.startsWith("\\\\?\\UNC\\") || str.startsWith("\\\\?\\unc\\")) {
    return `\\\\${str.slice(8)}`;
  }
  if (str.startsWith("\\\\?\\")) {
    return str.slice(4);
  }
  return str;
}

function isSameOrInsideDir(rootDir: string, targetPath: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(stripWinExtendedPrefix(p));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(norm(rootDir), norm(targetPath));
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !path.isAbsolute(rel))
  );
}

/**
 * 解析会话接力锁默认目录（`~/.equaxis/teleport`）。
 */
export function resolveDefaultTeleportStateDir(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const proto = tryLoadTeleportProtocolSync();
  if (proto && typeof proto.resolveDefaultTeleportStateDir === "function") {
    return proto.resolveDefaultTeleportStateDir(homeDir, env);
  }
  const override = typeof env?.EQUAXIS_TELEPORT_DIR === "string" ? env.EQUAXIS_TELEPORT_DIR.trim() : "";
  if (override) return path.resolve(override);
  return path.join(path.resolve(String(homeDir || os.homedir())), ".equaxis", "teleport");
}

function validateTeleportSessionIdFallback(rawSessionId: unknown): string {
  if (typeof rawSessionId !== "string") {
    throw new TeleportServiceError("TELEPORT_INVALID_INPUT", "sessionId 必须是非空字符串");
  }
  if (!rawSessionId || rawSessionId !== rawSessionId.trim()) {
    throw new TeleportServiceError("TELEPORT_INVALID_INPUT", "sessionId 不能为空或包含首尾空白字符");
  }
  if (
    rawSessionId.includes("\0") ||
    rawSessionId.includes("..") ||
    rawSessionId.includes("/") ||
    rawSessionId.includes("\\") ||
    rawSessionId.startsWith("-") ||
    rawSessionId.startsWith(".") ||
    rawSessionId.endsWith(".") ||
    /[\s\u0000-\u001f\u007f:*?"<>|$`;&#]/.test(rawSessionId) ||
    WINDOWS_RESERVED_DEVICE_RE.test(rawSessionId) ||
    !SAFE_SESSION_ID_RE.test(rawSessionId)
  ) {
    throw new TeleportServiceError(
      "TELEPORT_INVALID_INPUT",
      `非法的 sessionId 格式（禁止路径穿越与特殊字符）: ${JSON.stringify(rawSessionId)}`
    );
  }
  return rawSessionId;
}

/**
 * 强校验 sessionId 合法性，防止路径穿越、空字节与命令行参数注入。
 */
export function validateTeleportSessionId(rawSessionId: unknown): string {
  const proto = tryLoadTeleportProtocolSync();
  if (proto) {
    try {
      return proto.validateSessionId(rawSessionId);
    } catch (error) {
      throw mapTeleportError(error);
    }
  }
  return validateTeleportSessionIdFallback(rawSessionId);
}

function validateTeleportTargetFallback(rawTarget: unknown, label: string = "target"): TeleportTarget {
  if (typeof rawTarget !== "string" || !TELEPORT_TARGET_SET.has(rawTarget)) {
    throw new TeleportServiceError(
      "TELEPORT_INVALID_INPUT",
      `非法的 ${label} "${String(rawTarget)}"（仅支持 cli | companion | pwa | desktop）`
    );
  }
  return rawTarget as TeleportTarget;
}

export function validateTeleportTarget(rawTarget: unknown, label: string = "target"): TeleportTarget {
  const proto = tryLoadTeleportProtocolSync();
  if (proto) {
    try {
      return proto.validateTeleportTarget(rawTarget, label);
    } catch (error) {
      throw mapTeleportError(error);
    }
  }
  return validateTeleportTargetFallback(rawTarget, label);
}

function validateTeleportExpectedSeqFallback(rawExpectedSeq: unknown): number | undefined {
  if (rawExpectedSeq === undefined || rawExpectedSeq === null) {
    return undefined;
  }
  if (
    typeof rawExpectedSeq !== "number" ||
    !Number.isInteger(rawExpectedSeq) ||
    rawExpectedSeq < 0
  ) {
    throw new TeleportServiceError(
      "TELEPORT_INVALID_INPUT",
      `非法的 expectedSeq "${String(rawExpectedSeq)}"（必须为非负整数）`
    );
  }
  return rawExpectedSeq;
}

export function validateTeleportExpectedSeq(rawExpectedSeq: unknown): number | undefined {
  const proto = tryLoadTeleportProtocolSync();
  if (proto) {
    try {
      return proto.validateExpectedSeq(rawExpectedSeq);
    } catch (error) {
      throw mapTeleportError(error);
    }
  }
  return validateTeleportExpectedSeqFallback(rawExpectedSeq);
}

function normalizeLeaseMs(rawLeaseMs: unknown, defaultLeaseMs: number): number {
  if (rawLeaseMs === undefined || rawLeaseMs === null) {
    return defaultLeaseMs;
  }
  if (
    typeof rawLeaseMs !== "number" ||
    !Number.isFinite(rawLeaseMs) ||
    rawLeaseMs < 1 ||
    rawLeaseMs > MAX_TELEPORT_LEASE_MS
  ) {
    throw new TeleportServiceError(
      "TELEPORT_INVALID_INPUT",
      `非法的 leaseMs "${String(rawLeaseMs)}"`
    );
  }
  return Math.floor(rawLeaseMs);
}

function scrubTeleportTextFallback(rawText: unknown): string {
  if (typeof rawText !== "string") return "";
  let out = rawText.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!out) return "";
  for (const rule of FALLBACK_SECRET_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    out = out.replace(re, (match, ...args) => {
      const captures =
        typeof args[args.length - 1] === "string" ? args.slice(0, -2) : args.slice(0, -3);
      const replaced = rule.replace(match, ...captures);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  return out.replace(EQ_TOKEN_RE, "[REDACTED]");
}

/**
 * 脱敏潜在明文凭据，杜绝密钥或 Token 落盘或出现在命令文本中。
 */
export function scrubTeleportText(rawText: unknown): string {
  const proto = tryLoadTeleportProtocolSync();
  if (proto) {
    return proto.scrubTeleportText(rawText);
  }
  return scrubTeleportTextFallback(rawText);
}

function sanitizeOptionalPathField(rawValue: unknown, label: string): string | undefined {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (typeof rawValue !== "string") {
    throw new TeleportServiceError("TELEPORT_INVALID_INPUT", `${label} 必须是字符串`);
  }
  if (rawValue.includes("\0") || rawValue.includes("\r") || rawValue.includes("\n")) {
    throw new TeleportServiceError("TELEPORT_INVALID_INPUT", `${label} 包含非法控制字符`);
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (scrubTeleportText(trimmed) !== trimmed) {
    throw new TeleportServiceError("TELEPORT_INVALID_INPUT", `${label} 疑似包含明文凭据，已拒绝写入`);
  }
  return trimmed.slice(0, 1024);
}

function sanitizeOptionalIdentifier(rawValue: unknown, maxLen: number = 128): string | undefined {
  if (typeof rawValue !== "string") return undefined;
  const scrubbed = scrubTeleportText(rawValue);
  return scrubbed ? scrubbed.slice(0, maxLen) : undefined;
}

function isPidAliveFallback(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_PID) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

export function isPidAlive(pid: number): boolean {
  const proto = tryLoadTeleportProtocolSync();
  if (proto && typeof proto.isPidAlive === "function") {
    return proto.isPidAlive(pid);
  }
  return isPidAliveFallback(pid);
}

function quoteCliArg(value: string): string {
  if (SAFE_CLI_ARG_RE.test(value)) {
    return value;
  }
  return `"${value.replace(/(["$`\\])/g, "\\$1")}"`;
}

function buildTeleportCommandFallback(options: {
  sessionId: string;
  to?: TeleportTarget;
  target?: TeleportTarget;
  expectedSeq?: number;
  cwd?: string;
}): string {
  const sessionId = validateTeleportSessionIdFallback(options.sessionId);
  const target = validateTeleportTargetFallback(options.to ?? options.target ?? "cli", "to");
  const expectedSeq = validateTeleportExpectedSeqFallback(options.expectedSeq);
  const cwd = sanitizeOptionalPathField(options.cwd, "cwd");

  const parts = ["equaxis", "teleport", sessionId, "--to", target];
  if (expectedSeq !== undefined) {
    parts.push("--expected-seq", String(expectedSeq));
  }
  if (cwd) {
    parts.push("--cwd", quoteCliArg(cwd));
  }
  return parts.join(" ");
}

/**
 * 构建跨端无缝接力 CLI 命令文本。
 */
export function buildTeleportCommand(options: {
  sessionId: string;
  to?: TeleportTarget;
  target?: TeleportTarget;
  expectedSeq?: number;
  cwd?: string;
}): string {
  const proto = tryLoadTeleportProtocolSync();
  if (proto) {
    try {
      return proto.buildTeleportCommand(options);
    } catch (error) {
      throw mapTeleportError(error);
    }
  }
  return buildTeleportCommandFallback(options);
}

function buildCommandsForAllTargets(
  params: {
    sessionId: string;
    expectedSeq: number;
    cwd?: string;
  },
  proto?: TeleportProtocolModule | null
): Record<TeleportTarget, string> {
  if (proto && typeof proto.buildCommandsForAllTargets === "function") {
    try {
      return proto.buildCommandsForAllTargets(params);
    } catch (error) {
      throw mapTeleportError(error);
    }
  }
  const cmdFn = proto
    ? (target: TeleportTarget) => {
        try {
          return proto.buildTeleportCommand({ ...params, to: target });
        } catch (error) {
          throw mapTeleportError(error);
        }
      }
    : (target: TeleportTarget) => buildTeleportCommandFallback({ ...params, to: target });
  return {
    cli: cmdFn("cli"),
    companion: cmdFn("companion"),
    pwa: cmdFn("pwa"),
    desktop: cmdFn("desktop")
  };
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // 忽略受限父目录权限变更失败
    }
  }
}

function assertNotSymlink(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new TeleportServiceError(
        "TELEPORT_INVALID_INPUT",
        `拒绝操作符号链接锁/状态文件: ${filePath}`
      );
    }
  } catch (error: any) {
    if (error?.code === "ENOENT") return;
    if (error instanceof TeleportServiceError) throw error;
    throw error;
  }
}

function readJsonRecordSafe<T>(filePath: string): JsonReadResult<T> {
  assertNotSymlink(filePath);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, corrupt: true, data: null };
    }
    return { exists: true, corrupt: false, data: parsed as T };
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return { exists: false, corrupt: false, data: null };
    }
    if (error instanceof TeleportServiceError) throw error;
    return { exists: true, corrupt: true, data: null };
  }
}

function safeSeq(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizePidValue(rawPid: unknown): number | null {
  if (rawPid === null || rawPid === undefined) return null;
  if (
    typeof rawPid === "number" &&
    Number.isInteger(rawPid) &&
    rawPid > 0 &&
    rawPid <= MAX_VALID_PID
  ) {
    return rawPid;
  }
  return null;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  ensurePrivateDir(path.dirname(filePath));
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // 忽略权限同步失败
      }
    }
    runWithFsRetry(() => fs.renameSync(tmpPath, filePath));
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // 忽略权限同步失败
      }
    }
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 尽力清理临时文件
    }
    throw error;
  }
}

function writeExclusiveLockFile(lockFile: string, payloadData: RawLockRecord): void {
  ensurePrivateDir(path.dirname(lockFile));
  assertNotSymlink(lockFile);
  const content = `${JSON.stringify(payloadData, null, 2)}\n`;
  const fd = fs.openSync(lockFile, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(lockFile, 0o600);
    } catch {
      // 忽略权限同步失败
    }
  }
}

function removeFileIfExists(filePath: string): boolean {
  assertNotSymlink(filePath);
  try {
    runWithFsRetry(() => fs.unlinkSync(filePath));
    return true;
  } catch (error: any) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 桌面端会话接力与锁/seq 防双写服务：
 * 优先通过 `importRepoModule("packages/protocol/teleport.mjs")` 委托 `#protocol/teleport` 单一事实源，
 * 与 CLI `src/session-teleport.mjs` 共享完全一致的锁文件与单调 seq 并发协议；
 * 仅在打包态脱离根仓时启用内置安全离线兜底。
 */
export class TeleportService {
  readonly stateDir: string;
  private readonly defaultLeaseMs: number;
  private readonly nowImpl: () => number;
  private readonly isPidAliveImpl: (pid: number) => boolean;
  private readonly repoRoot?: string;

  constructor(options: TeleportServiceOptions = {}) {
    this.stateDir = path.resolve(options.stateDir || resolveDefaultTeleportStateDir());
    this.defaultLeaseMs = normalizeLeaseMs(options.leaseMs, DEFAULT_TELEPORT_LEASE_MS);
    this.nowImpl = options.now ?? Date.now;
    this.isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;
    this.repoRoot = options.repoRoot;
  }

  private resolvePaths(rawSessionId: unknown) {
    const sessionId = validateTeleportSessionIdFallback(rawSessionId);
    const lockFile = path.resolve(this.stateDir, `${sessionId}.lock`);
    const stateFile = path.resolve(this.stateDir, `${sessionId}.state.json`);
    const txLockFile = path.resolve(this.stateDir, `${sessionId}.tx.lock`);
    if (
      !isSameOrInsideDir(this.stateDir, lockFile) ||
      !isSameOrInsideDir(this.stateDir, stateFile) ||
      !isSameOrInsideDir(this.stateDir, txLockFile)
    ) {
      throw new TeleportServiceError("TELEPORT_INVALID_INPUT", `sessionId "${sessionId}" 路径越界`);
    }
    return { sessionId, lockFile, stateFile, txLockFile };
  }

  private inspectLiveness(lockRead: JsonReadResult<RawLockRecord>, nowMs: number): {
    active: boolean;
    stale: boolean;
    staleReason: "expired" | "dead_pid" | "corrupt" | null;
  } {
    if (!lockRead.exists) {
      return { active: false, stale: false, staleReason: null };
    }
    if (lockRead.corrupt || !lockRead.data) {
      return { active: false, stale: true, staleReason: "corrupt" };
    }
    const rec = lockRead.data;
    if (typeof rec.holder !== "string" || !TELEPORT_TARGET_SET.has(rec.holder)) {
      return { active: false, stale: true, staleReason: "corrupt" };
    }
    const expiresMs = typeof rec.expiresAt === "string" ? Date.parse(rec.expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return { active: false, stale: true, staleReason: "expired" };
    }
    const pid = normalizePidValue(rec.pid);
    if (pid !== null) {
      const sameHost = !rec.hostname || rec.hostname === os.hostname();
      if (sameHost && !this.isPidAliveImpl(pid)) {
        return { active: false, stale: true, staleReason: "dead_pid" };
      }
    }
    return { active: true, stale: false, staleReason: null };
  }

  private toPublicLockState(params: {
    sessionId: string;
    lockFile: string;
    lockRead: JsonReadResult<RawLockRecord>;
    stateRead: JsonReadResult<RawStateRecord>;
    liveness: {
      active: boolean;
      stale: boolean;
      staleReason: "expired" | "dead_pid" | "corrupt" | null;
    };
    staleRecovered?: boolean;
  }): TeleportLockState {
    const lockData = params.lockRead.data && !params.lockRead.corrupt ? params.lockRead.data : null;
    const stateData =
      params.stateRead.data && !params.stateRead.corrupt ? params.stateRead.data : null;
    const seq = Math.max(0, safeSeq(stateData?.seq), safeSeq(lockData?.seq));

    if (params.liveness.active && lockData) {
      return {
        sessionId: params.sessionId,
        locked: true,
        holder: lockData.holder,
        ...(lockData.holderId ? { holderId: lockData.holderId } : {}),
        pid: normalizePidValue(lockData.pid),
        ...(lockData.hostname ? { hostname: lockData.hostname } : {}),
        ...(lockData.cwd ? { cwd: lockData.cwd } : {}),
        ...(lockData.sessionFile ? { sessionFile: lockData.sessionFile } : {}),
        seq,
        leaseMs:
          typeof lockData.leaseMs === "number" && Number.isFinite(lockData.leaseMs)
            ? lockData.leaseMs
            : this.defaultLeaseMs,
        acquiredAt: typeof lockData.acquiredAt === "string" ? lockData.acquiredAt : null,
        updatedAt: typeof lockData.updatedAt === "string" ? lockData.updatedAt : null,
        expiresAt: typeof lockData.expiresAt === "string" ? lockData.expiresAt : null,
        stale: false,
        staleReason: null,
        staleRecovered: Boolean(params.staleRecovered),
        lockFile: params.lockFile
      };
    }

    return {
      sessionId: params.sessionId,
      locked: false,
      holder: null,
      ...(params.liveness.stale && lockData?.holder ? { previousHolder: lockData.holder } : {}),
      ...(stateData?.lastTarget ? { lastTarget: stateData.lastTarget } : {}),
      pid: null,
      ...(stateData?.cwd ? { cwd: stateData.cwd } : lockData?.cwd ? { cwd: lockData.cwd } : {}),
      ...(stateData?.sessionFile
        ? { sessionFile: stateData.sessionFile }
        : lockData?.sessionFile
          ? { sessionFile: lockData.sessionFile }
          : {}),
      seq,
      leaseMs: this.defaultLeaseMs,
      acquiredAt: null,
      updatedAt:
        typeof stateData?.updatedAt === "string"
          ? stateData.updatedAt
          : typeof lockData?.updatedAt === "string"
            ? lockData.updatedAt
            : null,
      expiresAt: null,
      stale: params.liveness.stale,
      staleReason: params.liveness.staleReason,
      staleRecovered: Boolean(params.staleRecovered),
      lockFile: params.lockFile
    };
  }

  private async acquireTxLock(txLockFile: string): Promise<() => void> {
    ensurePrivateDir(path.dirname(txLockFile));
    const deadline = this.nowImpl() + TX_LOCK_WAIT_TIMEOUT_MS;
    while (true) {
      assertNotSymlink(txLockFile);
      try {
        const fd = fs.openSync(txLockFile, "wx", 0o600);
        try {
          fs.writeFileSync(
            fd,
            JSON.stringify({ pid: process.pid, createdAt: this.nowImpl() }),
            "utf8"
          );
        } finally {
          fs.closeSync(fd);
        }
        return () => {
          try {
            fs.unlinkSync(txLockFile);
          } catch {
            // 尽力清理事务锁
          }
        };
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        let stale = false;
        try {
          const parsed = JSON.parse(fs.readFileSync(txLockFile, "utf8")) as {
            pid?: unknown;
            createdAt?: unknown;
          };
          const ageMs = this.nowImpl() - Number(parsed?.createdAt ?? 0);
          const pid = normalizePidValue(parsed?.pid);
          if (
            (pid !== null && !this.isPidAliveImpl(pid)) ||
            !Number.isFinite(ageMs) ||
            ageMs > TX_LOCK_STALE_MS
          ) {
            stale = true;
          }
        } catch {
          try {
            const st = fs.statSync(txLockFile);
            if (this.nowImpl() - st.mtimeMs > TX_LOCK_STALE_MS) stale = true;
          } catch {
            stale = false;
          }
        }
        if (stale) {
          try {
            fs.unlinkSync(txLockFile);
            continue;
          } catch {
            // 可能已被并发方清理
          }
        }
        if (this.nowImpl() >= deadline) {
          throw new TeleportServiceError(
            "TELEPORT_LOCK_BUSY",
            `等待接力事务锁超时: ${txLockFile}`
          );
        }
        await pauseAsyncMs(12);
      }
    }
  }

  private async withTransaction<T>(
    paths: { lockFile: string; txLockFile: string },
    fn: () => Promise<T>
  ): Promise<T> {
    return await withInProcessMutex(paths.lockFile, async () => {
      const releaseTx = await this.acquireTxLock(paths.txLockFile);
      try {
        return await fn();
      } finally {
        releaseTx();
      }
    });
  }

  async getStatus(sessionId: string): Promise<TeleportLockState> {
    const proto = await loadTeleportProtocol(this.repoRoot);
    if (proto) {
      try {
        return await proto.getSessionTeleportStatus({
          sessionId,
          stateDir: this.stateDir,
          defaultLeaseMs: this.defaultLeaseMs,
          now: this.nowImpl,
          isPidAliveImpl: this.isPidAliveImpl
        });
      } catch (error) {
        throw mapTeleportError(error);
      }
    }

    const paths = this.resolvePaths(sessionId);
    const stateRead = readJsonRecordSafe<RawStateRecord>(paths.stateFile);
    const lockRead = readJsonRecordSafe<RawLockRecord>(paths.lockFile);
    const liveness = this.inspectLiveness(lockRead, this.nowImpl());
    return this.toPublicLockState({
      sessionId: paths.sessionId,
      lockFile: paths.lockFile,
      lockRead,
      stateRead,
      liveness,
      staleRecovered: false
    });
  }

  async getStatusSafe(sessionId: string): Promise<TeleportLockState | null> {
    try {
      return await this.getStatus(sessionId);
    } catch {
      return null;
    }
  }

  async acquireLock(params: {
    sessionId: string;
    holder?: TeleportTarget;
    holderId?: string;
    pid?: number | null;
    expectedSeq?: number;
    leaseMs?: number;
    cwd?: string;
    sessionFile?: string;
    note?: string;
    renew?: boolean;
  }): Promise<{
    ok: true;
    acquired: true;
    renewed: boolean;
    staleRecovered: boolean;
    seq: number;
    lock: TeleportLockState;
  }> {
    const proto = await loadTeleportProtocol(this.repoRoot);
    if (proto) {
      try {
        const holder =
          params && "holder" in params && params.holder !== undefined ? params.holder : "desktop";
        return await proto.acquireSessionTeleportLock({
          ...params,
          holder,
          stateDir: this.stateDir,
          defaultLeaseMs: this.defaultLeaseMs,
          now: this.nowImpl,
          isPidAliveImpl: this.isPidAliveImpl
        });
      } catch (error) {
        throw mapTeleportError(error);
      }
    }

    const paths = this.resolvePaths(params.sessionId);
    const holder = validateTeleportTargetFallback(params.holder ?? "desktop", "holder");
    const expectedSeq = validateTeleportExpectedSeqFallback(params.expectedSeq);
    const leaseMs = normalizeLeaseMs(params.leaseMs, this.defaultLeaseMs);
    const cwd = sanitizeOptionalPathField(params.cwd, "cwd");
    const sessionFile = sanitizeOptionalPathField(params.sessionFile, "sessionFile");
    const note = sanitizeOptionalIdentifier(params.note, 256);
    const renew = params.renew === true;
    const pid =
      params.pid !== undefined
        ? normalizePidValue(params.pid)
        : holder === "cli" || holder === "desktop"
          ? process.pid
          : null;
    const holderId =
      sanitizeOptionalIdentifier(params.holderId, 128) ??
      `${holder}-${pid ?? "remote"}-${crypto.randomUUID().slice(0, 8)}`;

    return await this.withTransaction(paths, async () => {
      const nowMs = this.nowImpl();
      const nowIso = new Date(nowMs).toISOString();
      const stateRead = readJsonRecordSafe<RawStateRecord>(paths.stateFile);
      const lockRead = readJsonRecordSafe<RawLockRecord>(paths.lockFile);
      const liveness = this.inspectLiveness(lockRead, nowMs);
      const currentSeq = Math.max(0, safeSeq(stateRead.data?.seq), safeSeq(lockRead.data?.seq));
      const currentStatus = this.toPublicLockState({
        sessionId: paths.sessionId,
        lockFile: paths.lockFile,
        lockRead,
        stateRead,
        liveness
      });

      if (expectedSeq !== undefined && expectedSeq !== currentSeq) {
        throw new TeleportServiceError(
          "TELEPORT_SEQ_CONFLICT",
          `TELEPORT_SEQ_CONFLICT: 期望 seq=${expectedSeq}，但当前会话 seq=${currentSeq}`,
          { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
        );
      }

      if (liveness.active && lockRead.data) {
        const canRenew =
          renew &&
          typeof params.holderId === "string" &&
          lockRead.data.holderId === holderId &&
          lockRead.data.holder === holder;
        if (!canRenew) {
          throw new TeleportServiceError(
            "TELEPORT_LOCK_HELD",
            `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 锁正被 "${lockRead.data.holder}" 持有 (seq=${currentSeq})`,
            { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
          );
        }

        const effectiveCwd = cwd ?? lockRead.data.cwd;
        const effectiveSessionFile = sessionFile ?? lockRead.data.sessionFile;
        const renewedLock: RawLockRecord = {
          version: 1,
          sessionId: paths.sessionId,
          holder,
          holderId,
          pid,
          hostname: os.hostname(),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
          ...(note ? { note } : {}),
          seq: currentSeq,
          leaseMs,
          acquiredAt: lockRead.data.acquiredAt ?? nowIso,
          updatedAt: nowIso,
          expiresAt: new Date(nowMs + leaseMs).toISOString()
        };
        removeFileIfExists(paths.lockFile);
        writeExclusiveLockFile(paths.lockFile, renewedLock);
        const nextState: RawStateRecord = {
          version: 1,
          sessionId: paths.sessionId,
          seq: currentSeq,
          lastTarget: holder,
          lastHolderId: holderId,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
          updatedAt: nowIso,
          releasedAt: null
        };
        atomicWriteJson(paths.stateFile, nextState);
        const lock = this.toPublicLockState({
          sessionId: paths.sessionId,
          lockFile: paths.lockFile,
          lockRead: { exists: true, corrupt: false, data: renewedLock },
          stateRead: { exists: true, corrupt: false, data: nextState },
          liveness: { active: true, stale: false, staleReason: null },
          staleRecovered: false
        });
        return {
          ok: true,
          acquired: true,
          renewed: true,
          staleRecovered: false,
          seq: currentSeq,
          lock
        };
      }

      let staleRecovered = false;
      if (liveness.stale && lockRead.exists) {
        staleRecovered = true;
        removeFileIfExists(paths.lockFile);
      }

      const nextSeq = currentSeq + 1;
      const effectiveCwd = cwd ?? sanitizeOptionalPathField(stateRead.data?.cwd, "cwd");
      const effectiveSessionFile =
        sessionFile ?? sanitizeOptionalPathField(stateRead.data?.sessionFile, "sessionFile");

      const newLock: RawLockRecord = {
        version: 1,
        sessionId: paths.sessionId,
        holder,
        holderId,
        pid,
        hostname: os.hostname(),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
        ...(note ? { note } : {}),
        seq: nextSeq,
        leaseMs,
        acquiredAt: nowIso,
        updatedAt: nowIso,
        expiresAt: new Date(nowMs + leaseMs).toISOString()
      };
      writeExclusiveLockFile(paths.lockFile, newLock);
      const nextState: RawStateRecord = {
        version: 1,
        sessionId: paths.sessionId,
        seq: nextSeq,
        lastTarget: holder,
        lastHolderId: holderId,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
        updatedAt: nowIso,
        releasedAt: null
      };
      atomicWriteJson(paths.stateFile, nextState);

      const lock = this.toPublicLockState({
        sessionId: paths.sessionId,
        lockFile: paths.lockFile,
        lockRead: { exists: true, corrupt: false, data: newLock },
        stateRead: { exists: true, corrupt: false, data: nextState },
        liveness: { active: true, stale: false, staleReason: null },
        staleRecovered
      });

      return {
        ok: true,
        acquired: true,
        renewed: false,
        staleRecovered,
        seq: nextSeq,
        lock
      };
    });
  }

  async transferLock(
    input: TeleportSessionInput & { from?: TeleportTarget; pid?: number | null }
  ): Promise<TeleportSessionResult> {
    const proto = await loadTeleportProtocol(this.repoRoot);
    if (proto) {
      try {
        const result = await proto.transferSessionTeleport({
          ...input,
          to: input?.target,
          target: input?.target,
          stateDir: this.stateDir,
          defaultLeaseMs: this.defaultLeaseMs,
          now: this.nowImpl,
          isPidAliveImpl: this.isPidAliveImpl
        });
        return {
          ...result,
          code: "OK"
        };
      } catch (error) {
        throw mapTeleportError(error);
      }
    }

    const paths = this.resolvePaths(input.sessionId);
    const target = validateTeleportTargetFallback(input.target, "target");
    const from =
      input.from !== undefined ? validateTeleportTargetFallback(input.from, "from") : undefined;
    const expectedSeq = validateTeleportExpectedSeqFallback(input.expectedSeq);
    const leaseMs = normalizeLeaseMs(input.leaseMs, this.defaultLeaseMs);
    const cwd = sanitizeOptionalPathField(input.cwd, "cwd");
    const sessionFile = sanitizeOptionalPathField(input.sessionFile, "sessionFile");
    const note = sanitizeOptionalIdentifier(input.note, 256);
    const pid = input.pid !== undefined ? normalizePidValue(input.pid) : null;
    const holderId =
      sanitizeOptionalIdentifier(input.holderId, 128) ??
      `${target}-${pid ?? "handoff"}-${crypto.randomUUID().slice(0, 8)}`;

    return await this.withTransaction(paths, async () => {
      const nowMs = this.nowImpl();
      const nowIso = new Date(nowMs).toISOString();
      const stateRead = readJsonRecordSafe<RawStateRecord>(paths.stateFile);
      const lockRead = readJsonRecordSafe<RawLockRecord>(paths.lockFile);
      const liveness = this.inspectLiveness(lockRead, nowMs);
      const currentSeq = Math.max(0, safeSeq(stateRead.data?.seq), safeSeq(lockRead.data?.seq));
      const currentStatus = this.toPublicLockState({
        sessionId: paths.sessionId,
        lockFile: paths.lockFile,
        lockRead,
        stateRead,
        liveness
      });

      if (expectedSeq !== undefined && expectedSeq !== currentSeq) {
        throw new TeleportServiceError(
          "TELEPORT_SEQ_CONFLICT",
          `TELEPORT_SEQ_CONFLICT: 期望 seq=${expectedSeq}，但当前会话 seq=${currentSeq}`,
          { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
        );
      }

      if (from !== undefined && liveness.active && lockRead.data?.holder !== from) {
        throw new TeleportServiceError(
          "TELEPORT_LOCK_HELD",
          `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 当前由 "${lockRead.data?.holder}" 持有，与期望来源 "${from}" 不符`,
          { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
        );
      }

      const staleRecovered = Boolean(liveness.stale && lockRead.exists);
      if (lockRead.exists) {
        removeFileIfExists(paths.lockFile);
      }

      const nextSeq = currentSeq + 1;
      const effectiveCwd =
        cwd ??
        sanitizeOptionalPathField(lockRead.data?.cwd, "cwd") ??
        sanitizeOptionalPathField(stateRead.data?.cwd, "cwd");
      const effectiveSessionFile =
        sessionFile ??
        sanitizeOptionalPathField(lockRead.data?.sessionFile, "sessionFile") ??
        sanitizeOptionalPathField(stateRead.data?.sessionFile, "sessionFile");

      const newLock: RawLockRecord = {
        version: 1,
        sessionId: paths.sessionId,
        holder: target,
        holderId,
        pid,
        hostname: os.hostname(),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
        ...(note ? { note } : {}),
        seq: nextSeq,
        leaseMs,
        acquiredAt: nowIso,
        updatedAt: nowIso,
        expiresAt: new Date(nowMs + leaseMs).toISOString()
      };
      writeExclusiveLockFile(paths.lockFile, newLock);

      const nextState: RawStateRecord = {
        version: 1,
        sessionId: paths.sessionId,
        seq: nextSeq,
        lastTarget: target,
        lastHolderId: holderId,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
        updatedAt: nowIso,
        releasedAt: null
      };
      atomicWriteJson(paths.stateFile, nextState);

      const lock = this.toPublicLockState({
        sessionId: paths.sessionId,
        lockFile: paths.lockFile,
        lockRead: { exists: true, corrupt: false, data: newLock },
        stateRead: { exists: true, corrupt: false, data: nextState },
        liveness: { active: true, stale: false, staleReason: null },
        staleRecovered
      });

      const command = buildTeleportCommandFallback({
        sessionId: paths.sessionId,
        to: target,
        expectedSeq: nextSeq,
        cwd: effectiveCwd
      });
      const commands = buildCommandsForAllTargets({
        sessionId: paths.sessionId,
        expectedSeq: nextSeq,
        cwd: effectiveCwd
      });

      return {
        ok: true,
        code: "OK",
        sessionId: paths.sessionId,
        from:
          liveness.active && lockRead.data
            ? lockRead.data.holder
            : (stateRead.data?.lastTarget ?? null),
        target,
        seq: nextSeq,
        staleRecovered,
        command,
        commands,
        lock
      };
    });
  }

  async releaseLock(params: {
    sessionId: string;
    expectedSeq?: number;
    holder?: TeleportTarget;
    holderId?: string;
    force?: boolean;
  }): Promise<TeleportReleaseResult> {
    const proto = await loadTeleportProtocol(this.repoRoot);
    if (proto) {
      try {
        const result = await proto.releaseSessionTeleportLock({
          ...params,
          stateDir: this.stateDir,
          defaultLeaseMs: this.defaultLeaseMs,
          now: this.nowImpl,
          isPidAliveImpl: this.isPidAliveImpl
        });
        return {
          ...result,
          code: "OK"
        };
      } catch (error) {
        throw mapTeleportError(error);
      }
    }

    const paths = this.resolvePaths(params.sessionId);
    const expectedSeq = validateTeleportExpectedSeqFallback(params.expectedSeq);
    const holder =
      params.holder !== undefined
        ? validateTeleportTargetFallback(params.holder, "holder")
        : undefined;
    const holderId = sanitizeOptionalIdentifier(params.holderId, 128);
    const force = params.force === true;

    return await this.withTransaction(paths, async () => {
      const nowMs = this.nowImpl();
      const nowIso = new Date(nowMs).toISOString();
      const stateRead = readJsonRecordSafe<RawStateRecord>(paths.stateFile);
      const lockRead = readJsonRecordSafe<RawLockRecord>(paths.lockFile);
      const liveness = this.inspectLiveness(lockRead, nowMs);
      const currentSeq = Math.max(0, safeSeq(stateRead.data?.seq), safeSeq(lockRead.data?.seq));
      const currentStatus = this.toPublicLockState({
        sessionId: paths.sessionId,
        lockFile: paths.lockFile,
        lockRead,
        stateRead,
        liveness
      });

      if (expectedSeq !== undefined && expectedSeq !== currentSeq) {
        throw new TeleportServiceError(
          "TELEPORT_SEQ_CONFLICT",
          `TELEPORT_SEQ_CONFLICT: 期望 seq=${expectedSeq}，但当前会话 seq=${currentSeq}`,
          { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
        );
      }

      if (liveness.active && lockRead.data && !force) {
        if (holder && lockRead.data.holder !== holder) {
          throw new TeleportServiceError(
            "TELEPORT_LOCK_HELD",
            `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 锁正被 "${lockRead.data.holder}" 持有，无法由 "${holder}" 释放`,
            { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
          );
        }
        if (holderId && lockRead.data.holderId && lockRead.data.holderId !== holderId) {
          throw new TeleportServiceError(
            "TELEPORT_LOCK_HELD",
            `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 锁 holderId 不匹配，拒绝越权释放`,
            { expectedSeq, actualSeq: currentSeq, lock: currentStatus }
          );
        }
      }

      const staleRecovered = Boolean(liveness.stale && lockRead.exists);
      const removed = removeFileIfExists(paths.lockFile);
      const released = Boolean(removed || liveness.active || staleRecovered);

      const effectiveCwd =
        sanitizeOptionalPathField(lockRead.data?.cwd, "cwd") ??
        sanitizeOptionalPathField(stateRead.data?.cwd, "cwd");
      const effectiveSessionFile =
        sanitizeOptionalPathField(lockRead.data?.sessionFile, "sessionFile") ??
        sanitizeOptionalPathField(stateRead.data?.sessionFile, "sessionFile");
      const lastTarget = lockRead.data?.holder ?? stateRead.data?.lastTarget ?? null;

      if (released || stateRead.exists || currentSeq > 0) {
        const nextState: RawStateRecord = {
          version: 1,
          sessionId: paths.sessionId,
          seq: currentSeq,
          lastTarget,
          lastHolderId: lockRead.data?.holderId ?? stateRead.data?.lastHolderId ?? null,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
          updatedAt: nowIso,
          releasedAt: nowIso
        };
        atomicWriteJson(paths.stateFile, nextState);
      }

      const lock = this.toPublicLockState({
        sessionId: paths.sessionId,
        lockFile: paths.lockFile,
        lockRead: { exists: false, corrupt: false, data: null },
        stateRead: {
          exists: currentSeq > 0 || stateRead.exists || released,
          corrupt: false,
          data: {
            version: 1,
            sessionId: paths.sessionId,
            seq: currentSeq,
            lastTarget,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
            updatedAt: nowIso,
            releasedAt: nowIso
          }
        },
        liveness: { active: false, stale: false, staleReason: null },
        staleRecovered
      });

      return {
        ok: true,
        code: "OK",
        released,
        staleRecovered,
        seq: currentSeq,
        lock
      };
    });
  }

  /**
   * 面向 Desktop RPC 的接力方法：校验输入（非法输入直接抛出），
   * 对 seq/锁冲突返回结构化 `{ ok: false, code: "TELEPORT_SEQ_CONFLICT", lock }` 以便渲染层刷新状态。
   */
  async teleportSession(
    input: TeleportSessionInput & { from?: TeleportTarget; pid?: number | null }
  ): Promise<TeleportSessionResult> {
    const proto = await loadTeleportProtocol(this.repoRoot);
    let sessionId: string;
    let target: TeleportTarget;
    let expectedSeq: number | undefined;
    let cwd: string | undefined;

    if (proto) {
      try {
        sessionId = proto.validateSessionId(input?.sessionId);
        target = proto.validateTeleportTarget(input?.target, "target");
        expectedSeq = proto.validateExpectedSeq(input?.expectedSeq);
        cwd = sanitizeOptionalPathField(input?.cwd, "cwd");
      } catch (error) {
        throw mapTeleportError(error);
      }
    } else {
      sessionId = validateTeleportSessionIdFallback(input?.sessionId);
      target = validateTeleportTargetFallback(input?.target, "target");
      expectedSeq = validateTeleportExpectedSeqFallback(input?.expectedSeq);
      cwd = sanitizeOptionalPathField(input?.cwd, "cwd");
    }

    try {
      return await this.transferLock({ ...input, sessionId, target, expectedSeq, cwd });
    } catch (error) {
      if (
        error instanceof TeleportServiceError &&
        (error.code === "TELEPORT_SEQ_CONFLICT" || error.code === "TELEPORT_LOCK_HELD")
      ) {
        const latest = error.lock ?? (await this.getStatus(sessionId));
        const command = proto
          ? proto.buildTeleportCommand({
              sessionId,
              to: target,
              expectedSeq: latest.seq,
              cwd: cwd ?? latest.cwd
            })
          : buildTeleportCommandFallback({
              sessionId,
              to: target,
              expectedSeq: latest.seq,
              cwd: cwd ?? latest.cwd
            });
        return {
          ok: false,
          code: error.code as "TELEPORT_SEQ_CONFLICT" | "TELEPORT_LOCK_HELD",
          error: error.message,
          sessionId,
          from: latest.holder,
          target,
          seq: latest.seq,
          expectedSeq,
          actualSeq: latest.seq,
          staleRecovered: false,
          command,
          commands: buildCommandsForAllTargets(
            {
              sessionId,
              expectedSeq: latest.seq,
              cwd: cwd ?? latest.cwd
            },
            proto
          ),
          lock: latest
        };
      }
      throw error;
    }
  }

  /**
   * 面向 Desktop RPC 的释放锁方法：非法输入直接抛出，seq/持有者冲突返回结构化失败结果。
   */
  async releaseSession(params: {
    sessionId: string;
    expectedSeq?: number;
    holder?: TeleportTarget;
    holderId?: string;
    force?: boolean;
  }): Promise<TeleportReleaseResult> {
    const proto = await loadTeleportProtocol(this.repoRoot);
    let sessionId: string;
    let expectedSeq: number | undefined;
    if (proto) {
      try {
        sessionId = proto.validateSessionId(params?.sessionId);
        expectedSeq = proto.validateExpectedSeq(params?.expectedSeq);
      } catch (error) {
        throw mapTeleportError(error);
      }
    } else {
      sessionId = validateTeleportSessionIdFallback(params?.sessionId);
      expectedSeq = validateTeleportExpectedSeqFallback(params?.expectedSeq);
    }

    try {
      return await this.releaseLock({ ...params, sessionId, expectedSeq });
    } catch (error) {
      if (
        error instanceof TeleportServiceError &&
        (error.code === "TELEPORT_SEQ_CONFLICT" || error.code === "TELEPORT_LOCK_HELD")
      ) {
        const latest = error.lock ?? (await this.getStatus(sessionId));
        return {
          ok: false,
          released: false,
          code: error.code as "TELEPORT_SEQ_CONFLICT" | "TELEPORT_LOCK_HELD",
          error: error.message,
          expectedSeq,
          actualSeq: latest.seq,
          staleRecovered: false,
          seq: latest.seq,
          lock: latest
        };
      }
      throw error;
    }
  }
}
