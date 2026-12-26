import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { FileReadResult, FileSearchResult, FileTreeNode, FileWriteResult, GitDiffResult, GitStatusResult, GitWorktreeCreateResult, GitWorktreeInfo, NativeHealthResult, PtyDataEvent, PtyExitEvent, PtySpawnResult } from "../shared/protocol.js";
import type { ShadowCheckpointDiffResult, ShadowCheckpointListResult, ShadowCheckpointRestoreResult, ShadowCheckpointSnapshotResult } from "../shared/rpc/domains/git.js";
import { importRepoModule, killProcessTreeSafe, resolveDesktopRoot, resolveRepoRoot } from "./paths.js";

const FALLBACK_PI_ENV_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["PI_CODING_AGENT_DIR", "EQUAXIS_AGENT_DIR"],
  ["PI_SESSION_FILE", "EQUAXIS_SESSION_FILE"],
  ["PI_SESSION_ID", "EQUAXIS_SESSION_ID"],
  ["PI_PROVIDER", "EQUAXIS_PROVIDER"],
  ["PI_MODEL", "EQUAXIS_MODEL"],
  ["PI_REASONING_LEVEL", "EQUAXIS_REASONING_LEVEL"]
];

function sanitizeNativeChildEnvFallback(rawEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined));
  const findKeyCI = (upper: string) => Object.keys(out).find((k) => k.toUpperCase() === upper);
  for (const [legacyKey, equaxisKey] of FALLBACK_PI_ENV_PAIRS) {
    const srcKey = findKeyCI(legacyKey);
    const val = srcKey ? out[srcKey] : undefined;
    if (typeof val === "string" && val.trim()) {
      const dstKey = findKeyCI(equaxisKey);
      if (typeof (dstKey ? out[dstKey] : undefined) !== "string" || !out[dstKey!]?.trim()) out[dstKey ?? equaxisKey] = val;
    }
  }
  for (const key of Object.keys(out)) if (key.toUpperCase().startsWith("PI_")) delete out[key];
  return out;
}

async function sanitizeNativeChildEnv(rawEnv: NodeJS.ProcessEnv, repoRoot: string): Promise<NodeJS.ProcessEnv> {
  try {
    const mod = await importRepoModule<{ sanitizeToolSubprocessEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv }>("packages/sandbox/index.mjs", repoRoot);
    if (typeof mod?.sanitizeToolSubprocessEnv === "function") return mod.sanitizeToolSubprocessEnv(rawEnv);
  } catch {
    // catch-ok: 测试临时根目录缺少 packages/sandbox 时回退至等义 PI_* 映射与剥离规则
  }
  return sanitizeNativeChildEnvFallback(rawEnv);
}

export interface NativeClientOptions {
  desktopRoot?: string;
  repoRoot?: string;
  binaryPath?: string;
  requestTimeoutMs?: number;
  spawnImpl?: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ) => ChildProcessWithoutNullStreams;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const HEALTH_PING_TIMEOUT_MS = 5_000;
const MAX_STDERR_BYTES = 8 * 1024;
const MALFORMED_STDOUT_PREVIEW_CHARS = 160;
const MALFORMED_STDOUT_WARN_THROTTLE_MS = 2_000;

