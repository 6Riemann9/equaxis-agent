import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL, fileURLToPath } from "node:url";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";
import { killProcessTree, spawnTracked } from "#sandbox/process-tree";
import { assertPathInsideBase } from "#protocol/path-safety";
import { inspectHostCredentialPath, isOutsideWorkspace, matchProtectedPathWithRealpath, matchesProtectedPath } from "./policy.mjs";
import { ensurePiManagedToolBinary } from "./pi-adapter/index.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_MAX_LINE_CHARS = 500;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
const CANCEL_GRACE_MS = 350;
const MAX_BATCH_QUERIES = 20;
const MAX_RG_GROUP_CONCURRENCY = 4;

const ENV_TEMPLATE_RE = /(?:^|[\\/])[^\\/]*\.env\.(?:example|sample|template)$/i;

function normalizeSlashes(value) {
  return String(value ?? "").replaceAll("\\", "/");
}

function escapeRegExp(raw) {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateLineText(line, maxChars = DEFAULT_MAX_LINE_CHARS) {
  const str = String(line ?? "").replace(/\r?\n?$/, "");
  if (str.length <= maxChars) return { text: str, truncated: false };
  // 按 Unicode 码点截断，与 Rust `decoded.chars().take(max_line_chars)` 保持严格一致且绝不拆分 UTF-16 代理对
  let codePoints = 0;
  let utf16End = 0;
  for (const ch of str) {
    if (codePoints >= maxChars) {
      return { text: `${str.slice(0, utf16End)}... [truncated]`, truncated: true };
    }
    codePoints += 1;
    utf16End += ch.length;
  }
  return { text: str, truncated: false };
}

const RUST_SAFE_PUNCT_ESCAPES = new Set([
  "\\", ".", "+", "*", "?", "(", ")", "[", "]", "{", "}", "^", "$", "|", "-", "/"
]);

function isJsRegexEquivalentToRust(pattern, { ignoreCase = false } = {}) {
  if (/[\r\n]/.test(pattern)) return false;
  if (ignoreCase && /[^\x00-\x7f]/.test(pattern)) return false;
  if (pattern.includes("(?") || pattern.includes("[:")) return false;

  let inClass = false;
  let classStartIdx = -1;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (i + 1 >= pattern.length) return false;
      const esc = pattern[i + 1];
      if (!RUST_SAFE_PUNCT_ESCAPES.has(esc)) return false;
      i += 1;
      continue;
    }
    if (!inClass) {
      if (ch === "[") {
        inClass = true;
        classStartIdx = i;
      }
      continue;
    }
    // 字符类内若出现嵌套 `[` 或 Rust 集合操作符 `&&`/`--`/`~~`，语义与 JS 不同
    if (ch === "[") return false;
    const isLeadingClose =
      i === classStartIdx + 1 || (i === classStartIdx + 2 && pattern[classStartIdx + 1] === "^");
    if (ch === "]" && !isLeadingClose) {
      inClass = false;
      classStartIdx = -1;
      continue;
    }
    const next = pattern[i + 1];
    if ((ch === "&" && next === "&") || (ch === "-" && next === "-") || (ch === "~" && next === "~")) {
      return false;
    }
  }
  return true;
}

function compileJsMatchPredicate(pattern, { literal = false, ignoreCase = false } = {}) {
  if (literal) {
    if (/[\r\n]/.test(pattern)) return null;
    if (!ignoreCase) return (line) => line.includes(pattern);
    if (/[^\x00-\x7f]/.test(pattern)) return null;
    const re = new RegExp(escapeRegExp(pattern), "iu");
    return (line) => re.test(line);
  }
  if (!isJsRegexEquivalentToRust(pattern, { ignoreCase })) {
    return null;
  }
  const flags = ignoreCase ? "iu" : "u";
  try {
    const re = new RegExp(pattern, flags);
    return (line) => re.test(line);
  } catch {
    // catch-ok: 非标准 JS 正则语法将拆为独立单查询 rg 执行以保证 100% 语法兼容性
    return null;
  }
}

function hasBinaryNullByte(filePath, probeBytes = 8192) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(probeBytes);
    const bytesRead = fs.readSync(fd, buf, 0, probeBytes, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } catch {
    // catch-ok: 无法探针读取的文件交由 rg 自行判定或报错
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // catch-ok: 忽略探测句柄关闭错误
      }
    }
  }
}

function isRunnableFile(filePath, platform = process.platform) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    // catch-ok: 路径不可访问或无执行权限时视为不可用候选
    return false;
  }
}

function resolveExecutableOnPath(commandName, env = process.env, platform = process.platform) {
  const rawName = String(commandName ?? "").trim();
  if (!rawName || rawName.includes("/") || rawName.includes("\\")) return null;
  const pathEnv = env?.PATH ?? env?.Path ?? "";
  if (!pathEnv) return null;

  const hasExt = Boolean(path.extname(rawName));
  let candidates;
  if (platform === "win32") {
    if (hasExt) {
      candidates = [rawName];
    } else {
      const rawPathext = String(env?.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean);
      const exts = [".EXE", ...rawPathext.filter((ext) => ext.toUpperCase() !== ".EXE")];
      candidates = [...exts.map((ext) => `${rawName}${ext}`), rawName];
    }
  } else {
    candidates = [rawName];
  }

  for (const rawDir of String(pathEnv).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const fileName of candidates) {
      const cand = path.join(dir, fileName);
      if (isRunnableFile(cand, platform)) {
        return path.resolve(cand);
      }
    }
  }
  return null;
}

