import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as equaxisPaths from "#protocol/equaxis-paths";

const { resolveEquaxisHomeDir } = equaxisPaths;
const findEquaxisProjectRoot = (
  equaxisPaths as typeof equaxisPaths & {
    findEquaxisProjectRoot: (
      startDir: string,
      opts?: { fallbackRoot?: string; homeDir?: string; env?: NodeJS.ProcessEnv; platform?: string }
    ) => string;
  }
).findEquaxisProjectRoot;
import { normalizeFsPath } from "../../shared/path-utils.js";
import type { PaWarmPoolStatus, PermissionMode } from "../../shared/protocol.js";
import type { PaFleetRuntimeHost } from "./shared.js";

const DEFAULT_PREWARM_TTL_MS = 10 * 60_000;
const DEFAULT_REFILL_DELAY_MS = 20;
const MAX_TRACKED_UNCLAIMED_IDS = 32;
const UNSAFE_PREWARM_PERMISSION_MODES = new Set<PermissionMode>(["zen", "bypass"]);

function appendFileToHash(hash: crypto.Hash, label: string, filePath: string | undefined): void {
  hash.update(`FILE:${label}\0`);
  if (!filePath || !filePath.trim()) {
    hash.update("UNSET\0");
    return;
  }
  const resolved = path.resolve(filePath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      hash.update(`NOT_FILE:${resolved}\0`);
      return;
    }
    hash.update(`PRESENT:${stat.size}\0`);
    hash.update(fs.readFileSync(resolved));
    hash.update("\0");
  } catch {
    // catch-ok: 文件不存在或不可读时按缺失标记纳入指纹
    hash.update(`MISSING:${resolved}\0`);
  }
}

function readManifestFromConfig(filePath: string | undefined): string {
  if (!filePath || !filePath.trim()) return "";
  try {
    if (!fs.existsSync(filePath)) return "";
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    const raw = parsed?.extensions?.manifest;
    return typeof raw === "string" ? raw.trim() : "";
  } catch {
    // catch-ok: 配置 JSON 异常时原始内容已参与指纹哈希，此处回退默认清单路径
    return "";
  }
}

/**
 * 计算桌面预热池的扩展与 Profile 配置指纹（使用 findEquaxisProjectRoot 解析项目根，
 * 纳入全局/项目 equaxis.json、extensions.manifest 及关键环境变量）。
 */
export function computePrewarmExtensionFingerprint(
  cwd: string,
  options: { globalConfigPath?: string; env?: NodeJS.ProcessEnv } = {}
): string {
  const env = options.env ?? process.env;
  const resolvedCwd = path.resolve(cwd);
  const projectRoot = findEquaxisProjectRoot(resolvedCwd, { fallbackRoot: resolvedCwd, env });
  const globalConfigPath =
    options.globalConfigPath ?? path.join(resolveEquaxisHomeDir(undefined, env), "config.json");
  const projectModern = path.join(projectRoot, ".equaxis", "equaxis.json");
  const projectLegacy = path.join(projectRoot, ".pi", "equaxis.json");
  const configuredManifest =
    readManifestFromConfig(projectModern) ||
    readManifestFromConfig(projectLegacy) ||
    readManifestFromConfig(globalConfigPath) ||
    ".pi/extensions/contracts.json";

  const hash = crypto.createHash("sha256");
  hash.update(`PROJECT_ROOT:${projectRoot}\0`);
  hash.update(`ENV:EQUAXIS_SLIM_EXTENSIONS=${String(env.EQUAXIS_SLIM_EXTENSIONS ?? "").trim()}\0`);
  hash.update(`ENV:EQUAXIS_PROFILE=${String(env.EQUAXIS_PROFILE ?? "").trim()}\0`);
  hash.update(`ENV:EQUAXIS_REQUIRED_EXTENSIONS=${String(env.EQUAXIS_REQUIRED_EXTENSIONS ?? "").trim()}\0`);
  hash.update(`ENV:EQUAXIS_SWARM_AGENT=${String(env.EQUAXIS_SWARM_AGENT ?? "").trim()}\0`);
  hash.update(`EXTENSIONS_MANIFEST_REF:${configuredManifest}\0`);
  appendFileToHash(hash, "global_equaxis", globalConfigPath);
  appendFileToHash(hash, "project_equaxis_modern", projectModern);
  appendFileToHash(hash, "project_equaxis_legacy", projectLegacy);
  const manifestAbs = path.isAbsolute(configuredManifest)
    ? configuredManifest
    : path.resolve(projectRoot, configuredManifest);
  appendFileToHash(hash, "extensions_manifest_file", manifestAbs);
  return hash.digest("hex");
}

