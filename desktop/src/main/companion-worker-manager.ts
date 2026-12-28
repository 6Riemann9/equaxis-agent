import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  CompanionOverviewData,
  CompanionTaskSummary,
  CompanionWorkerStatus
} from "../shared/protocol.js";
import {
  listDesktopProjectCompanionCandidateDirs,
  resolveDesktopProjectCompanionDir,
  resolveEquaxisUserHomeDir,
  resolvePiAgentDir
} from "./settings/shared.js";

const DEFAULT_POLL_MS = 2000;
const MAX_LOG_LINES = 20;
const STARTUP_SETTLE_MS = 80;
const STOP_TIMEOUT_MS = 2500;

async function raceWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface CompanionOverviewService {
  companionOverview(cwd: string): Promise<CompanionOverviewData>;
  companionSubmitTask(
    cwd: string,
    params: { teammate: string; instruction: string; priority?: number }
  ): Promise<{ ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData }>;
}

export interface CompanionWorkerManagerOptions {
  repoRoot: string;
  piAgentHomeDir?: string;
  pollMs?: number;
  stopTimeoutMs?: number;
  spawnImpl?: typeof spawn;
  scriptPath?: string;
  isPidAlive?: (pid: number) => boolean;
  killTreeImpl?: (child: ChildProcess) => Promise<void>;
}

interface ManagedWorkerEntry {
  cwd: string;
  child: ChildProcess;
  pid: number | null;
  startedAt: string;
  stopping: boolean;
  logLines: string[];
  exitPromise: Promise<void>;
}

interface WorkerPidFileRecord {
  pid: number;
  cwd?: string;
  startedAt?: string;
}

/** 将工作区路径标准化为用于托管索引的稳定键值（Windows 不区分大小写）。 */
function normalizeWorkspaceKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 探测指定系统进程 PID 是否仍处于存活状态。 */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    return code === "EPERM";
  }
}

/** 从日志行环形缓存中追加分片文本，仅保留最近若干行摘要。 */
function appendLogChunk(lines: string[], chunk: unknown): void {
  const text = String(chunk ?? "").replace(/\r\n/g, "\n");
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) continue;
    lines.push(trimmed);
    if (lines.length > MAX_LOG_LINES) {
      lines.shift();
    }
  }
}

/** 读取工作区 `.pi/companion/worker.json`，损坏或非对象返回 null。 */
function readWorkerPidFile(workerFile: string): WorkerPidFileRecord | null {
  try {
    if (!fs.existsSync(workerFile)) return null;
    const raw = JSON.parse(fs.readFileSync(workerFile, "utf8")) as Record<string, unknown>;
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined
    };
  } catch {
    return null;
  }
}

/** 判断托管子进程是否已真正退出（仅检查 exitCode/signalCode，避免 killed=true 误判存活进程）。 */
function isChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode != null;
}

/** 安全终止托管 Worker 进程树，避免孤儿 Pi 子进程残留。 */
async function terminateWorkerTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || isChildExited(child)) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // catch-ok: 子进程已提前退出，忽略 SIGTERM 失败
    }
  }
}

/** 强制终止超时未响应优雅退出的托管 Worker 进程树。 */
async function forceTerminateWorkerTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (isChildExited(child)) return;
  if (process.platform === "win32" && pid) {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
        resolve();
      });
    });
  } else if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // catch-ok: 进程组已退出或不可达时回退单进程 SIGKILL
    }
  }
  if (!isChildExited(child)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // catch-ok: 子进程在 SIGKILL 前已退出时安全忽略
    }
  }
}

/**
 * 桌面端 Companion Worker 生命周期管理器。
 * 负责在派发任务时按需自动拉起、暴露一键启停接口、感知外部 CLI Worker 防重入，并在应用退出时回收子进程树。
 */