/**
 * 解析系统中可用的 ripgrep (`rg`) 可执行文件详情（返回绝对路径与来源模式，纯只读/零网络）。
 */
export function resolveRgBinaryInfo({
  rgPath,
  env = process.env,
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform
} = {}) {
  const explicit = rgPath?.trim() || env?.EQUAXIS_RG_BIN?.trim();
  if (explicit) {
    const hasSep = explicit.includes("/") || explicit.includes("\\");
    if (isRunnableFile(explicit, platform)) {
      return { binaryPath: path.resolve(explicit), mode: "explicit" };
    }
    if (!hasSep) {
      const viaPath = resolveExecutableOnPath(explicit, env, platform);
      if (viaPath) {
        return { binaryPath: viaPath, mode: "explicit-path" };
      }
    }
    return { binaryPath: null, mode: "missing", missingTarget: explicit };
  }

  const exeName = platform === "win32" ? "rg.exe" : "rg";
  const hasCustomEnv = Boolean(env && env !== process.env);
  const homeDir = hasCustomEnv
    ? (platform === "win32" ? (env.USERPROFILE || env.HOME || null) : (env.HOME || env.USERPROFILE || null))
    : os.homedir();
  const agentDirs = [
    env?.EQUAXIS_AGENT_DIR,
    env?.PI_CODING_AGENT_DIR,
    env?.EQUAXIS_HOME ? path.join(env.EQUAXIS_HOME, "agent") : null,
    homeDir ? path.join(homeDir, ".equaxis", "agent") : null,
    homeDir ? path.join(homeDir, ".pi", "agent") : null
  ].filter(Boolean);

  for (const dir of agentDirs) {
    const cand = path.join(String(dir), "bin", exeName);
    if (isRunnableFile(cand, platform)) {
      return { binaryPath: path.resolve(cand), mode: "agent-bin" };
    }
  }

  const onPath = resolveExecutableOnPath(exeName, env, platform) || resolveExecutableOnPath("rg", env, platform);
  if (onPath) {
    return { binaryPath: onPath, mode: "path" };
  }

  const fallbackBin = path.join(repoRoot, "node_modules", ".bin", exeName);
  if (isRunnableFile(fallbackBin, platform)) {
    return { binaryPath: path.resolve(fallbackBin), mode: "node-modules" };
  }
  return { binaryPath: null, mode: "missing" };
}

/**
 * 解析系统中可用的 ripgrep (`rg`) 可执行文件路径（纯只读/零网络探测，避免隔离测试误触发下载）。
 */
export function resolveRgBinary(options = {}) {
  return resolveRgBinaryInfo(options).binaryPath;
}

/**
 * 异步尝试（含必要时通过 Pi tools-manager）解析 `rg` 路径；离线模式下绝不联网。
 */
export async function ensureRgBinary(options = {}) {
  const local = resolveRgBinary(options);
  if (local) return local;
  const offlineEnv = (options.env ?? process.env)?.PI_OFFLINE === "1";
  if (options.offline === true || offlineEnv) return null;
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const resolved = await ensurePiManagedToolBinary("rg", { repoRoot });
  if (!resolved) return null;
  return resolveRgBinary({ ...options, rgPath: resolved }) || resolved;
}

/**
 * 检查相对路径是否命中受保护路径（放行 `.env.example/.sample/.template` 模板文件）。
 */
