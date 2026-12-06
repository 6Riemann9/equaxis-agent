import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as teleportProtocol from "#protocol/teleport";
import type {
  TeleportLockState,
  TeleportReleaseResult,
  TeleportSessionInput,
  TeleportSessionResult,
  TeleportTarget
} from "../shared/protocol.js";
import { resolveRepoRoot } from "./paths.js";

/** 支持接力的目标端列表（直接引用 `#protocol/teleport` 单一事实源） */
export const TELEPORT_TARGETS: readonly TeleportTarget[] = teleportProtocol.TELEPORT_TARGETS;

/** 默认租约时长（5 分钟） */
export const DEFAULT_TELEPORT_LEASE_MS = teleportProtocol.DEFAULT_TELEPORT_LEASE_MS;

/** 最大租约时长（7 天） */
export const MAX_TELEPORT_LEASE_MS = teleportProtocol.MAX_TELEPORT_LEASE_MS;

function resolveDiagnosticTeleportLocation(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  let candidateRoot: string | null = null;
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    candidateRoot = fs.existsSync(resolved) ? resolved : null;
  } else {
    const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
    if (envRoot) {
      const resolved = path.resolve(envRoot);
      candidateRoot = fs.existsSync(resolved) ? resolved : null;
    } else {
      const resolved = resolveRepoRoot();
      candidateRoot = resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
    }
  }
  if (!candidateRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(candidateRoot, "packages", "protocol", "teleport.mjs");
  return {
    repoRoot: candidateRoot,
    modulePath: fs.existsSync(modulePath) ? modulePath : null
  };
}

/**
 * `#protocol/teleport` 已在构建期通过 esbuild alias 静态内联打包，保留异步预热接口以兼容既有调用方。
 */
export async function preloadTeleportProtocol(_repoRoot?: string): Promise<boolean> {
  return true;
}

/**
 * 静态打包后 `#protocol/teleport` 单一事实源恒处于已加载就绪状态。
 */
export function isTeleportProtocolLoaded(_repoRoot?: string): boolean {
  return true;
}

/**
 * 返回当前 Teleport 服务绑定的单一事实源协议标识（恒为 `"#protocol/teleport"`）。
 */
export function getTeleportProtocolSource(_repoRoot?: string): "#protocol/teleport" {
  return "#protocol/teleport";
}

/**
 * 返回 Teleport 协议单一事实源诊断详情，便于互操作与打包态运行校验。
 */