export class CompanionWorkerManager {
  private readonly repoRoot: string;
  private readonly piAgentHomeDir?: string;
  private readonly pollMs: number;
  private readonly stopTimeoutMs: number;
  private readonly spawnImpl: typeof spawn;
  private readonly customScriptPath?: string;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly killTreeImpl: (child: ChildProcess) => Promise<void>;

  private readonly workers = new Map<string, ManagedWorkerEntry>();
  private readonly inFlightStarts = new Map<string, Promise<CompanionWorkerStatus>>();
  private readonly lastErrorByKey = new Map<string, string | null>();
  private readonly lastLogByKey = new Map<string, string | undefined>();
  private disposed = false;

  constructor(options: CompanionWorkerManagerOptions) {
    this.repoRoot = path.resolve(options.repoRoot);
    this.piAgentHomeDir = options.piAgentHomeDir;
    this.pollMs =
      typeof options.pollMs === "number" && Number.isFinite(options.pollMs) && options.pollMs >= 200
        ? Math.floor(options.pollMs)
        : DEFAULT_POLL_MS;
    this.stopTimeoutMs =
      typeof options.stopTimeoutMs === "number" && Number.isFinite(options.stopTimeoutMs) && options.stopTimeoutMs >= 20
        ? Math.floor(options.stopTimeoutMs)
        : STOP_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.customScriptPath = options.scriptPath;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.killTreeImpl = options.killTreeImpl ?? terminateWorkerTree;
  }

  private resolveScriptPath(): string {
    if (this.customScriptPath) return path.resolve(this.customScriptPath);
    return path.join(this.repoRoot, "scripts", "companion.mjs");
  }