function isProtectedRelPath(relPath, protectPaths = []) {
  if (!Array.isArray(protectPaths) || protectPaths.length === 0) return false;
  const normalized = normalizeSlashes(relPath).replace(/^\.\//, "");
  if (!normalized || ENV_TEMPLATE_RE.test(normalized)) return false;
  return Boolean(matchesProtectedPath(normalized, protectPaths));
}

/**
 * 将工作区 `protectPaths` 转为 `rg --glob` 负向排除规则（严禁加入正向 glob 以免触发 rg 白名单模式）。
 */
export function buildProtectExcludeGlobs(protectPaths = []) {
  const globs = [];
  if (!Array.isArray(protectPaths)) return globs;
  const seen = new Set();
  for (const raw of protectPaths) {
    const clean = normalizeSlashes(String(raw ?? "").trim()).replace(/^\.\//, "");
    if (!clean) continue;
    const add = (g) => {
      if (!seen.has(g)) {
        seen.add(g);
        globs.push(g);
      }
    };
    if (clean === ".env") {
      for (const envGlob of [
        "!**/.env",
        "!**/.env.local",
        "!**/.env.production",
        "!**/.env.development",
        "!**/.env.staging",
        "!**/.env.test",
        "!**/.env.secret",
        "!**/.env.prod",
        "!**/.env.dev",
        "!**/.env.*.local"
      ]) {
        add(envGlob);
      }
      continue;
    }
    if (clean.startsWith("*.")) {
      add(`!**/${clean}`);
      continue;
    }
    add(`!**/${clean}`);
    add(`!**/${clean}/**`);
  }
  return globs;
}

function safeResolveSearchTarget(rootDir, rawTargetPath) {
  try {
    const resolved = assertPathInsideBase(rawTargetPath, rootDir);
    return { ok: true, ...resolved };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 逐项校验批量搜索查询是否符合宿主机凭据防护、受保护路径与工作区隔离策略。
 */
export function validateBatchQueryGovernance(query, { cwd, protectPaths = [] } = {}) {
  if (!query || typeof query !== "object") {
    return { allowed: false, ruleId: "search.invalid_query", reason: "Query entry must be an object" };
  }
  const pattern = String(query.pattern ?? "");
  if (!pattern || pattern.includes("\0")) {
    return { allowed: false, ruleId: "search.invalid_pattern", reason: "Search pattern must be a non-empty valid string" };
  }

  const candidates = [
    { field: "path", val: query.path },
    { field: "glob", val: query.glob }
  ];
  for (const { field, val } of candidates) {
    if (val === undefined || val === null) continue;
    const str = String(val);
    if (str.includes("\0")) {
      return { allowed: false, ruleId: "search.null_byte", reason: `Invalid NUL byte in ${field}` };
    }
    if (!str.trim()) continue;
    const credHit = inspectHostCredentialPath(str, cwd);
    if (credHit) {
      return {
        allowed: false,
        ruleId: "policy.credential_path_blocked",
        reason: `Host credential path access blocked: ${credHit.pattern}`
      };
    }
    const cleanCheck = str.replace(/^!+/, "");
    if (cleanCheck) {
      const protHit = matchProtectedPathWithRealpath(cleanCheck, protectPaths, cwd, { exemptEnvTemplate: true });
      if (protHit) {
        return {
          allowed: false,
          ruleId: "fs.protected_path",
          reason: `Protected path access denied: ${protHit}`
        };
      }
    }
  }

  if (typeof query.path === "string" && query.path.trim()) {
    const rawPath = query.path.trim();
    const safeCheck = safeResolveSearchTarget(cwd, rawPath);
    if (!safeCheck.ok || isOutsideWorkspace(rawPath, cwd)) {
      return {
        allowed: false,
        ruleId: "fs.outside_workspace",
        reason: safeCheck.reason || `Search path escapes workspace root: ${rawPath}`
      };
    }
    if (safeCheck.realPath) {
      const realCredHit = inspectHostCredentialPath(safeCheck.realPath, cwd);
      if (realCredHit) {
        return {
          allowed: false,
          ruleId: "policy.credential_path_blocked",
          reason: `Host credential path access blocked: ${realCredHit.pattern}`
        };
      }
      let realRoot = path.resolve(cwd);
      try {
        realRoot = fs.realpathSync.native(realRoot);
      } catch {
        // catch-ok: 工作区根目录不可解析 realpath 时回退到 path.resolve
      }
      const realRel = path.relative(realRoot, safeCheck.realPath);
      if (realRel && realRel !== "." && !ENV_TEMPLATE_RE.test(realRel)) {
        const realProtHit = matchesProtectedPath(realRel, protectPaths);
        if (realProtHit) {
          return {
            allowed: false,
            ruleId: "fs.protected_path",
            reason: `Protected path access denied: ${realProtHit}`
          };
        }
      }
    }
  }

  return { allowed: true };
}

function toRelativeTargetForNative(rootDir, rawTargetPath) {
  if (typeof rawTargetPath !== "string" || !rawTargetPath.trim() || rawTargetPath.trim() === ".") {
    return undefined;
  }
  const resolved = safeResolveSearchTarget(rootDir, rawTargetPath.trim());
  if (!resolved.ok) {
    throw new Error(resolved.reason || `Target path escapes root: ${rawTargetPath}`);
  }
  return resolved.relPath === "." ? "." : resolved.relPath;
}

/**
 * 常驻 `equaxis-native` 搜索客户端：复用单一 NDJSON-RPC 子进程，支持 `rpc.cancel` 与严格 No-Replay。
 */
export class ResidentNativeSearchClient {
  constructor(options = {}) {
    this.repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
    this.explicitBinaryPath = options.binaryPath ?? options.explicitPath;
    this.idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) ? Number(options.idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS;
    this.requestTimeoutMs = Number.isFinite(options.requestTimeoutMs)
      ? Math.max(50, Number(options.requestTimeoutMs))
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.idleTimer = null;
    this.disposed = false;
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed);
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  scheduleIdleShutdown() {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.pending.size > 0 || !this.isRunning()) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        void this.stopChild();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  }

  async stopChild() {
    this.clearIdleTimer();
    const proc = this.child;
    const rl = this.rl;
    this.child = null;
    this.rl = null;
    if (rl) {
      try {
        rl.close();
      } catch {
        // catch-ok: 关闭已销毁子进程的 stdout readline 忽略流关闭错误
      }
    }
    const exitWait =
      proc && proc.exitCode === null && proc.signalCode === null && typeof proc.once === "function"
        ? new Promise((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(done, 500);
            proc.once("exit", done);
            proc.once("close", done);
          })
        : Promise.resolve();
    if (proc) {
      try {
        proc.stdin?.end?.();
        proc.stdin?.destroy?.();
      } catch {
        // catch-ok: 停止常驻搜索子进程时 stdin 可能已关闭
      }
    }
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      await killProcessTree(proc.pid);
    }
    await exitWait;
    if (proc) {
      try {
        proc.stdout?.destroy?.();
        proc.stderr?.destroy?.();
      } catch {
        // catch-ok: 停止常驻搜索子进程后销毁 stdio 流忽略已关闭错误
      }
    }
  }

  ensureStarted() {
    if (this.disposed) {
      throw new Error("ResidentNativeSearchClient has been disposed");
    }
    if (this.isRunning()) return this.child;

    const resolution = resolveNativeAccelerator({
      repoRoot: this.repoRoot,
      explicitPath: this.explicitBinaryPath
    });
    if (!resolution.available || !resolution.binaryPath) {
      const err = new Error("equaxis-native binary is unavailable");
      err.code = "NATIVE_UNAVAILABLE";
      throw err;
    }

    const child = spawnTracked({
      command: resolution.binaryPath,
      args: ["--stdio"],
      options: { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false },
      label: "equaxis-native-search",
      ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {})
    });
    this.child = child;

    const rl = createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        // catch-ok: 忽略非 JSON 诊断行，避免损坏常驻通道
        return;
      }
      const entry = this.pending.get(msg?.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      entry.cleanup();
      this.scheduleIdleShutdown();
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(String(msg.error || `Native RPC failed (${entry.method})`)));
    });

    let stderrTail = "";
    child.stderr?.on("data", (chunk) => {
      if (stderrTail.length < 2048) stderrTail += String(chunk);
    });

    const handleExit = (errOrReason) => {
      if (this.child !== child) return;
      this.clearIdleTimer();
      this.child = null;
      if (this.rl === rl) {
        try {
          rl.close();
        } catch {
          // catch-ok: 进程退出收尾忽略 readline 关闭异常
        }
        this.rl = null;
      }
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
      const err = new Error(`equaxis-native exited (${errOrReason})${detail}`);
      err.code = "NATIVE_EXITED";
      // 严格 No-Replay：拒绝在途全部请求，绝不自动重放
      this.rejectAllPending(err);
    };

    child.stdin?.on?.("error", (err) => handleExit(err?.message ?? "stdin error"));
    child.once("error", (err) => handleExit(err?.message ?? "spawn error"));
    child.once("exit", (code, sig) => handleExit(`code=${code ?? "null"}, signal=${sig ?? "null"}`));
    return child;
  }

  sendRawFrame(payload) {
    if (!this.isRunning() || !this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      // catch-ok: stdin 写入失败将由进程退出监听器拒绝在途请求
      return false;
    }
  }

  async request(method, params, { signal, timeoutMs } = {}) {
    if (signal?.aborted) {
      return { ok: false, cancelled: true, error: "Search cancelled", results: [], matches: [] };
    }
    const child = this.ensureStarted();
    this.clearIdleTimer();
    const id = `cs-${this.nextId++}`;
    const cancelId =
      method === "fs.grep" || method === "fs.grepBatch"
        ? params?.cancelId || `cancel-${id}`
        : undefined;
    const wireParams = cancelId ? { ...params, cancelId } : params;
    const effectiveTimeout = Number.isFinite(timeoutMs) ? Number(timeoutMs) : this.requestTimeoutMs;

    return await new Promise((resolve, reject) => {
      let settled = false;
      let abortGraceTimer = null;
      // 在途超时计时器严禁 .unref()，避免 Node 22.19 事件循环提前排空
      const timer = effectiveTimeout > 0
        ? setTimeout(() => {
            if (cancelId) {
              this.sendRawFrame({ id: `to-${id}`, method: "rpc.cancel", params: { cancelId } });
            }
            this.pending.delete(id);
            cleanup();
            this.scheduleIdleShutdown();
            reject(new Error(`Native search "${method}" timed out after ${effectiveTimeout}ms`));
          }, effectiveTimeout)
        : null;

      const onAbort = () => {
        if (settled) return;
        if (cancelId) {
          this.sendRawFrame({ id: `cancel-${id}`, method: "rpc.cancel", params: { cancelId } });
        }
        abortGraceTimer = setTimeout(() => {
          if (settled) return;
          this.pending.delete(id);
          cleanup();
          this.scheduleIdleShutdown();
          resolve({ ok: false, cancelled: true, error: "Search cancelled", results: [], matches: [] });
        }, CANCEL_GRACE_MS);
      };

      const cleanup = () => {
        settled = true;
        if (timer) clearTimeout(timer);
        if (abortGraceTimer) clearTimeout(abortGraceTimer);
        signal?.removeEventListener("abort", onAbort);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { method, resolve, reject, cleanup });

      if (!child.stdin?.writable || !this.sendRawFrame({ id, method, params: wireParams })) {
        this.pending.delete(id);
        cleanup();
        this.scheduleIdleShutdown();
        reject(new Error(`Failed to write "${method}" frame to equaxis-native`));
      }
    });
  }

  async dispose() {
    this.disposed = true;
    const err = new Error("ResidentNativeSearchClient disposed");
    err.code = "DISPOSED";
    this.rejectAllPending(err);
    await this.stopChild();
  }
}