export interface DesktopPrewarmTarget {
  cwd: string;
  permissionMode?: PermissionMode;
  executionEnv?: string;
  modelKey?: string;
}

export interface DesktopPrewarmResult {
  ok: boolean;
  warmPool: PaWarmPoolStatus;
  cwd: string;
  reusedWarm: boolean;
  error?: string;
}

export interface DesktopPrewarmClaimResult {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  permissionMode: PermissionMode;
  warmHit: true;
}

export interface DesktopPrewarmOptions {
  host: PaFleetRuntimeHost;
  ttlMs?: number;
  refillDelayMs?: number;
  globalConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  onStatusChange?: () => void;
}

interface WarmCandidate {
  key: string;
  normalizedCwd: string;
  extensionFingerprint: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  permissionMode: PermissionMode;
  createdAt: number;
}

/**
 * 桌面端候选新会话预热池。
 * 严格遵循单机单槽位、同上下文（工作区、权限模式、执行环境、模型、扩展配置指纹）匹配、
 * 原子认领与跨工作区隔离约束；未认领的空会话不暴露给远端历史列表。
 */
export class DesktopPrewarmManager {
  private readonly host: PaFleetRuntimeHost;
  private readonly ttlMs: number;
  private readonly refillDelayMs: number;
  private readonly globalConfigPath?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly onStatusChange?: () => void;
  private readonly unclaimedSessionIds = new Set<string>();

  private currentEntry: WarmCandidate | null = null;
  private inFlight: { key: string; cwd: string; promise: Promise<DesktopPrewarmResult> } | null = null;
  private refillTimer: ReturnType<typeof setTimeout> | null = null;
  private hits = 0;
  private misses = 0;
  private warmDurationMs: number | null = null;
  private epoch = 0;
  private disposed = false;