  private getWorkerPidFileCandidates(cwd: string): string[] {
    const dirs = listDesktopProjectCompanionCandidateDirs(cwd);
    const primary = resolveDesktopProjectCompanionDir(cwd);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const dir of [...dirs, primary]) {
      const file = path.join(dir, "worker.json");
      const key = normalizeWorkspaceKey(file);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(file);
    }
    return out;
  }

  /** 查询指定工作区 Companion Worker 的当前实时状态。 */
  getStatus(cwd: string): CompanionWorkerStatus {
    const resolvedCwd = path.resolve(cwd);
    const key = normalizeWorkspaceKey(resolvedCwd);

    const managed = this.workers.get(key);
    if (managed && !isChildExited(managed.child)) {
      const logTail = managed.logLines.length > 0 ? managed.logLines.join("\n") : undefined;
      return {
        running: true,
        managed: true,
        pid: managed.pid,
        startedAt: managed.startedAt,
        lastError: null,
        ...(logTail ? { logTail } : {})
      };
    }

    for (const workerFile of this.getWorkerPidFileCandidates(resolvedCwd)) {
      const record = readWorkerPidFile(workerFile);
      if (!record) continue;
      if (this.isPidAlive(record.pid)) {
        return {
          running: true,
          managed: false,
          pid: record.pid,
          startedAt: record.startedAt ?? null,
          lastError: null
        };
      }
      try {
        fs.rmSync(workerFile, { force: true });
      } catch {
        // catch-ok: 清理已退出外部 Worker 的陈旧状态文件失败时忽略
      }
    }

    const lastError = this.lastErrorByKey.get(key) ?? null;
    const logTail = this.lastLogByKey.get(key);
    return {
      running: false,
      managed: false,
      pid: null,
      startedAt: null,
      lastError,
      ...(logTail ? { logTail } : {})
    };
  }

  /** 幂等确保工作区 Companion Worker 已启动；已存在活跃内部或外部 Worker 时直接复用。 */
  async ensureStarted(cwd: string): Promise<CompanionWorkerStatus> {
    if (this.disposed) {
      throw new Error("CompanionWorkerManager has been disposed");
    }
    const resolvedCwd = path.resolve(cwd);
    const key = normalizeWorkspaceKey(resolvedCwd);

    const companionDir = listDesktopProjectCompanionCandidateDirs(resolvedCwd).find((dir) =>
      fs.existsSync(dir)
    );
    if (!companionDir) {
      throw new Error("当前项目尚未初始化 Companion 队友目录，请先通过 /companion 创建队友后再启动 Worker");
    }

    const current = this.getStatus(resolvedCwd);
    if (current.running) {
      return current;
    }

    const pending = this.inFlightStarts.get(key);
    if (pending) {
      return await pending;
    }

    const startPromise = this.spawnManagedWorker(resolvedCwd, key).finally(() => {
      if (this.inFlightStarts.get(key) === startPromise) {
        this.inFlightStarts.delete(key);
      }
    });
    this.inFlightStarts.set(key, startPromise);
    return await startPromise;
  }

  private async spawnManagedWorker(resolvedCwd: string, key: string): Promise<CompanionWorkerStatus> {
    const scriptPath = this.resolveScriptPath();
    if (!fs.existsSync(scriptPath)) {
      const msg = `未找到 Companion Worker 启动脚本：${scriptPath}`;
      this.lastErrorByKey.set(key, msg);
      throw new Error(msg);
    }

    this.lastErrorByKey.delete(key);
    this.lastLogByKey.delete(key);

    const resolvedAgentDir = resolvePiAgentDir(this.piAgentHomeDir);
    const resolvedIsolatedHome =
      typeof this.piAgentHomeDir === "string" && this.piAgentHomeDir.trim()
        ? resolveEquaxisUserHomeDir(this.piAgentHomeDir)
        : undefined;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      EQUAXIS_COMPANION_PROJECT_ROOT: resolvedCwd,
      EQUAXIS_COMPANION_MANAGED_BY: "desktop",
      PI_CODING_AGENT_DIR: resolvedAgentDir,
      EQUAXIS_AGENT_DIR: resolvedAgentDir,
      ...(resolvedIsolatedHome ? { EQUAXIS_HOME: resolvedIsolatedHome } : {})
    };

    const child = this.spawnImpl(
      process.execPath,
      [scriptPath, "worker", "--poll", String(this.pollMs), "--home", "shared"],
      {
        cwd: resolvedCwd,
        env,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {})
      }
    );

    const startedAt = new Date().toISOString();
    const logLines: string[] = [];
    let resolvedEarlyExit = false;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const entry: ManagedWorkerEntry = {
      cwd: resolvedCwd,
      child,
      pid: child.pid ?? null,
      startedAt,
      stopping: false,
      logLines,
      exitPromise
    };
    this.workers.set(key, entry);

    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => appendLogChunk(logLines, chunk));
    child.stderr?.on("data", (chunk) => appendLogChunk(logLines, chunk));

    child.once("error", (err) => {
      if (this.workers.get(key) === entry) {
        this.workers.delete(key);
      }
      const msg = `Companion Worker 启动失败：${err instanceof Error ? err.message : String(err)}`;
      this.lastErrorByKey.set(key, msg);
      if (logLines.length > 0) this.lastLogByKey.set(key, logLines.join("\n"));
      resolvedEarlyExit = true;
      resolveExit();
    });

    child.once("exit", (code, signal) => {
      if (this.workers.get(key) === entry) {
        this.workers.delete(key);
      }
      const logTail = logLines.length > 0 ? logLines.join("\n") : undefined;
      if (logTail) this.lastLogByKey.set(key, logTail);
      if (!entry.stopping && code !== 0) {
        const tailHint = logLines.length > 0 ? `（${logLines[logLines.length - 1]}）` : "";
        this.lastErrorByKey.set(
          key,
          `Companion Worker 异常退出 (code=${code ?? "null"}, signal=${signal ?? "none"})${tailHint}`
        );
      }
      resolvedEarlyExit = true;
      resolveExit();
    });

    await raceWithTimeout(exitPromise, STARTUP_SETTLE_MS);

    if (this.disposed && !resolvedEarlyExit) {
      return await this.stop(resolvedCwd);
    }
    if (resolvedEarlyExit) {
      return this.getStatus(resolvedCwd);
    }
    return this.getStatus(resolvedCwd);
  }

  /** 停止当前管理器托管的工作区 Companion Worker；外部手动启动的 Worker 不受影响。 */
  async stop(cwd: string): Promise<CompanionWorkerStatus> {
    const resolvedCwd = path.resolve(cwd);
    const key = normalizeWorkspaceKey(resolvedCwd);
    const entry = this.workers.get(key);
    if (!entry) {
      return this.getStatus(resolvedCwd);
    }

    entry.stopping = true;
    const pid = entry.pid;
    await this.killTreeImpl(entry.child);
    await raceWithTimeout(entry.exitPromise, this.stopTimeoutMs);

    if (!isChildExited(entry.child)) {
      await forceTerminateWorkerTree(entry.child);
      await raceWithTimeout(entry.exitPromise, Math.min(1000, this.stopTimeoutMs));
    }

    if (this.workers.get(key) === entry) {
      this.workers.delete(key);
    }
    if (pid) {
      for (const workerFile of this.getWorkerPidFileCandidates(resolvedCwd)) {
        const record = readWorkerPidFile(workerFile);
        if (record && record.pid === pid) {
          try {
            fs.rmSync(workerFile, { force: true });
          } catch {
            // catch-ok: 停止托管进程后删除锁文件失败时忽略
          }
        }
      }
    }
    return this.getStatus(resolvedCwd);
  }

  /** 聚合工作区 Companion 概览与 Worker 运行状态。 */
  async buildOverview(services: CompanionOverviewService, cwd: string): Promise<CompanionOverviewData> {
    const overview = await services.companionOverview(cwd);
    return { ...overview, worker: this.getStatus(cwd) };
  }

  /** 提交 Companion 任务并在启用托管时按需自动拉起 Worker。 */
  async submitTaskAndAutoStart(
    services: CompanionOverviewService,
    cwd: string,
    params: { teammate: string; instruction: string; priority?: number },
    autoStart: boolean
  ): Promise<{ ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData }> {
    const res = await services.companionSubmitTask(cwd, params);
    let workerStatus = this.getStatus(cwd);
    if (autoStart) {
      try {
        workerStatus = await this.ensureStarted(cwd);
      } catch (err) {
        workerStatus = { ...workerStatus, lastError: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ...res, overview: { ...res.overview, worker: workerStatus } };
  }

  /** 手动启动 Worker 并返回最新状态与团队概览。 */
  async startAndOverview(
    services: CompanionOverviewService,
    cwd: string
  ): Promise<{ ok: boolean; worker: CompanionWorkerStatus; overview: CompanionOverviewData }> {
    const worker = await this.ensureStarted(cwd);
    const overview = await this.buildOverview(services, cwd);
    return { ok: true, worker, overview };
  }

  /** 手动停止托管 Worker 并返回最新状态与团队概览。 */
  async stopAndOverview(
    services: CompanionOverviewService,
    cwd: string
  ): Promise<{ ok: boolean; worker: CompanionWorkerStatus; overview: CompanionOverviewData }> {
    const worker = await this.stop(cwd);
    const overview = await this.buildOverview(services, cwd);
    return { ok: true, worker, overview };
  }

  /** 关闭并回收全部由桌面端托管的 Companion Worker 进程树。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    const activeEntries = [...this.workers.values()];
    await Promise.allSettled([
      ...activeEntries.map((entry) => this.stop(entry.cwd)),
      ...this.inFlightStarts.values()
    ]);
    // 二次收口：捕获并发 ensureStarted 在 dispose 期间刚写入的 Worker
    const remaining = [...this.workers.values()];
    if (remaining.length > 0) {
      await Promise.allSettled(remaining.map((entry) => this.stop(entry.cwd)));
    }
  }
}