let sharedClient = null;

export function getSharedResidentSearchClient(options = {}) {
  if (!sharedClient || sharedClient.disposed) {
    sharedClient = new ResidentNativeSearchClient(options);
  }
  return sharedClient;
}

export async function disposeResidentSearchClient() {
  if (sharedClient) {
    const target = sharedClient;
    sharedClient = null;
    await target.dispose();
  }
}

function normalizeOptionalBoundedInt(raw, min, max) {
  if (raw === undefined || raw === null) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function finalizeRgMatchedLines(rawLines, query, resolvedId = query.id) {
  const limit = normalizeOptionalBoundedInt(query.limit, 1, 2000) ?? DEFAULT_LIMIT;
  const maxBytes = normalizeOptionalBoundedInt(query.maxBytes, 512, 1024 * 1024) ?? DEFAULT_MAX_BYTES;
  const maxLineChars = normalizeOptionalBoundedInt(query.maxLineChars, 40, 4000) ?? DEFAULT_MAX_LINE_CHARS;
  const context = normalizeOptionalBoundedInt(query.context, 0, 20) ?? 0;

  const matches = [];
  const matchedFiles = new Set();
  let matchCount = 0;
  let limitHit = false;
  let matchLimitReached = false;
  let lastFile = "";
  let trailingEnd = 0;
  let outputBytes = 0;
  let byteTruncated = false;
  let linesTruncated = false;

  const sorted = [...rawLines].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line);
  for (const hit of sorted) {
    const emitAsMatch = !limitHit ? hit.isMatch : false;
    const inWindow = !limitHit || (hit.file === lastFile && hit.line <= trailingEnd);
    if (inWindow) {
      const { text, truncated } = truncateLineText(hit.text, maxLineChars);
      const lineBytes = Buffer.byteLength(`${hit.file}:${hit.line}: ${text}\n`, "utf8");
      if (matches.length > 0 && outputBytes + lineBytes > maxBytes) {
        byteTruncated = true;
        break;
      }
      outputBytes += lineBytes;
      if (truncated) linesTruncated = true;
      if (emitAsMatch) {
        matchCount += 1;
        matchedFiles.add(hit.file);
      }
      matches.push({ file: hit.file, line: hit.line, text, isMatch: emitAsMatch });
    }
    if (!limitHit) {
      if (hit.isMatch && matchCount >= limit) {
        limitHit = true;
        lastFile = hit.file;
        trailingEnd = hit.line + context;
      }
      continue;
    }
    if (hit.isMatch) matchLimitReached = true;
    if (matchLimitReached && !(inWindow && hit.line < trailingEnd)) break;
  }

  return {
    id: resolvedId ?? "q1",
    ok: true,
    matches,
    matchCount,
    filesMatched: matchedFiles.size,
    filesScanned: 0,
    truncated: byteTruncated || matchLimitReached,
    matchLimitReached,
    linesTruncated,
    cancelled: false
  };
}