export function getTeleportProtocolDiagnostics(repoRoot?: string): {
  loaded: true;
  source: "#protocol/teleport";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveDiagnosticTeleportLocation(repoRoot);
  return {
    loaded: true,
    source: "#protocol/teleport",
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
  if (error instanceof teleportProtocol.TeleportError || (error && typeof error === "object")) {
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
      error instanceof teleportProtocol.TeleportError ||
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

export interface TeleportCliPrefixOptions {
  repoRoot?: string;
  envPath?: string;
  platform?: NodeJS.Platform;
  existsSyncImpl?: (targetPath: string) => boolean;
}

/**
 * 以零子进程方式扫描 PATH，探测全局命令（如 `equaxis`）是否已安装。
 */
export function isCommandInPath(
  commandName: string,
  options: Omit<TeleportCliPrefixOptions, "repoRoot"> = {}
): boolean {
  const trimmedName = commandName.trim();
  if (!trimmedName) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;
  const rawEnvPath = options.envPath ?? process.env.PATH ?? process.env.Path ?? "";
  if (!rawEnvPath) {
    return false;
  }

  const isWin = platform === "win32";
  const delimiter = isWin ? ";" : ":";
  const pathApi = isWin ? path.win32 : path.posix;
  const candidates = isWin
    ? [`${trimmedName}.cmd`, `${trimmedName}.exe`, `${trimmedName}.ps1`, `${trimmedName}.bat`, trimmedName]
    : [trimmedName];

  for (const segment of rawEnvPath.split(delimiter)) {
    const dir = segment.replace(/^"+|"+$/g, "").trim();
    if (!dir) {
      continue;
    }
    for (const fileName of candidates) {
      try {
        if (existsSyncImpl(pathApi.join(dir, fileName))) {
          return true;
        }
      } catch {
        // catch-ok: PATH 目录不可读或无权限时跳过当前候选路径
      }
    }
  }
  return false;
}

function quoteCliScriptPath(scriptPath: string): string {
  if (/[\s"'`$&|;<>()]/.test(scriptPath)) {
    return `"${scriptPath.replaceAll('"', '\\"')}"`;
  }
  return scriptPath;
}

/**
 * 解析跨端接力 CLI 命令前缀：
 * 优先使用全局 `equaxis`；若本机未全局安装且能定位仓库 `scripts/equaxis.mjs`，
 * 则智能回退为可直接执行的 `node <scriptPath>`。
 */
export function resolveTeleportCliPrefix(options: TeleportCliPrefixOptions = {}): string {
  if (isCommandInPath("equaxis", options)) {
    return "equaxis";
  }

  const platform = options.platform ?? process.platform;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  let candidateRoot: string | null = null;
  if (options.repoRoot !== undefined) {
    candidateRoot = options.repoRoot.trim() || null;
  } else {
    const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
    if (envRoot) {
      candidateRoot = envRoot;
    } else {
      const resolved = resolveRepoRoot();
      candidateRoot = resolved && resolved.trim() ? resolved : null;
    }
  }

  if (candidateRoot) {
    const scriptPath = pathApi.join(candidateRoot, "scripts", "equaxis.mjs");
    try {
      if (existsSyncImpl(scriptPath)) {
        return `node ${quoteCliScriptPath(scriptPath)}`;
      }
    } catch {
      // catch-ok: 脚本存在性探测异常时回退为默认 CLI 命令名
    }
  }

  return "equaxis";
}

function rewriteTeleportCommandPrefix(command: string, cliPrefix: string): string {
  if (!cliPrefix || cliPrefix === "equaxis") {
    return command;
  }
  if (command.startsWith("equaxis ")) {
    return `${cliPrefix}${command.slice("equaxis".length)}`;
  }
  if (command === "equaxis") {
    return cliPrefix;
  }
  return command;
}

function rewriteTeleportCommandsMap(
  commands: Record<TeleportTarget, string>,
  cliPrefix: string
): Record<TeleportTarget, string> {
  if (!cliPrefix || cliPrefix === "equaxis") {
    return commands;
  }
  const rewritten: Partial<Record<TeleportTarget, string>> = {};
  for (const [target, cmd] of Object.entries(commands) as Array<[TeleportTarget, string]>) {
    rewritten[target] = rewriteTeleportCommandPrefix(cmd, cliPrefix);
  }
  return rewritten as Record<TeleportTarget, string>;
}

export interface TeleportServiceOptions {
  stateDir?: string;
  leaseMs?: number;
  now?: () => number;
  isPidAliveImpl?: (pid: number) => boolean;
  repoRoot?: string;
  envPath?: string;
  platform?: NodeJS.Platform;
  existsSyncImpl?: (targetPath: string) => boolean;
}

/**
 * 解析会话接力锁默认目录（`~/.equaxis/teleport`）。
 */
export function resolveDefaultTeleportStateDir(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  return teleportProtocol.resolveDefaultTeleportStateDir(homeDir, env);
}

/**
 * 强校验 sessionId 合法性，防止路径穿越、空字节与命令行参数注入。
 */
export function validateTeleportSessionId(rawSessionId: unknown): string {
  try {
    return teleportProtocol.validateSessionId(rawSessionId);
  } catch (error) {
    throw mapTeleportError(error);
  }
}

export function validateTeleportTarget(rawTarget: unknown, label: string = "target"): TeleportTarget {
  try {
    return teleportProtocol.validateTeleportTarget(rawTarget, label);
  } catch (error) {
    throw mapTeleportError(error);
  }
}

export function validateTeleportExpectedSeq(rawExpectedSeq: unknown): number | undefined {
  try {
    return teleportProtocol.validateExpectedSeq(rawExpectedSeq);
  } catch (error) {
    throw mapTeleportError(error);
  }
}

/**
 * 脱敏潜在明文凭据，杜绝密钥或 Token 落盘或出现在命令文本中。
 */
export function scrubTeleportText(rawText: unknown): string {
  return teleportProtocol.scrubTeleportText(rawText);
}

export function isPidAlive(pid: number): boolean {
  return teleportProtocol.isPidAlive(pid);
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
  try {
    return teleportProtocol.buildTeleportCommand(options);
  } catch (error) {
    throw mapTeleportError(error);
  }
}

/**
 * 桌面端会话接力与锁/seq 防双写服务：
 * 构建期直接静态打包 `#protocol/teleport` 单一事实源，
 * 与 CLI `src/session-teleport.mjs` 共享完全一致的锁文件、脱敏规则与单调 seq 并发协议。
 */
export class TeleportService {
  readonly stateDir: string;
  private readonly defaultLeaseMs: number;
  private readonly nowImpl: () => number;
  private readonly isPidAliveImpl: (pid: number) => boolean;
  private readonly repoRoot?: string;
  private readonly envPath?: string;
  private readonly platform?: NodeJS.Platform;
  private readonly existsSyncImpl?: (targetPath: string) => boolean;

  constructor(options: TeleportServiceOptions = {}) {
    this.stateDir = path.resolve(options.stateDir || resolveDefaultTeleportStateDir());
    try {
      this.defaultLeaseMs = teleportProtocol.normalizeLeaseMs(
        options.leaseMs,
        DEFAULT_TELEPORT_LEASE_MS
      );
    } catch (error) {
      throw mapTeleportError(error);
    }
    this.nowImpl = options.now ?? Date.now;
    this.isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;
    this.repoRoot = options.repoRoot;
    this.envPath = options.envPath;
    this.platform = options.platform;
    this.existsSyncImpl = options.existsSyncImpl;
  }

  private resolveCliPrefix(): string {
    return resolveTeleportCliPrefix({
      repoRoot: this.repoRoot,
      envPath: this.envPath,
      platform: this.platform,
      existsSyncImpl: this.existsSyncImpl
    });
  }

  async getStatus(sessionId: string): Promise<TeleportLockState> {
    try {
      return await teleportProtocol.getSessionTeleportStatus({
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

  async getStatusSafe(sessionId: string): Promise<TeleportLockState | null> {
    try {
      return await this.getStatus(sessionId);
    } catch {
      // catch-ok: 安全状态探测在 sessionId 非法或锁不可读时返回 null，不中断常规发信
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
    try {
      const holder =
        params && "holder" in params && params.holder !== undefined ? params.holder : "desktop";
      return await teleportProtocol.acquireSessionTeleportLock({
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

  async transferLock(
    input: TeleportSessionInput & { from?: TeleportTarget; pid?: number | null }
  ): Promise<TeleportSessionResult> {
    try {
      const result = await teleportProtocol.transferSessionTeleport({
        ...input,
        to: input?.target,
        target: input?.target,
        stateDir: this.stateDir,
        defaultLeaseMs: this.defaultLeaseMs,
        now: this.nowImpl,
        isPidAliveImpl: this.isPidAliveImpl
      });
      const cliPrefix = this.resolveCliPrefix();
      return {
        ...result,
        command: rewriteTeleportCommandPrefix(result.command, cliPrefix),
        commands: rewriteTeleportCommandsMap(result.commands, cliPrefix),
        code: "OK"
      };
    } catch (error) {
      throw mapTeleportError(error);
    }
  }

  async releaseLock(params: {
    sessionId: string;
    expectedSeq?: number;
    holder?: TeleportTarget;
    holderId?: string;
    force?: boolean;
  }): Promise<TeleportReleaseResult> {
    try {
      const result = await teleportProtocol.releaseSessionTeleportLock({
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

  /**
   * 面向 Desktop RPC 的接力方法：校验输入（非法输入直接抛出），
   * 对 seq/锁冲突返回结构化 `{ ok: false, code: "TELEPORT_SEQ_CONFLICT", lock }` 以便渲染层刷新状态。
   */
  async teleportSession(
    input: TeleportSessionInput & { from?: TeleportTarget; pid?: number | null }
  ): Promise<TeleportSessionResult> {
    let sessionId: string;
    let target: TeleportTarget;
    let expectedSeq: number | undefined;
    let cwd: string | undefined;

    try {
      sessionId = teleportProtocol.validateSessionId(input?.sessionId);
      target = teleportProtocol.validateTeleportTarget(input?.target, "target");
      expectedSeq = teleportProtocol.validateExpectedSeq(input?.expectedSeq);
      cwd = teleportProtocol.sanitizeOptionalPathField(input?.cwd, "cwd");
    } catch (error) {
      throw mapTeleportError(error);
    }

    try {
      return await this.transferLock({ ...input, sessionId, target, expectedSeq, cwd });
    } catch (error) {
      if (
        error instanceof TeleportServiceError &&
        (error.code === "TELEPORT_SEQ_CONFLICT" || error.code === "TELEPORT_LOCK_HELD")
      ) {
        const latest = error.lock ?? (await this.getStatus(sessionId));
        const effectiveCwd = cwd ?? latest.cwd;
        const cliPrefix = this.resolveCliPrefix();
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
          command: rewriteTeleportCommandPrefix(
            buildTeleportCommand({
              sessionId,
              to: target,
              expectedSeq: latest.seq,
              cwd: effectiveCwd
            }),
            cliPrefix
          ),
          commands: rewriteTeleportCommandsMap(
            teleportProtocol.buildCommandsForAllTargets({
              sessionId,
              expectedSeq: latest.seq,
              cwd: effectiveCwd
            }),
            cliPrefix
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
    let sessionId: string;
    let expectedSeq: number | undefined;
    try {
      sessionId = teleportProtocol.validateSessionId(params?.sessionId);
      expectedSeq = teleportProtocol.validateExpectedSeq(params?.expectedSeq);
    } catch (error) {
      throw mapTeleportError(error);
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