function formatMalformedStdoutPreview(
  line: string,
  maxChars: number = MALFORMED_STDOUT_PREVIEW_CHARS
): string {
  const normalized = line.replace(/[\r\n\t]+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}...`;
}

export type NativeBinaryProfile = "override" | "release" | "debug" | "packaged";

export interface ResolveNativeBinaryOptions {
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSyncImpl?: typeof fs.existsSync;
  statSyncImpl?: typeof fs.statSync;
}

interface NativeBinaryCandidateEntry {
  path: string;
  profile: Exclude<NativeBinaryProfile, "override">;
  mtimeMs: number;
  order: number;
}

function nativeProfilePriority(profile: Exclude<NativeBinaryProfile, "override">): number {
  if (profile === "release") return 0;
  if (profile === "debug") return 1;
  return 2;
}

/**
 * 查找 equaxis-native(.exe) 可执行文件路径：
 * 1. explicitPath / EQUAXIS_NATIVE_BIN 最高优先级；
 * 2. 多个候选产物（release / debug / resources/native）存在时，按 mtimeMs 降序选取最新编译版本；
 * 3. mtime 相等时优先 release，其次 debug，最后 packaged resources/native。
 */
export function resolveNativeBinaryPath(
  desktopRoot: string = resolveDesktopRoot(),
  explicitPath?: string,
  repoRoot: string = resolveRepoRoot(),
  options: ResolveNativeBinaryOptions = {}
): {
  path: string | null;
  profile?: NativeBinaryProfile;
  mtimeMs?: number;
  candidates: string[];
  explicitMissing?: string;
} {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const existsSyncImpl = options.existsSyncImpl ?? fs.existsSync;
  const statSyncImpl = options.statSyncImpl ?? fs.statSync;
  const exeName = platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const override = explicitPath?.trim() || env.EQUAXIS_NATIVE_BIN?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (existsSyncImpl(resolved)) {
      let mtimeMs: number | undefined;
      try {
        const st = statSyncImpl(resolved);
        if (st && typeof st.isFile === "function" && !st.isFile()) {
          return { path: null, candidates: [resolved], explicitMissing: resolved };
        }
        if (st && Number.isFinite(st.mtimeMs)) {
          mtimeMs = st.mtimeMs;
        }
      } catch {
        if (existsSyncImpl === fs.existsSync && statSyncImpl === fs.statSync) {
          return { path: null, candidates: [resolved], explicitMissing: resolved };
        }
      }
      return {
        path: resolved,
        profile: "override",
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        candidates: [resolved]
      };
    }
    return { path: null, candidates: [resolved], explicitMissing: resolved };
  }

  const rawCandidates: Array<{ path: string; profile: Exclude<NativeBinaryProfile, "override"> }> = [
    {
      profile: "release",
      path: path.join(repoRoot, "crates", "equaxis-native", "target", "release", exeName)
    },
    {
      profile: "debug",
      path: path.join(repoRoot, "crates", "equaxis-native", "target", "debug", exeName)
    },
    {
      profile: "release",
      path: path.join(
        path.dirname(desktopRoot),
        "crates",
        "equaxis-native",
        "target",
        "release",
        exeName
      )
    },
    {
      profile: "debug",
      path: path.join(
        path.dirname(desktopRoot),
        "crates",
        "equaxis-native",
        "target",
        "debug",
        exeName
      )
    },
    {
      profile: "release",
      path: path.join(desktopRoot, "native", "target", "release", exeName)
    },
    {
      profile: "debug",
      path: path.join(desktopRoot, "native", "target", "debug", exeName)
    }
  ];

  const resourcesPath =
    options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    rawCandidates.push({
      profile: "packaged",
      path: path.join(resourcesPath, "native", exeName)
    });
  }

  const seen = new Set<string>();
  const uniqueCandidates: string[] = [];
  const uniqueEntries: Array<{ path: string; profile: Exclude<NativeBinaryProfile, "override"> }> =
    [];
  for (const candidate of rawCandidates) {
    const resolved = path.resolve(candidate.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    uniqueCandidates.push(resolved);
    uniqueEntries.push({ path: resolved, profile: candidate.profile });
  }

  const existing: NativeBinaryCandidateEntry[] = [];
  for (let idx = 0; idx < uniqueEntries.length; idx += 1) {
    const entry = uniqueEntries[idx];
    if (!existsSyncImpl(entry.path)) continue;
    let mtimeMs = 0;
    try {
      const st = statSyncImpl(entry.path);
      if (st && typeof st.isFile === "function" && !st.isFile()) {
        continue;
      }
      if (st && Number.isFinite(st.mtimeMs)) {
        mtimeMs = st.mtimeMs;
      }
    } catch {
      if (existsSyncImpl === fs.existsSync && statSyncImpl === fs.statSync) {
        continue;
      }
    }
    existing.push({
      path: entry.path,
      profile: entry.profile,
      mtimeMs,
      order: idx
    });
  }

  if (existing.length > 0) {
    existing.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      const prioDiff = nativeProfilePriority(a.profile) - nativeProfilePriority(b.profile);
      if (prioDiff !== 0) return prioDiff;
      return a.order - b.order;
    });
    const best = existing[0];
    return {
      path: best.path,
      profile: best.profile,
      mtimeMs: best.mtimeMs,
      candidates: uniqueCandidates
    };
  }

  return { path: null, candidates: uniqueCandidates };
}

/**
 * 管理独立 Rust 原生引擎子进程（equaxis-native），通过 stdin/stdout NDJSON-RPC 通信，
 * 并在二进制缺失时支持优雅降级。
 */
export class NativeClient {
  private readonly desktopRoot: string;
  private readonly repoRoot: string;
  private readonly explicitBinaryPath?: string;
  private readonly requestTimeoutMs: number;
  private readonly spawnImpl: NonNullable<NativeClientOptions["spawnImpl"]>;

  private child: ChildProcessWithoutNullStreams | null = null;
  private activeBinaryPath: string | null = null;
  private startPromise: Promise<void> | null = null;
  private disposed = false;
  private nextRequestId = 0;
  private stdoutChunks: string[] = [];
  private stdoutBufferedLength = 0;
  private discardingOversizedStdoutLine = false;
  private stderrBuffer = "";
  private lastMalformedStdoutWarnAt = 0;
  private suppressedMalformedStdoutCount = 0;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly activePtyIds = new Set<string>();
  private readonly ptyDataListeners = new Set<(event: PtyDataEvent) => void>();
  private readonly ptyExitListeners = new Set<(event: PtyExitEvent) => void>();

  constructor(options: NativeClientOptions = {}) {
    this.desktopRoot = options.desktopRoot ?? resolveDesktopRoot();
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.explicitBinaryPath = options.binaryPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  getBinaryResolution() {
    return resolveNativeBinaryPath(this.desktopRoot, this.explicitBinaryPath, this.repoRoot);
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > MAX_STDERR_BYTES) {
      this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_BYTES);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private handleStdoutChunk(chunk: string): void {
    const maxStdoutBytes = 16 * 1024 * 1024;
    let searchFrom = 0;

    if (this.discardingOversizedStdoutLine) {
      const nlIdx = chunk.indexOf("\n", searchFrom);
      if (nlIdx === -1) {
        return;
      }
      this.discardingOversizedStdoutLine = false;
      searchFrom = nlIdx + 1;
    }

    while (searchFrom < chunk.length) {
      const nlIdx = chunk.indexOf("\n", searchFrom);
      if (nlIdx === -1) {
        const tail = searchFrom === 0 ? chunk : chunk.slice(searchFrom);
        if (this.stdoutBufferedLength + tail.length > maxStdoutBytes) {
          const preview =
            this.stdoutChunks.length > 0 ? this.stdoutChunks[0].slice(0, 200) : tail.slice(0, 200);
          this.warnMalformedStdoutLine(
            preview,
            `stdout frame exceeded ${maxStdoutBytes} bytes limit`
          );
          this.stdoutChunks = [];
          this.stdoutBufferedLength = 0;
          this.discardingOversizedStdoutLine = true;
          this.rejectAllPending(new Error("Native stdout buffer limit exceeded"));
          return;
        }
        if (tail.length > 0) {
          this.stdoutChunks.push(tail);
          this.stdoutBufferedLength += tail.length;
        }
        return;
      }

      const segmentLen = nlIdx - searchFrom;
      if (this.stdoutBufferedLength + segmentLen > maxStdoutBytes) {
        const preview =
          this.stdoutChunks.length > 0
            ? this.stdoutChunks[0].slice(0, 200)
            : chunk.slice(searchFrom, Math.min(nlIdx, searchFrom + 200));
        this.warnMalformedStdoutLine(
          preview,
          `stdout frame exceeded ${maxStdoutBytes} bytes limit`
        );
        this.stdoutChunks = [];
        this.stdoutBufferedLength = 0;
        this.rejectAllPending(new Error("Native stdout buffer limit exceeded"));
        searchFrom = nlIdx + 1;
        continue;
      }

      const rawLine =
        this.stdoutChunks.length > 0
          ? [...this.stdoutChunks, chunk.slice(searchFrom, nlIdx)].join("")
          : chunk.slice(searchFrom, nlIdx);
      this.stdoutChunks = [];
      this.stdoutBufferedLength = 0;
      searchFrom = nlIdx + 1;

      const trimmed = rawLine.replace(/\r$/, "").trim();
      if (trimmed) {
        this.handleLine(trimmed);
      }
    }
  }

  private warnMalformedStdoutLine(line: string, reason: string): void {
    const now = Date.now();
    if (
      this.lastMalformedStdoutWarnAt > 0 &&
      now - this.lastMalformedStdoutWarnAt < MALFORMED_STDOUT_WARN_THROTTLE_MS
    ) {
      this.suppressedMalformedStdoutCount += 1;
      return;
    }
    const suppressed = this.suppressedMalformedStdoutCount;
    this.suppressedMalformedStdoutCount = 0;
    this.lastMalformedStdoutWarnAt = now;
    const suppressedNote = suppressed > 0 ? ` (+${suppressed} suppressed)` : "";
    const preview = formatMalformedStdoutPreview(line);
    console.warn(
      "[NativeClient] Ignoring malformed stdout line",
      `(${reason})${suppressedNote}: ${preview}`
    );
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      this.warnMalformedStdoutLine(line, err instanceof Error ? err.message : "invalid JSON");
      return;
    }

    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      this.warnMalformedStdoutLine(line, "expected JSON object");
      return;
    }

    if (message.id !== undefined && message.id !== null) {
      const key = String(message.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);

      if (message.ok === true) {
        if (
          pending.method === "pty.spawn" &&
          message.result &&
          typeof message.result === "object" &&
          typeof (message.result as { id?: unknown }).id === "string"
        ) {
          this.activePtyIds.add((message.result as { id: string }).id);
        }
        pending.resolve(message.result);
      } else {
        const errText =
          typeof message.error === "string" && message.error.trim()
            ? message.error
            : `Native RPC method "${pending.method}" failed`;
        pending.reject(new Error(errText));
      }
      return;
    }

    if (message.event === "pty.data" && message.payload && typeof message.payload === "object") {
      const payload = message.payload as PtyDataEvent;
      for (const listener of [...this.ptyDataListeners]) {
        try {
          listener(payload);
        } catch {
          // catch-ok: 隔离单个 PTY 输出监听器异常，避免影响其余订阅方
        }
      }
      return;
    }

    if (message.event === "pty.exit" && message.payload && typeof message.payload === "object") {
      const payload = message.payload as PtyExitEvent;
      this.activePtyIds.delete(payload.id);
      this.emitPtyExit(payload);
    }
  }

  private emitPtyExit(payload: PtyExitEvent): void {
    for (const listener of [...this.ptyExitListeners]) {
      try {
        listener(payload);
      } catch {
        // catch-ok: 隔离单个 PTY 退出监听器异常，避免影响其余订阅方
      }
    }
  }

  private flushOrphanedPtys(code: number | null): void {
    if (this.activePtyIds.size === 0) return;
    const orphaned = [...this.activePtyIds];
    this.activePtyIds.clear();
    if (this.disposed) return;
    for (const id of orphaned) {
      this.emitPtyExit({ id, code });
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error("NativeClient has been disposed");
    }
    if (this.isRunning()) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      const resolution = this.getBinaryResolution();
      if (!resolution.path) {
        const expected = resolution.explicitMissing ?? resolution.candidates[0] ?? "equaxis-native";
        throw new Error(
          `equaxis-native binary not found (checked: ${expected}). Run "npm --prefix desktop run build:native" to compile it.`
        );
      }

      const binaryPath = resolution.path;
      this.stdoutChunks = [];
      this.stdoutBufferedLength = 0;
      this.discardingOversizedStdoutLine = false;
      this.stderrBuffer = "";
      this.lastMalformedStdoutWarnAt = 0;
      this.suppressedMalformedStdoutCount = 0;
      this.activeBinaryPath = binaryPath;

      const nativeEnv = await sanitizeNativeChildEnv(process.env, this.repoRoot);
      if (this.disposed) {
        throw new Error("NativeClient has been disposed");
      }
      const child = this.spawnImpl(binaryPath, [], {
        cwd: this.desktopRoot,
        env: nativeEnv,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });

      this.child = child;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      child.stdout.on("data", (data: string) => {
        this.handleStdoutChunk(data);
      });

      child.stderr.on("data", (data: string) => {
        this.appendStderr(data);
      });

      child.stdin.on("error", (err) => {
        if (this.child !== child) return;
        this.rejectAllPending(new Error(`Native engine stdin error: ${err.message}`));
      });

      const startupResult = await new Promise<Error | null>((resolve) => {
        let settled = false;
        let spawnTimer: ReturnType<typeof setTimeout> | null = null;
        const done = (err: Error | null) => {
          if (settled) return;
          settled = true;
          if (spawnTimer !== null) {
            clearTimeout(spawnTimer);
            spawnTimer = null;
          }
          resolve(err);
        };

        child.once("error", (err) => {
          if (this.child === child) {
            this.child = null;
          }
          const wrapped = new Error(`Failed to spawn equaxis-native (${binaryPath}): ${err.message}`);
          this.rejectAllPending(wrapped);
          this.flushOrphanedPtys(null);
          done(wrapped);
        });

        child.once("exit", (code, signal) => {
          if (this.child === child) {
            this.child = null;
          }
          const stderrNote = this.stderrBuffer.trim() ? ` | stderr: ${this.stderrBuffer.trim()}` : "";
          const exitErr = new Error(
            `equaxis-native exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrNote}`
          );
          this.rejectAllPending(exitErr);
          this.flushOrphanedPtys(typeof code === "number" ? code : null);
          done(exitErr);
        });

        // spawn 事件（Node 15+）或微延时确认未立即失败退出
        child.once("spawn", () => {
          spawnTimer = setTimeout(() => done(null), 15);
        });
      });

      if (startupResult) {
        throw startupResult;
      }
      if (this.disposed) {
        if (this.child === child) {
          this.child = null;
        }
        try {
          if (!child.stdin.destroyed) {
            child.stdin.end();
          }
        } catch {
          // catch-ok: 启动竞态销毁时 stdin 可能已关闭
        }
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          await killProcessTreeSafe(child.pid, { repoRoot: this.repoRoot });
        }
        throw new Error("NativeClient has been disposed");
      }
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = this.requestTimeoutMs
  ): Promise<T> {
    await this.ensureStarted();
    if (this.disposed) {
      throw new Error("NativeClient has been disposed");
    }
    const child = this.child;
    if (!child || !child.stdin.writable || child.stdin.destroyed) {
      throw new Error("equaxis-native process is not available");
    }

    const id = `rpc_${++this.nextRequestId}`;
    const payload = JSON.stringify({ id, method, params }) + "\n";

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const stderrNote = this.stderrBuffer.trim() ? ` (stderr: ${this.stderrBuffer.trim()})` : "";
        reject(new Error(`Native RPC "${method}" timed out after ${timeoutMs}ms${stderrNote}`));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer
      });

      try {
        const flushed = child.stdin.write(payload, "utf8");
        if (!flushed) {
          this.appendStderr(`[NativeClient] stdin backpressure on "${method}"\n`);
        }
      } catch (err) {
        this.appendStderr(`[NativeClient] write failed for "${method}": ${err instanceof Error ? err.message : "unknown"}\n`);
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
        }
        reject(new Error(`Native RPC "${method}" write failed`));
      }
    });
  }

  async health(): Promise<NativeHealthResult> {
    const resolution = this.getBinaryResolution();
    if (!resolution.path) {
      return {
        ok: false,
        engine: "unavailable",
        binaryPath: resolution.explicitMissing ?? resolution.candidates[0],
        error: "equaxis-native binary not built yet"
      };
    }

    const startedAt = performance.now();
    try {
      const res = await this.request<{ version?: string; engine?: string }>(
        "health.ping",
        {},
        HEALTH_PING_TIMEOUT_MS
      );
      const latencyMs = Number((performance.now() - startedAt).toFixed(2));
      return {
        ok: true,
        engine: "rust",
        binaryPath: this.activeBinaryPath ?? resolution.path,
        version: typeof res?.version === "string" ? res.version : "0.1.0",
        latencyMs
      };
    } catch (err) {
      this.appendStderr(`[NativeClient] health check failed: ${err instanceof Error ? err.message : "unknown"}\n`);
      return {
        ok: false,
        engine: "unavailable",
        binaryPath: this.activeBinaryPath ?? resolution.path,
        error: "Native engine health check failed"
      };
    }
  }

  async fsTree(params: { root: string; relPath?: string; depth?: number }): Promise<FileTreeNode[]> {
    const result = await this.request<FileTreeNode[] | { nodes?: FileTreeNode[] }>("fs.tree", params);
    if (Array.isArray(result)) return result;
    return Array.isArray(result?.nodes) ? result.nodes : [];
  }

  async fsSearch(params: { root: string; query: string; limit?: number }): Promise<FileSearchResult> {
    return await this.request<FileSearchResult>("fs.search", params);
  }

  async fsRead(params: { root: string; relPath: string; maxBytes?: number }): Promise<FileReadResult> {
    return await this.request<FileReadResult>("fs.read", params);
  }

  async fsWrite(params: { root: string; relPath: string; content: string; expectedHash?: string }): Promise<FileWriteResult> {
    return await this.request<FileWriteResult>("fs.write", params);
  }

  async gitStatus(params: { cwd: string }): Promise<GitStatusResult> {
    return await this.request<GitStatusResult>("git.status", params);
  }

  async gitDiff(params: { cwd: string; filePath?: string; staged?: boolean }): Promise<GitDiffResult> {
    return await this.request<GitDiffResult>("git.diff", params);
  }

  async gitWorktrees(params: { cwd: string }): Promise<GitWorktreeInfo[]> {
    const result = await this.request<GitWorktreeInfo[] | { worktrees?: GitWorktreeInfo[] }>(
      "git.worktrees",
      params
    );
    if (Array.isArray(result)) return result;
    return Array.isArray(result?.worktrees) ? result.worktrees : [];
  }

  async gitWorktreeCreate(params: { cwd: string; branch: string; dirName?: string; includeSync?: boolean }): Promise<GitWorktreeCreateResult> {
    return await this.request<GitWorktreeCreateResult>("git.worktree.create", params);
  }

  async gitWorktreeRemove(params: { cwd: string; worktreePath: string; force?: boolean }): Promise<{ ok: boolean }> {
    return await this.request<{ ok: boolean }>("git.worktree.remove", params);
  }

  async gitDiscard(params: { cwd: string; filePath: string }): Promise<{ ok: boolean }> {
    return await this.request<{ ok: boolean }>("git.discard", params);
  }

  async gitDiscardHunk(params: { cwd: string; filePath: string; hunkIndex: number; oldStart?: number; newStart?: number; staged?: boolean }): Promise<{ ok: boolean }> {
    return await this.request<{ ok: boolean }>("git.discardHunk", params);
  }

  async gitStageHunk(params: { cwd: string; filePath: string; hunkIndex: number; oldStart?: number; newStart?: number; staged?: boolean }): Promise<{ ok: boolean }> {
    return await this.request<{ ok: boolean }>("git.stageHunk", params);
  }

  /** 创建整仓影子快照（含 untracked 与 Bash 命令副作用） */
  async checkpointSnapshot(params: { cwd: string; shadowDir?: string; label?: string; maxFileBytes?: number }): Promise<ShadowCheckpointSnapshotResult> {
    return await this.request<ShadowCheckpointSnapshotResult>("checkpoint.snapshot", params);
  }

  /** 按时间倒序列出工作区影子快照元数据 */
  async checkpointList(params: { cwd: string; shadowDir?: string; limit?: number }): Promise<ShadowCheckpointListResult> {
    return await this.request<ShadowCheckpointListResult>("checkpoint.list", params);
  }

  /** 对比快照与当前工作区或另一快照之间的 Diff */
  async checkpointDiff(params: { cwd: string; from: string; to?: string; shadowDir?: string; maxDiffBytes?: number; maxFileBytes?: number }): Promise<ShadowCheckpointDiffResult> {
    return await this.request<ShadowCheckpointDiffResult>("checkpoint.diff", params);
  }

  /** 原子恢复工作区至目标影子快照（支持 dryRun） */
  async checkpointRestore(params: { cwd: string; id: string; dryRun?: boolean; previewHash?: string; shadowDir?: string; maxFileBytes?: number }): Promise<ShadowCheckpointRestoreResult> {
    const method = params.dryRun ? "checkpoint.restore" : "checkpoint.restoreVerified";
    return await this.request<ShadowCheckpointRestoreResult>(method, params);
  }

  async ptySpawn(params: { cwd: string; cols: number; rows: number; shell?: string }): Promise<PtySpawnResult> {
    return await this.request<PtySpawnResult>("pty.spawn", params);
  }

  async ptyWrite(params: { id: string; dataBase64: string }): Promise<void> {
    await this.request("pty.write", params);
  }

  async ptyResize(params: { id: string; cols: number; rows: number }): Promise<void> {
    await this.request("pty.resize", params);
  }

  async ptyKill(params: { id: string }): Promise<void> {
    try {
      await this.request("pty.kill", params);
    } finally {
      this.activePtyIds.delete(params.id);
    }
  }

  onPtyData(listener: (event: PtyDataEvent) => void): () => void {
    this.ptyDataListeners.add(listener);
    return () => { this.ptyDataListeners.delete(listener); };
  }

  onPtyExit(listener: (event: PtyExitEvent) => void): () => void {
    this.ptyExitListeners.add(listener);
    return () => {
      this.ptyExitListeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stdoutChunks = [];
    this.stdoutBufferedLength = 0;
    this.discardingOversizedStdoutLine = false;
    this.activePtyIds.clear();
    this.rejectAllPending(new Error("NativeClient disposed"));

    const child = this.child;
    this.child = null;
    if (!child) return;

    const pid = child.pid;
    try {
      // 关闭 stdin 触发 Rust 侧 stdin EOF 自动清理所有活跃 PTY
      if (!child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // catch-ok: 销毁原生客户端时 stdin 可能已随进程退出关闭
    }

    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolve();
        }, 300);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (child.exitCode === null && child.signalCode === null && pid) {
      await killProcessTreeSafe(pid, { repoRoot: this.repoRoot });
    }
  }
}