function decodeRgTextField(field) {
  if (typeof field?.text === "string") return field.text;
  if (typeof field?.bytes === "string") return Buffer.from(field.bytes, "base64").toString("utf8");
  return "";
}

async function runRgGroup(group, rgBin, rootDir, protectGlobs, protectPaths = [], signal = undefined, spawnImpl = undefined) {
  const start = performance.now();
  if (signal?.aborted) {
    return group.items.map((item) => ({ id: item.id, ok: false, cancelled: true, error: "Search cancelled", matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, elapsedMs: 0 }));
  }

  const targetAbs = group.targetAbs;
  const isDir = group.isDir;
  const opts = group.opts;
  const args = ["--no-config", "--json", "--line-number", "--color=never", "--crlf"];
  if (opts.hidden !== false) args.push("--hidden");
  if (opts.respectGitignore === false) args.push("--no-ignore");
  else args.push("--no-require-git");
  if (opts.ignoreCase) args.push("--ignore-case");
  if (opts.literal) args.push("--fixed-strings");
  if (opts.context > 0) args.push("--context", String(opts.context));
  if (opts.glob) args.push("--glob", opts.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
  if (isDir) {
    args.push("--glob", "!.git", "--glob", "!.git/**");
    for (const pg of protectGlobs) args.push("--glob", pg);
  }
  for (const item of group.items) args.push("-e", item.pattern);
  args.push("--", isDir ? "." : targetAbs);

  const buckets = group.items.map(() => []);
  const rawEvents = [];
  const skipExplicitBinary = !isDir && hasBinaryNullByte(targetAbs);

  return await new Promise((resolve) => {
    let settled = false;
    let aborted = false;
    let stderr = "";
    const child = spawnTracked({
      command: rgBin,
      args,
      options: { cwd: isDir ? targetAbs : path.dirname(targetAbs), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false },
      label: "equaxis-rg-batch",
      ...(spawnImpl ? { spawnImpl } : {})
    });
    const rl = createInterface({ input: child.stdout });
    const cleanup = () => {
      try {
        rl.close();
      } catch {
        // catch-ok: rg 输出流结束时安全关闭 readline
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      aborted = true;
      if (child?.pid && child.exitCode === null) {
        void killProcessTree(child.pid).catch(() => {
          // catch-ok: 中止 rg 进程树失败不影响向上收敛取消态
        });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr?.on("data", (c) => {
      if (stderr.length < 4096) stderr += String(c);
    });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        // catch-ok: 忽略非 JSON 行
        return;
      }
      if (ev.type !== "match" && ev.type !== "context") return;
      const rawPath = decodeRgTextField(ev.data?.path);
      const lineNum = ev.data?.line_number;
      if (!rawPath || typeof lineNum !== "number") return;
      const resolvedAbs = isDir ? path.resolve(targetAbs, rawPath) : targetAbs;
      const file = isDir
        ? normalizeSlashes(path.relative(targetAbs, resolvedAbs))
        : path.basename(targetAbs);
      const relFromRoot = normalizeSlashes(path.relative(rootDir, resolvedAbs));
      if (isProtectedRelPath(relFromRoot, protectPaths)) return;
      if (skipExplicitBinary) return;
      const text = decodeRgTextField(ev.data?.lines).replace(/\r?\n?$/, "");
      rawEvents.push({ file, line: lineNum, text, isMatch: ev.type === "match" });
    });

    const finish = (items) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(items);
    };

    child.once("error", (err) => {
      finish(group.items.map((item) => ({ id: item.id, ok: false, error: `Failed to run rg: ${err.message}`, matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, cancelled: false, elapsedMs: 0 })));
    });
    child.once("close", (code) => {
      const elapsedMs = Number((performance.now() - start).toFixed(2));
      if (aborted) {
        finish(group.items.map((item) => ({ id: item.id, ok: false, cancelled: true, error: "Search cancelled", matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, elapsedMs })));
        return;
      }
      if (code !== 0 && code !== 1) {
        // 局部失败隔离：合并组中包含非标准正则导致 rg 整体报错时，拆分为单查询逐条执行以免连坐有效查询
        if (group.items.length > 1) {
          void Promise.all(
            group.items.map((item) =>
              runRgGroup({ targetAbs, isDir, opts, items: [item] }, rgBin, rootDir, protectGlobs, protectPaths, signal, spawnImpl)
            )
          ).then((chunks) => finish(chunks.flat()));
          return;
        }
        const msg = stderr.trim() || `ripgrep exited with code ${code}`;
        finish(group.items.map((item) => ({ id: item.id, ok: false, error: msg, matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, cancelled: false, elapsedMs })));
        return;
      }
      if (group.items.length === 1) {
        const only = group.items[0];
        finish([{ ...finalizeRgMatchedLines(rawEvents, only.raw, only.id), elapsedMs }]);
        return;
      }
      // 重叠模式与重复 ID 均按组内位置下标精确归属：严禁以 id 建桶以免同 ID 相互污染
      for (const ev of rawEvents) {
        if (!ev.isMatch) continue;
        for (let idx = 0; idx < group.items.length; idx += 1) {
          const item = group.items[idx];
          if (item.matcher(ev.text)) buckets[idx].push({ file: ev.file, line: ev.line, text: ev.text, isMatch: true });
        }
      }
      finish(group.items.map((item, idx) => ({ ...finalizeRgMatchedLines(buckets[idx], item.raw, item.id), elapsedMs })));
    });
  });
}