  constructor(options: DesktopPrewarmOptions) {
    this.host = options.host;
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_PREWARM_TTL_MS);
    this.refillDelayMs = Math.max(0, options.refillDelayMs ?? DEFAULT_REFILL_DELAY_MS);
    this.globalConfigPath = options.globalConfigPath;
    this.env = options.env;
    this.onStatusChange = options.onStatusChange;
  }

  private buildKey(target: DesktopPrewarmTarget): {
    key: string;
    resolvedCwd: string;
    normalizedCwd: string;
    extensionFingerprint: string;
    permissionMode: PermissionMode;
  } {
    const resolvedCwd = path.resolve(target.cwd);
    const normalizedCwd = normalizeFsPath(resolvedCwd);
    const permissionMode: PermissionMode = target.permissionMode ?? "default";
    const executionEnv = (target.executionEnv ?? "").trim();
    const modelKey = (target.modelKey ?? "").trim();
    const extensionFingerprint = computePrewarmExtensionFingerprint(resolvedCwd, {
      globalConfigPath: this.globalConfigPath,
      env: this.env
    });
    return {
      key: `${normalizedCwd}\u0000${permissionMode}\u0000${executionEnv}\u0000${modelKey}\u0000${extensionFingerprint}`,
      resolvedCwd,
      normalizedCwd,
      extensionFingerprint,
      permissionMode
    };
  }

  private trackUnclaimed(sessionId: string): void {
    if (!sessionId) return;
    if (this.unclaimedSessionIds.size >= MAX_TRACKED_UNCLAIMED_IDS) {
      const oldest = this.unclaimedSessionIds.values().next().value;
      if (oldest) this.unclaimedSessionIds.delete(oldest);
    }
    this.unclaimedSessionIds.add(sessionId);
  }

  private evictExpired(): void {
    if (!this.currentEntry) return;
    if (Date.now() - this.currentEntry.createdAt > this.ttlMs) {
      this.currentEntry = null;
    }
  }

  private clearRefillTimer(): void {
    if (this.refillTimer) {
      clearTimeout(this.refillTimer);
      this.refillTimer = null;
    }
  }

  private scheduleRefill(target: DesktopPrewarmTarget): void {
    this.clearRefillTimer();
    if (this.disposed) return;
    this.refillTimer = setTimeout(() => {
      this.refillTimer = null;
      if (this.disposed) return;
      void this.prewarm(target).catch(() => {
        // catch-ok: 后台补温失败不得影响主派单链路
      });
    }, this.refillDelayMs);
    this.refillTimer.unref?.();
  }

  async prewarm(target: DesktopPrewarmTarget): Promise<DesktopPrewarmResult> {
    if (this.disposed) {
      return {
        ok: false,
        warmPool: this.getStatus(),
        cwd: path.resolve(target.cwd),
        reusedWarm: false,
        error: "prewarm manager disposed"
      };
    }

    if (target.permissionMode && UNSAFE_PREWARM_PERMISSION_MODES.has(target.permissionMode)) {
      return {
        ok: false,
        warmPool: this.getStatus(),
        cwd: path.resolve(target.cwd),
        reusedWarm: false,
        error: `Refusing to prewarm elevated permissionMode: ${target.permissionMode}`
      };
    }

    this.evictExpired();
    this.clearRefillTimer();

    const { key, resolvedCwd, normalizedCwd, extensionFingerprint, permissionMode } = this.buildKey(target);
    if (this.currentEntry && this.currentEntry.key === key) {
      return {
        ok: true,
        warmPool: this.getStatus(),
        cwd: this.currentEntry.cwd,
        reusedWarm: true
      };
    }

    if (this.inFlight && this.inFlight.key === key) {
      return await this.inFlight.promise;
    }

    // 仅允许保留一个候选空会话，切换上下文时立即置换旧槽位
    if (this.currentEntry && this.currentEntry.key !== key) {
      this.currentEntry = null;
    }

    this.epoch += 1;
    const myEpoch = this.epoch;
    const startedAt = Date.now();

    const task = (async (): Promise<DesktopPrewarmResult> => {
      try {
        const created = await this.host.sessionsCreate({
          cwd: resolvedCwd,
          permissionMode
        });
        const durationMs = Math.max(0, Date.now() - startedAt);
        this.trackUnclaimed(created.session.id);

        if (this.disposed || this.epoch !== myEpoch) {
          return {
            ok: false,
            warmPool: this.getStatus(),
            cwd: resolvedCwd,
            reusedWarm: false,
            error: "prewarm superseded"
          };
        }

        const effectiveMode = created.session.permissionMode ?? permissionMode;
        this.currentEntry = {
          key,
          normalizedCwd,
          extensionFingerprint,
          sessionId: created.session.id,
          sessionFile: created.session.path,
          cwd: created.session.cwd || resolvedCwd,
          permissionMode: effectiveMode,
          createdAt: Date.now()
        };
        this.warmDurationMs = durationMs;
        this.inFlight = null;
        this.onStatusChange?.();
        return {
          ok: true,
          warmPool: this.getStatus(),
          cwd: this.currentEntry.cwd,
          reusedWarm: false
        };
      } catch (err) {
        if (this.epoch === myEpoch) {
          this.inFlight = null;
          this.onStatusChange?.();
        }
        return {
          ok: false,
          warmPool: this.getStatus(),
          cwd: resolvedCwd,
          reusedWarm: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    })();

    this.inFlight = { key, cwd: resolvedCwd, promise: task };
    this.onStatusChange?.();
    return await task;
  }

  claim(target: DesktopPrewarmTarget): DesktopPrewarmClaimResult | null {
    this.evictExpired();
    const { key, normalizedCwd, extensionFingerprint } = this.buildKey(target);
    if (!this.currentEntry || this.currentEntry.key !== key) {
      if (
        this.currentEntry &&
        this.currentEntry.normalizedCwd === normalizedCwd &&
        this.currentEntry.extensionFingerprint !== extensionFingerprint
      ) {
        this.currentEntry = null;
      }
      this.misses += 1;
      this.onStatusChange?.();
      return null;
    }

    const entry = this.currentEntry;
    this.currentEntry = null;
    this.unclaimedSessionIds.delete(entry.sessionId);
    this.hits += 1;
    this.onStatusChange?.();
    // Redline #18: 自动补温始终锁定安全 default 权限模式，严禁沿用上一会话的宽松权限模式
    this.scheduleRefill({ ...target, permissionMode: "default" });

    return {
      sessionId: entry.sessionId,
      sessionFile: entry.sessionFile,
      cwd: entry.cwd,
      permissionMode: entry.permissionMode,
      warmHit: true
    };
  }

  isReserved(sessionId: string): boolean {
    return this.unclaimedSessionIds.has(sessionId);
  }

  getStatus(): PaWarmPoolStatus {
    this.evictExpired();
    return {
      ready: Boolean(this.currentEntry),
      warming: Boolean(this.inFlight),
      hits: this.hits,
      misses: this.misses,
      cwd: this.currentEntry?.cwd ?? this.inFlight?.cwd ?? null,
      warmDurationMs: this.warmDurationMs
    };
  }

  clear(): void {
    this.epoch += 1;
    this.clearRefillTimer();
    const hadState = Boolean(this.currentEntry || this.inFlight);
    this.currentEntry = null;
    this.inFlight = null;
    if (hadState) {
      this.onStatusChange?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