/**
 * 单进程多 `-e` `rg` 对照/降级批量检索实现：
 * - 不同范围/选项按组受控并发；
 * - 重复 `id` 允许存在并按输入下标（`index`）独立归属；
 * - 显式单文件 `path` 优先于 `glob`（遵循 ripgrep CLI 契约，无效 `glob` 仍报错，`protectPaths` 仍强拦截）。
 */
export async function runSingleProcessRgBatch(params, options = {}) {
  const start = performance.now();
  const cwd = path.resolve(params?.root ?? params?.cwd ?? process.cwd());
  let realRoot = cwd;
  try {
    realRoot = fs.realpathSync.native(cwd);
  } catch {
    // catch-ok: 工作区根目录不可解析 realpath 时回退到 path.resolve
  }
  const queries = Array.isArray(params?.queries) ? params.queries : [];
  const rgBin = await ensureRgBinary(options);
  if (!rgBin) {
    throw new Error("ripgrep (rg) binary is not available");
  }
  const protectPaths = options.protectPaths ?? params?.protectPaths ?? [];
  const protectGlobs = buildProtectExcludeGlobs(protectPaths);
  const ordered = new Array(queries.length);
  const groups = new Map();

  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i];
    const qId = String(q.id || `q${i + 1}`);
    const pattern = String(q.pattern ?? "");
    if (!pattern) {
      ordered[i] = { id: qId, ok: false, error: "Pattern must not be empty", matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, cancelled: false, elapsedMs: 0 };
      continue;
    }
    const relOrSub = typeof q.path === "string" && q.path.trim() ? q.path.trim() : ".";
    const resolvedTarget = safeResolveSearchTarget(cwd, relOrSub);
    if (!resolvedTarget.ok || !fs.existsSync(resolvedTarget.realPath)) {
      ordered[i] = { id: qId, ok: false, error: resolvedTarget.reason || `Path not found: ${relOrSub}`, matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, cancelled: false, elapsedMs: 0 };
      continue;
    }
    const isDir = fs.statSync(resolvedTarget.realPath).isDirectory();
    if (!isDir) {
      const relFromRoot = normalizeSlashes(path.relative(realRoot, resolvedTarget.realPath));
      if (isProtectedRelPath(relFromRoot, protectPaths)) {
        ordered[i] = { id: qId, ok: false, error: `Path excluded by protectPaths: '${relOrSub}'`, matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, cancelled: false, elapsedMs: 0 };
        continue;
      }
    }
    const ignoreCase = Boolean(q.ignoreCase);
    const literal = Boolean(q.literal);
    const context = normalizeOptionalBoundedInt(q.context, 0, 20) ?? 0;
    const respectGitignore = q.respectGitignore !== false;
    const hidden = q.hidden !== false;
    const glob = typeof q.glob === "string" && q.glob.trim() ? q.glob.trim() : "";
    const matcher = compileJsMatchPredicate(pattern, { literal, ignoreCase });
    const canCombine = Boolean(matcher) && context === 0;
    const groupKey = canCombine
      ? JSON.stringify([resolvedTarget.realPath, isDir, glob, ignoreCase, literal, respectGitignore, hidden])
      : `solo:${i}`;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, { targetAbs: resolvedTarget.realPath, isDir, opts: { glob, ignoreCase, literal, context, respectGitignore, hidden }, items: [] });
    }
    groups.get(groupKey).items.push({ index: i, id: qId, pattern, matcher, raw: q });
  }

  const groupList = [...groups.values()];
  let cursor = 0;
  async function worker() {
    while (cursor < groupList.length) {
      const grp = groupList[cursor++];
      const resItems = await runRgGroup(grp, rgBin, realRoot, protectGlobs, protectPaths, options.signal, options.spawnImpl);
      grp.items.forEach((item, idx) => {
        ordered[item.index] = resItems[idx];
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_RG_GROUP_CONCURRENCY, Math.max(1, groupList.length)) }, worker));

  const elapsedMs = Number((performance.now() - start).toFixed(2));
  return {
    results: ordered,
    filesScanned: 0,
    cancelled: Boolean(options.signal?.aborted || ordered.some((r) => r?.cancelled)),
    elapsedMs,
    engine: "rg"
  };
}

/**
 * 统一受控批量内容检索入口（逐项策略校验 + 常驻 Rust Native / 单进程多 -e rg）。
 * 契约：
 * - 重复 `id` 允许存在，按查询输入位置顺序独立归属、互不串桶；
 * - 显式指定单文件 `path` 优先于 `glob`（无效 `glob` 仍报错），`protectPaths` 与工作区边界始终优先拦截。
 */
export async function executeContentSearchBatch(params = {}, options = {}) {
  const start = performance.now();
  const cwd = path.resolve(params.cwd ?? params.root ?? process.cwd());
  const queries = Array.isArray(params.queries) ? params.queries : [];
  if (queries.length === 0 || queries.length > MAX_BATCH_QUERIES) {
    throw new Error(`queries must contain between 1 and ${MAX_BATCH_QUERIES} items`);
  }

  const protectPaths = Array.isArray(params.protectPaths) ? params.protectPaths : [];
  const requestedEngine = params.engine ?? "auto";
  if (!["auto", "native", "rg"].includes(requestedEngine)) {
    throw new Error(`Unsupported search engine: ${String(requestedEngine)}`);
  }

  let effectiveEngine = requestedEngine;
  if (requestedEngine === "auto") {
    const res = resolveNativeAccelerator(options.nativeOptions ?? { repoRoot: options.repoRoot ?? DEFAULT_REPO_ROOT });
    effectiveEngine = res.available ? "native" : "rg";
  } else if (requestedEngine === "native") {
    const res = resolveNativeAccelerator(options.nativeOptions ?? { repoRoot: options.repoRoot ?? DEFAULT_REPO_ROOT });
    if (!res.available && !options.client) {
      const err = new Error("equaxis-native binary is unavailable for engine=\"native\"");
      err.code = "NATIVE_UNAVAILABLE";
      throw err;
    }
  }

  const ordered = new Array(queries.length);
  const allowedQueries = [];
  for (let i = 0; i < queries.length; i += 1) {
    const rawQ = queries[i] ?? {};
    const id = String(rawQ.id || `q${i + 1}`);
    const gov = validateBatchQueryGovernance(rawQ, { cwd, protectPaths });
    if (!gov.allowed) {
      ordered[i] = {
        id,
        ok: false,
        blocked: true,
        ruleId: gov.ruleId,
        error: gov.reason,
        matches: [],
        matchCount: 0,
        filesMatched: 0,
        filesScanned: 0,
        truncated: false,
        matchLimitReached: false,
        linesTruncated: false,
        cancelled: false,
        elapsedMs: 0
      };
      continue;
    }
    allowedQueries.push({ originalIndex: i, id, rawQ });
  }

  let filesScanned = 0;
  let cancelled = Boolean(options.signal?.aborted);
  if (allowedQueries.length > 0 && !cancelled) {
    if (effectiveEngine === "native") {
      const client = options.client ?? getSharedResidentSearchClient({ repoRoot: options.repoRoot ?? DEFAULT_REPO_ROOT, ...(options.nativeOptions ?? {}) });
      const wireQueries = allowedQueries.map(({ id, rawQ }) => {
        const relPath = toRelativeTargetForNative(cwd, rawQ.path);
        const context = normalizeOptionalBoundedInt(rawQ.context, 0, 20);
        const limit = normalizeOptionalBoundedInt(rawQ.limit, 1, 2000);
        const maxBytes = normalizeOptionalBoundedInt(rawQ.maxBytes, 512, 1024 * 1024);
        const maxLineChars = normalizeOptionalBoundedInt(rawQ.maxLineChars, 40, 4000);
        return {
          id,
          pattern: String(rawQ.pattern),
          ...(relPath !== undefined ? { path: relPath } : {}),
          ...(rawQ.glob !== undefined ? { glob: rawQ.glob } : {}),
          ...(rawQ.ignoreCase !== undefined ? { ignoreCase: Boolean(rawQ.ignoreCase) } : {}),
          ...(rawQ.literal !== undefined ? { literal: Boolean(rawQ.literal) } : {}),
          ...(context !== undefined ? { context } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(maxLineChars !== undefined ? { maxLineChars } : {}),
          ...(protectPaths.length > 0 ? { excludePaths: protectPaths } : {}),
          ...(rawQ.respectGitignore !== undefined ? { respectGitignore: Boolean(rawQ.respectGitignore) } : {}),
          ...(rawQ.hidden !== undefined ? { hidden: Boolean(rawQ.hidden) } : {})
        };
      });
      const nativeRes = await client.request("fs.grepBatch", { root: cwd, queries: wireQueries }, { signal: options.signal, timeoutMs: options.timeoutMs });
      filesScanned = Number(nativeRes?.filesScanned ?? 0);
      cancelled = Boolean(nativeRes?.cancelled);
      const nativeItems = Array.isArray(nativeRes?.results) ? nativeRes.results : [];
      allowedQueries.forEach((entry, idx) => {
        ordered[entry.originalIndex] = nativeItems[idx] ?? { id: entry.id, ok: false, error: "Search cancelled or incomplete", matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, cancelled };
      });
    } else {
      const rgRes = await runSingleProcessRgBatch(
        { root: cwd, queries: allowedQueries.map(({ id, rawQ }) => ({ ...rawQ, id })) },
        { rgPath: options.rgPath, protectPaths, signal: options.signal, offline: options.offline, ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}) }
      );
      cancelled = Boolean(rgRes?.cancelled);
      allowedQueries.forEach((entry, idx) => {
        ordered[entry.originalIndex] = rgRes.results[idx];
      });
    }
  }

  for (let i = 0; i < queries.length; i += 1) {
    if (!ordered[i]) {
      const id = String(queries[i]?.id || `q${i + 1}`);
      ordered[i] = { id, ok: false, cancelled: true, error: "Search cancelled", matches: [], matchCount: 0, filesMatched: 0, filesScanned: 0, truncated: false, matchLimitReached: false, linesTruncated: false, elapsedMs: 0 };
    }
  }

  const response = {
    ok: !cancelled,
    cancelled: Boolean(cancelled),
    engine: effectiveEngine === "native" ? "rust-native" : "rg",
    cwd,
    results: ordered,
    summary: {
      queryCount: queries.length,
      succeededCount: ordered.filter((r) => r.ok).length,
      failedCount: ordered.filter((r) => !r.ok && !r.blocked && !r.cancelled).length,
      blockedCount: ordered.filter((r) => r.blocked).length,
      cancelledCount: ordered.filter((r) => r.cancelled).length,
      totalMatches: ordered.reduce((acc, r) => acc + (r.matchCount ?? 0), 0),
      filesScanned,
      outputBytes: 0,
      elapsedMs: Number((performance.now() - start).toFixed(2))
    }
  };
  const formatted = formatBatchSearchOutput(response, queries);
  response.summary.outputBytes = Buffer.byteLength(formatted, "utf8");
  return { ...response, text: formatted };
}

/**
 * 格式化批量内容检索结果为带分节头的清晰文本，方便模型定位及 Context Hygiene 建索引。
 */
export function formatBatchSearchOutput(batchResult, rawQueries = []) {
  const sections = [];
  for (let i = 0; i < batchResult.results.length; i += 1) {
    const item = batchResult.results[i];
    const pattern = rawQueries[i]?.pattern ?? "";
    const statusLabel = item.blocked
      ? "BLOCKED"
      : item.cancelled
        ? "CANCELLED"
        : !item.ok
          ? "ERROR"
          : item.matchCount === 0
            ? "0 matches"
            : `${item.matchCount} matches in ${item.filesMatched} files${item.truncated ? ", truncated" : ""}`;
    const header = `=== [${item.id}] ${JSON.stringify(pattern)} (${statusLabel}) ===`;
    if (!item.ok) {
      sections.push(`${header}\n${item.error || "Search failed"}`);
      continue;
    }
    if (item.matches.length === 0) {
      sections.push(`${header}\nNo matches found`);
      continue;
    }
    const lines = item.matches.map((m) => (m.isMatch ? `${m.file}:${m.line}: ${m.text}` : `${m.file}-${m.line}- ${m.text}`));
    const notes = [];
    if (item.matchLimitReached) notes.push("[match limit reached]");
    if (item.linesTruncated) notes.push("[some long lines truncated]");
    sections.push(`${header}\n${lines.join("\n")}${notes.length ? `\n${notes.join(" ")}` : ""}`);
  }
  const s = batchResult.summary;
  sections.push(`[grep_batch engine=${batchResult.engine} queries=${s.queryCount} ok=${s.succeededCount} blocked=${s.blockedCount} failed=${s.failedCount} elapsed=${s.elapsedMs}ms]`);
  return sections.join("\n\n");
}
