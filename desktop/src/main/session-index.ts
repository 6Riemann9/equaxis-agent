import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { atomicWriteJsonFile } from "./desktop-extras.js";
import {
  DEFAULT_MAX_SEARCH_TEXT_LENGTH,
  SESSION_INDEX_SCHEMA_VERSION,
  extractMatchSnippet,
  initializeSessionIndexSchema,
  querySqliteSessionsFts,
  scoreAndRankIndexedRecords,
  type SessionSearchMatchedField
} from "./session-index-fts.js";
import { deriveSessionTitleFromMessage, isPlaceholderSessionName, stripEquaxisControlBlocks } from "../shared/session-naming.js";

export { DEFAULT_MAX_SEARCH_TEXT_LENGTH, SESSION_INDEX_SCHEMA_VERSION, type SessionSearchMatchedField };

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_FIRST_MESSAGE_LENGTH = 500;
const DEFAULT_GIT_BRANCH_TTL_MS = 15_000;
const GIT_BRANCH_TIMEOUT_MS = 2000;
const MAX_GIT_BRANCH_CACHE_ENTRIES = 256;
const FILE_READ_CHUNK_BYTES = 64 * 1024;

/** SQLite 绑定参数允许的标量类型 */
export type SqliteParamValue = string | number | bigint | Uint8Array | null;

/** node:sqlite StatementSync 最小结构化类型声明（避免依赖高版本 @types/node） */
export interface SqliteStatementSync {
  run(...params: SqliteParamValue[]): {
    changes?: number | bigint;
    lastInsertRowid?: number | bigint;
  };
  get(...params: SqliteParamValue[]): Record<string, unknown> | undefined;
  all(...params: SqliteParamValue[]): Array<Record<string, unknown>>;
}

/** node:sqlite DatabaseSync 最小结构化类型声明 */
export interface SqliteDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementSync;
  close(): void;
}

/** 动态探测加载的 node:sqlite 模块接口 */
export interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: Record<string, unknown>
  ) => SqliteDatabaseSync;
}

/** 会话索引当前激活的存储后端 */
export type SessionIndexBackend = "sqlite" | "json";

/** 单条 Pi 会话的轻量只读索引记录 */
export interface IndexedSessionRecord {
  id: string;
  path: string;
  cwd: string;
  name: string;
  firstMessage: string;
  messageCount: number;
  createdAt: string;
  modifiedAt: string;
  fileSizeBytes: number;
  mtimeMs: number;
  searchText: string;
}

/** 增量同步执行统计 */
export interface SessionIndexSyncResult {
  backend: SessionIndexBackend;
  scanned: number;
  parsed: number;
  cachedHits: number;
  removed: number;
  skipped: number;
}

/** SessionIndexStore 初始化配置 */
export interface SessionIndexStoreOptions {
  /** SQLite 索引文件路径（默认 ~/.equaxis/session-index.sqlite，支持 ":memory:"） */
  dbPath?: string;
  /** JSON 降级索引持久化路径（支持 ":memory:" 表示纯内存模式） */
  jsonFallbackPath?: string;
  /** Pi Agent 主目录（用于推导默认 sessions 目录） */
  piAgentHomeDir?: string;
  /** 直接覆盖 Pi sessions 根目录 */
  sessionsRootDir?: string;
  /** 强制使用 JSON + 内存降级后端（主要供测试覆盖降级路径） */
  forceJsonFallback?: boolean;
  /** 自定义 node:sqlite 加载器（用于测试无 node:sqlite 或异常场景） */
  sqliteLoader?: () => NodeSqliteModule | null;
  /** searchText 最大保留字符数（默认 4096） */
  maxSearchTextLength?: number;
  /** firstMessage 最大保留字符数（默认 500） */
  maxFirstMessageLength?: number;
  /** Git 分支缓存 TTL（毫秒，默认 15_000） */
  gitBranchTtlMs?: number;
  /** 自定义 Git 分支探测函数（用于单测验证并发去重与 TTL） */
  gitBranchResolver?: (cwd: string) => Promise<string | undefined>;
  /** 自定义时钟函数（毫秒） */
  now?: () => number;
}

export interface GitBranchCacheOptions {
  ttlMs?: number;
  resolver?: (cwd: string) => Promise<string | undefined>;
  now?: () => number;
}

interface PersistedJsonIndexDoc {
  version: 1;
  entries: IndexedSessionRecord[];
}

interface PreparedSqliteStatements {
  getMetaByPathKey: SqliteStatementSync;
  getByPathKey: SqliteStatementSync;
  listAllMeta: SqliteStatementSync;
  upsert: SqliteStatementSync;
  deleteByPathKey: SqliteStatementSync;
  listAll: SqliteStatementSync;
  listByCwd: SqliteStatementSync;
  countAll: SqliteStatementSync;
}

export function defaultSessionIndexDbPath(): string {
  const override = process.env.EQUAXIS_SESSION_INDEX_DB?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".equaxis", "session-index.sqlite");
}

export function defaultSessionIndexJsonPath(dbPath?: string): string {
  if (dbPath === ":memory:") return ":memory:";
  if (dbPath && dbPath.trim()) {
    const resolved = path.resolve(dbPath);
    const stem = path.basename(resolved, path.extname(resolved)) || "session-index";
    return path.join(path.dirname(resolved), `${stem}.json`);
  }
  return path.join(os.homedir(), ".equaxis", "session-index.json");
}

/**
 * 规范化路径用于索引主键与跨平台对比（Windows 下忽略大小写并去除末尾分隔符）。
 */
export function normalizeIndexPathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const trimmed =
    resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function resolveRealOrAbs(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function resolvePiSessionsRoot(piAgentHomeDir?: string): string {
  const agentDir = piAgentHomeDir?.trim()
    ? path.join(path.resolve(piAgentHomeDir.trim()), ".pi", "agent")
    : process.env.PI_CODING_AGENT_DIR?.trim() ||
      path.join(os.homedir(), ".pi", "agent");
  return resolveRealOrAbs(path.join(agentDir, "sessions"));
}

/**
 * 通过 createRequire 动态探测加载内置 node:sqlite，避免静态 import 触发 TS/esbuild 报错。
 */
export function loadNodeSqliteModule(): NodeSqliteModule | null {
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as Partial<NodeSqliteModule> | null | undefined;
    if (mod && typeof mod.DatabaseSync === "function") {
      return mod as NodeSqliteModule;
    }
    return null;
  } catch {
    return null;
  }
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function clampText(raw: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (raw.length <= maxLength) return raw;
  return raw.slice(0, maxLength);
}

const MAX_DATE_EPOCH_MS = 8.64e15;

function toValidIsoTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && Math.abs(parsed) <= MAX_DATE_EPOCH_MS) return new Date(parsed).toISOString();
  }
  return safeIsoFromMs(fallbackMs, Date.now());
}

function safeIsoFromMs(ms: number, fallbackMs: number): string {
  const candidate =
    Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_EPOCH_MS
      ? ms
      : Number.isFinite(fallbackMs) && Math.abs(fallbackMs) <= MAX_DATE_EPOCH_MS
        ? fallbackMs
        : Date.now();
  return new Date(candidate).toISOString();
}

function toEpochMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * 按行同步流式扫描文件，兼容任意大小 .jsonl 且无需一次性将整文件读入单个字符串。
 */
function forEachLineSync(
  filePath: string,
  visitor: (line: string, lineIndex: number) => void
): void {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(FILE_READ_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let lineIndex = 0;

    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const chunk = decoder.write(buffer.subarray(0, bytesRead));
      const combined = carry + chunk;
      let start = 0;
      let nlIdx = combined.indexOf("\n", start);
      while (nlIdx !== -1) {
        let line = combined.slice(start, nlIdx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        visitor(line, lineIndex);
        lineIndex += 1;
        start = nlIdx + 1;
        nlIdx = combined.indexOf("\n", start);
      }
      carry = combined.slice(start);
    }

    carry += decoder.end();
    if (carry.length > 0) {
      const finalLine = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
      visitor(finalLine, lineIndex);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const text = (block as { text: string }).text;
      if (text) parts.push(text);
    }
  }
  return parts.join(" ");
}

/**
 * 解析单个 Pi `.jsonl` 会话文件并提取轻量索引记录；对空行、损坏 JSON 行及非法文件保持容错。
 */
export function parsePiSessionFile(
  filePath: string,
  options?: {
    maxFirstMessageLength?: number;
    maxSearchTextLength?: number;
    stats?: fs.Stats;
  }
): IndexedSessionRecord | null {
  const resolvedPath = path.resolve(filePath);
  const maxFirstMessageLength =
    options?.maxFirstMessageLength ?? DEFAULT_MAX_FIRST_MESSAGE_LENGTH;
  const maxSearchTextLength =
    options?.maxSearchTextLength ?? DEFAULT_MAX_SEARCH_TEXT_LENGTH;

  let stats: fs.Stats;
  try {
    const lstat = fs.lstatSync(resolvedPath);
    if (lstat.isSymbolicLink()) return null;
    stats = options?.stats ?? fs.statSync(resolvedPath);
    if (!stats.isFile() || stats.size === 0) return null;
  } catch {
    return null;
  }

  const state: {
    header: { id: string; cwd: string; timestamp: string } | null;
    invalidHeader: boolean;
    sessionInfoName: string | undefined;
    messageCount: number;
    firstMessage: string;
    lastActivityMs: number | undefined;
    searchChunks: string[];
    searchChunkChars: number;
  } = {
    header: null,
    invalidHeader: false,
    sessionInfoName: undefined,
    messageCount: 0,
    firstMessage: "",
    lastActivityMs: undefined,
    searchChunks: [],
    searchChunkChars: 0
  };

  const appendSearchChunk = (raw: string) => {
    if (state.searchChunkChars >= maxSearchTextLength) return;
    const cleaned = collapseWhitespace(raw);
    if (!cleaned) return;
    const remaining = maxSearchTextLength - state.searchChunkChars;
    const piece = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned;
    state.searchChunks.push(piece);
    state.searchChunkChars += piece.length + 1;
  };

  try {
    forEachLineSync(resolvedPath, (rawLine, idx) => {
      if (state.invalidHeader) return;
      const line = idx === 0 && rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine;
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // 损坏或半截写入的 JSON 行直接跳过，保障索引构建不崩
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const entry = parsed as Record<string, unknown>;

      if (!state.header) {
        if (
          entry.type !== "session" ||
          typeof entry.id !== "string" ||
          !entry.id.trim()
        ) {
          state.invalidHeader = true;
          return;
        }
        state.header = {
          id: entry.id.trim(),
          cwd: typeof entry.cwd === "string" ? entry.cwd : "",
          timestamp: typeof entry.timestamp === "string" ? entry.timestamp : ""
        };
        return;
      }

      if (entry.type === "session_info") {
        const nextName = typeof entry.name === "string" ? entry.name.trim() : "";
        state.sessionInfoName = nextName || undefined;
        return;
      }

      if (entry.type === "compaction" || entry.type === "branch_summary") {
        if (typeof entry.summary === "string") {
          appendSearchChunk(entry.summary);
        }
        return;
      }

      if (entry.type === "custom_message" && entry.display !== false) {
        const text = extractMessageText(entry.content);
        if (text) appendSearchChunk(text);
        return;
      }

      if (entry.type !== "message") return;
      state.messageCount += 1;

      const message = entry.message;
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const msgRec = message as Record<string, unknown>;
      const role = typeof msgRec.role === "string" ? msgRec.role : "";
      if (role !== "user" && role !== "assistant") return;

      const msgTs = msgRec.timestamp;
      if (typeof msgTs === "number" && Number.isFinite(msgTs) && msgTs > 0) {
        state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, msgTs);
      } else if (typeof entry.timestamp === "string") {
        const parsedTs = Date.parse(entry.timestamp);
        if (!Number.isNaN(parsedTs) && parsedTs > 0) {
          state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, parsedTs);
        }
      }

      const normalized = stripEquaxisControlBlocks(extractMessageText(msgRec.content));
      if (!normalized) return;

      if (!state.firstMessage && role === "user") {
        state.firstMessage = clampText(normalized, maxFirstMessageLength);
      }
      appendSearchChunk(normalized);
    });
  } catch {
    return null;
  }

  if (state.invalidHeader || !state.header) return null;

  const createdAt = toValidIsoTimestamp(
    state.header.timestamp,
    stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs
  );
  const headerMs = Date.parse(state.header.timestamp);
  const modifiedFallbackMs =
    typeof state.lastActivityMs === "number" && state.lastActivityMs > 0
      ? state.lastActivityMs
      : !Number.isNaN(headerMs)
        ? headerMs
        : stats.mtimeMs;
  const modifiedAt = safeIsoFromMs(modifiedFallbackMs, stats.mtimeMs);

  const explicitName = !isPlaceholderSessionName(state.sessionInfoName, state.header.id) ? state.sessionInfoName : "";
  const derivedName = explicitName || deriveSessionTitleFromMessage(state.firstMessage) || `Session ${state.header.id.slice(0, 8)}`;

  const searchHeadParts = [derivedName, state.header.cwd, state.header.id].filter(Boolean);
  const combinedSearch = collapseWhitespace(
    [...searchHeadParts, ...state.searchChunks].join(" ")
  );
  const searchText = clampText(combinedSearch, maxSearchTextLength);

  return {
    id: state.header.id,
    path: resolvedPath,
    cwd: state.header.cwd,
    name: derivedName,
    firstMessage: state.firstMessage,
    messageCount: state.messageCount,
    createdAt,
    modifiedAt,
    fileSizeBytes: stats.size,
    mtimeMs: stats.mtimeMs,
    searchText
  };
}

/**
 * 默认 Git 分支探测：执行轻量 `git rev-parse --abbrev-ref HEAD`（带隐藏窗口与超时保护）。
 */
async function defaultGitBranchResolver(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined;
  try {
    if (!fs.existsSync(cwd)) return undefined;
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      {
        cwd,
        windowsHide: true,
        timeout: GIT_BRANCH_TIMEOUT_MS
      }
    );
    const branch = stdout.trim();
    return branch && branch !== "HEAD" ? branch : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 带短 TTL（默认 15s）与并发单飞去重的 Git 分支解析缓存，防止同一 cwd 反复 spawn git。
 */
export class GitBranchCache {
  private readonly ttlMs: number;
  private readonly resolver: (cwd: string) => Promise<string | undefined>;
  private readonly now: () => number;
  private readonly cache = new Map<
    string,
    { branch: string | undefined; expiresAt: number }
  >();
  private readonly inFlight = new Map<string, Promise<string | undefined>>();

  constructor(options: GitBranchCacheOptions = {}) {
    this.ttlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs)
        ? Math.max(0, options.ttlMs)
        : DEFAULT_GIT_BRANCH_TTL_MS;
    this.resolver = options.resolver ?? defaultGitBranchResolver;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneIfNeeded(): void {
    if (this.cache.size < MAX_GIT_BRANCH_CACHE_ENTRIES) return;
    const currentNow = this.now();
    for (const [k, entry] of this.cache) {
      if (currentNow >= entry.expiresAt) {
        this.cache.delete(k);
      }
    }
    while (this.cache.size >= MAX_GIT_BRANCH_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  async resolve(cwd: string): Promise<string | undefined> {
    const trimmed = typeof cwd === "string" ? cwd.trim() : "";
    if (!trimmed) return undefined;
    const resolvedCwd = path.resolve(trimmed);
    const key = normalizeIndexPathKey(resolvedCwd);
    const currentNow = this.now();

    const cached = this.cache.get(key);
    if (cached && currentNow < cached.expiresAt) {
      return cached.branch;
    }

    const existingFlight = this.inFlight.get(key);
    if (existingFlight) {
      return await existingFlight;
    }

    const flight = (async () => {
      try {
        const branch = await this.resolver(resolvedCwd);
        if (this.ttlMs > 0) {
          this.pruneIfNeeded();
          this.cache.set(key, {
            branch,
            expiresAt: this.now() + this.ttlMs
          });
        }
        return branch;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, flight);
    return await flight;
  }

  clear(cwd?: string): void {
    if (!cwd) {
      this.cache.clear();
      return;
    }
    this.cache.delete(normalizeIndexPathKey(cwd));
  }
}

const sharedGitBranchCache = new GitBranchCache();

/**
 * 解析并短时缓存指定 cwd 的 Git 当前分支（15s TTL + 并发单飞去重）。
 */
export async function resolveCachedGitBranch(
  cwd: string,
  options?: { cache?: GitBranchCache }
): Promise<string | undefined> {
  return await (options?.cache ?? sharedGitBranchCache).resolve(cwd);
}

/**
 * 清理共享 Git 分支缓存（或指定 cwd 条目）。
 */
export function clearCachedGitBranch(cwd?: string): void {
  sharedGitBranchCache.clear(cwd);
}

function collectJsonlFilesInDir(dirPath: string, recursive: boolean): string[] {
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      results.push(path.resolve(fullPath));
    } else if (recursive && entry.isDirectory()) {
      results.push(...collectJsonlFilesInDir(fullPath, true));
    }
  }
  return results;
}

function isPathWithinDir(
  dirPath: string,
  candidatePath: string,
  recursive: boolean
): boolean {
  const dirKey = normalizeIndexPathKey(dirPath);
  const candKey = normalizeIndexPathKey(candidatePath);
  if (recursive) {
    const prefix = dirKey.endsWith(path.sep) ? dirKey : `${dirKey}${path.sep}`;
    return candKey.startsWith(prefix);
  }
  return normalizeIndexPathKey(path.dirname(path.resolve(candidatePath))) === dirKey;
}

function hasNonAsciiCasedLetters(text: string): boolean {
  for (const ch of text) {
    if (ch.charCodeAt(0) > 0x7f && ch.toLowerCase() !== ch.toUpperCase()) {
      return true;
    }
  }
  return false;
}

function rowToIndexedRecord(row: Record<string, unknown>): IndexedSessionRecord {
  return {
    id: String(row.id ?? ""),
    path: String(row.path ?? ""),
    cwd: String(row.cwd ?? ""),
    name: String(row.name ?? ""),
    firstMessage: String(row.first_message ?? ""),
    messageCount: Number(row.message_count ?? 0),
    createdAt: String(row.created_at ?? ""),
    modifiedAt: String(row.modified_at ?? ""),
    fileSizeBytes: Number(row.file_size_bytes ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    searchText: String(row.search_text ?? "")
  };
}

function cloneRecord(rec: IndexedSessionRecord): IndexedSessionRecord {
  return { ...rec };
}

function sortRecordsDesc(records: IndexedSessionRecord[]): IndexedSessionRecord[] {
  return [...records].sort((a, b) => {
    const diff = toEpochMs(b.modifiedAt) - toEpochMs(a.modifiedAt);
    if (diff !== 0) return diff;
    return a.path.localeCompare(b.path);
  });
}

/**
 * 基于 node:sqlite（WAL 模式）且支持原子持久化 JSON 自动降级的轻量只读会话索引缓存。
 */
export class SessionIndexStore {
  readonly backend: SessionIndexBackend;
  readonly dbPath: string;
  readonly jsonFallbackPath: string;
  ftsEnabled = false;
  schemaVersion = SESSION_INDEX_SCHEMA_VERSION;

  private readonly piAgentHomeDir?: string;
  private readonly sessionsRootDir?: string;
  private readonly maxSearchTextLength: number;
  private readonly maxFirstMessageLength: number;
  private readonly gitBranchCache: GitBranchCache;

  private db: SqliteDatabaseSync | null = null;
  private stmts: PreparedSqliteStatements | null = null;
  private jsonEntries = new Map<string, IndexedSessionRecord>();
  private closed = false;

  constructor(options: SessionIndexStoreOptions = {}) {
    this.dbPath = options.dbPath ?? defaultSessionIndexDbPath();
    this.jsonFallbackPath =
      options.jsonFallbackPath ?? defaultSessionIndexJsonPath(options.dbPath);
    this.piAgentHomeDir = options.piAgentHomeDir;
    this.sessionsRootDir = options.sessionsRootDir;
    this.maxSearchTextLength =
      typeof options.maxSearchTextLength === "number" && options.maxSearchTextLength > 0
        ? Math.floor(options.maxSearchTextLength)
        : DEFAULT_MAX_SEARCH_TEXT_LENGTH;
    this.maxFirstMessageLength =
      typeof options.maxFirstMessageLength === "number" && options.maxFirstMessageLength > 0
        ? Math.floor(options.maxFirstMessageLength)
        : DEFAULT_MAX_FIRST_MESSAGE_LENGTH;
    this.gitBranchCache = new GitBranchCache({
      ttlMs: options.gitBranchTtlMs,
      resolver: options.gitBranchResolver,
      now: options.now
    });

    if (!options.forceJsonFallback) {
      const sqliteMod = (options.sqliteLoader ?? loadNodeSqliteModule)();
      if (sqliteMod && this.tryInitSqlite(sqliteMod)) {
        this.backend = "sqlite";
        return;
      }
    }

    this.backend = "json";
    this.loadJsonFallbackFromDisk();
  }

  private tryInitSqlite(sqliteMod: NodeSqliteModule): boolean {
    let db: SqliteDatabaseSync | null = null;
    try {
      if (this.dbPath !== ":memory:") {
        fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
      }
      db = new sqliteMod.DatabaseSync(this.dbPath);
      const schemaInit = initializeSessionIndexSchema(db);
      this.ftsEnabled = schemaInit.ftsEnabled;
      this.schemaVersion = schemaInit.schemaVersion;

      this.stmts = {
        getMetaByPathKey: db.prepare(
          "SELECT path_key, mtime_ms, file_size_bytes FROM session_index WHERE path_key = ?"
        ),
        getByPathKey: db.prepare(
          "SELECT id, path, cwd, name, first_message, message_count, created_at, modified_at, file_size_bytes, mtime_ms, search_text FROM session_index WHERE path_key = ?"
        ),
        listAllMeta: db.prepare(
          "SELECT path_key, path, mtime_ms, file_size_bytes FROM session_index"
        ),
        upsert: db.prepare(`
          INSERT INTO session_index (
            path_key, id, path, cwd, cwd_key, name, first_message,
            message_count, created_at, modified_at, modified_ms,
            file_size_bytes, mtime_ms, search_text, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(path_key) DO UPDATE SET
            id = excluded.id,
            path = excluded.path,
            cwd = excluded.cwd,
            cwd_key = excluded.cwd_key,
            name = excluded.name,
            first_message = excluded.first_message,
            message_count = excluded.message_count,
            created_at = excluded.created_at,
            modified_at = excluded.modified_at,
            modified_ms = excluded.modified_ms,
            file_size_bytes = excluded.file_size_bytes,
            mtime_ms = excluded.mtime_ms,
            search_text = excluded.search_text,
            updated_at_ms = excluded.updated_at_ms
        `),
        deleteByPathKey: db.prepare("DELETE FROM session_index WHERE path_key = ?"),
        listAll: db.prepare(
          "SELECT id, path, cwd, name, first_message, message_count, created_at, modified_at, file_size_bytes, mtime_ms, search_text FROM session_index ORDER BY modified_ms DESC, path ASC"
        ),
        listByCwd: db.prepare(
          "SELECT id, path, cwd, name, first_message, message_count, created_at, modified_at, file_size_bytes, mtime_ms, search_text FROM session_index WHERE cwd_key = ? ORDER BY modified_ms DESC, path ASC"
        ),
        countAll: db.prepare("SELECT COUNT(*) AS cnt FROM session_index")
      };
      this.db = db;
      return true;
    } catch {
      if (db) {
        try {
          db.close();
        } catch {
          // catch-ok: SQLite 初始化失败回滚时尽力关闭半开连接句柄
        }
      }
      this.db = null;
      this.stmts = null;
      return false;
    }
  }

  private loadJsonFallbackFromDisk(): void {
    this.jsonEntries.clear();
    if (!this.jsonFallbackPath || this.jsonFallbackPath === ":memory:") return;
    try {
      if (!fs.existsSync(this.jsonFallbackPath)) return;
      const raw = fs.readFileSync(this.jsonFallbackPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedJsonIndexDoc> | null;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) {
        return;
      }
      for (const item of parsed.entries) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<IndexedSessionRecord>;
        if (typeof rec.id !== "string" || !rec.id || typeof rec.path !== "string" || !rec.path) {
          continue;
        }
        const resolved = path.resolve(rec.path);
        const normalized: IndexedSessionRecord = {
          id: rec.id,
          path: resolved,
          cwd: typeof rec.cwd === "string" ? rec.cwd : "",
          name: typeof rec.name === "string" ? rec.name : `Session ${rec.id.slice(0, 8)}`,
          firstMessage:
            typeof rec.firstMessage === "string"
              ? clampText(rec.firstMessage, this.maxFirstMessageLength)
              : "",
          messageCount:
            typeof rec.messageCount === "number" && Number.isFinite(rec.messageCount)
              ? rec.messageCount
              : 0,
          createdAt:
            typeof rec.createdAt === "string" ? rec.createdAt : new Date(0).toISOString(),
          modifiedAt:
            typeof rec.modifiedAt === "string" ? rec.modifiedAt : new Date(0).toISOString(),
          fileSizeBytes:
            typeof rec.fileSizeBytes === "number" && Number.isFinite(rec.fileSizeBytes)
              ? rec.fileSizeBytes
              : 0,
          mtimeMs:
            typeof rec.mtimeMs === "number" && Number.isFinite(rec.mtimeMs) ? rec.mtimeMs : 0,
          searchText:
            typeof rec.searchText === "string"
              ? clampText(rec.searchText, this.maxSearchTextLength)
              : ""
        };
        this.jsonEntries.set(normalizeIndexPathKey(resolved), normalized);
      }
    } catch {
      // 索引 JSON 损坏时安全丢弃重建，避免启动失败
      this.jsonEntries.clear();
    }
  }

  private persistJsonFallback(): void {
    if (!this.jsonFallbackPath || this.jsonFallbackPath === ":memory:") return;
    const doc: PersistedJsonIndexDoc = {
      version: 1,
      entries: sortRecordsDesc([...this.jsonEntries.values()])
    };
    try {
      atomicWriteJsonFile(this.jsonFallbackPath, doc);
    } catch {
      // catch-ok: 磁盘只读等异常场景保留内存索引兜底，不阻断上层会话索引读写
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("SessionIndexStore has already been closed");
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmts = null;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // catch-ok: 关闭索引库时尽力释放 SQLite 句柄
      }
      this.db = null;
    }
  }

  count(): number {
    this.assertOpen();
    if (this.backend === "sqlite" && this.stmts) {
      const row = this.stmts.countAll.get();
      return Number(row?.cnt ?? 0);
    }
    return this.jsonEntries.size;
  }

  getByPath(filePath: string): IndexedSessionRecord | undefined {
    this.assertOpen();
    if (!filePath || !filePath.trim()) return undefined;
    const key = normalizeIndexPathKey(filePath);
    if (this.backend === "sqlite" && this.stmts) {
      const row = this.stmts.getByPathKey.get(key);
      return row ? rowToIndexedRecord(row) : undefined;
    }
    const entry = this.jsonEntries.get(key);
    return entry ? cloneRecord(entry) : undefined;
  }

  getByPaths(filePaths: string[]): Map<string, IndexedSessionRecord> {
    this.assertOpen();
    const out = new Map<string, IndexedSessionRecord>();
    for (const filePath of filePaths) {
      if (!filePath || !filePath.trim()) continue;
      const key = normalizeIndexPathKey(filePath);
      if (out.has(key)) continue;
      const rec = this.getByPath(filePath);
      if (rec) out.set(key, rec);
    }
    return out;
  }

  removePath(filePath: string): boolean {
    this.assertOpen();
    if (!filePath || !filePath.trim()) return false;
    const key = normalizeIndexPathKey(filePath);
    if (this.backend === "sqlite" && this.stmts) {
      const res = this.stmts.deleteByPathKey.run(key);
      return Number(res.changes ?? 0) > 0;
    }
    const existed = this.jsonEntries.delete(key);
    if (existed) {
      this.persistJsonFallback();
    }
    return existed;
  }

  /** 单事务批量写入会话索引记录（供 Worker 增量回写与性能基准使用） */
  upsertRecordsBatch(records: IndexedSessionRecord[]): void {
    this.assertOpen();
    if (!Array.isArray(records) || records.length === 0) return;
    if (this.backend === "sqlite" && this.stmts) {
      const nowMs = Date.now();
      this.runSqliteMutation(() => {
        for (const rec of records) {
          this.upsertSqliteRecord(rec, nowMs);
        }
      });
      return;
    }
    for (const rec of records) {
      this.jsonEntries.set(normalizeIndexPathKey(rec.path), cloneRecord(rec));
    }
    this.persistJsonFallback();
  }

  private runSqliteMutation(fn: () => void): void {
    if (!this.db) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // catch-ok: 事务异常回滚时可能已由 SQLite 自动回滚，保留原始错误上抛
      }
      throw err;
    }
  }

  private upsertSqliteRecord(rec: IndexedSessionRecord, nowMs: number): void {
    if (!this.stmts) return;
    const pathKey = normalizeIndexPathKey(rec.path);
    const cwdKey = rec.cwd ? normalizeIndexPathKey(rec.cwd) : "";
    this.stmts.upsert.run(
      pathKey,
      rec.id,
      rec.path,
      rec.cwd,
      cwdKey,
      rec.name,
      rec.firstMessage,
      rec.messageCount,
      rec.createdAt,
      rec.modifiedAt,
      toEpochMs(rec.modifiedAt),
      rec.fileSizeBytes,
      rec.mtimeMs,
      rec.searchText,
      nowMs
    );
  }

  private syncFileListInternal(
    filePaths: string[],
    prunePathKeys: string[],
    removeInvalidTarget: boolean,
    includeRecords: boolean
  ): {
    recordsByPathKey: Map<string, IndexedSessionRecord>;
    stats: SessionIndexSyncResult;
  } {
    const recordsByPathKey = new Map<string, IndexedSessionRecord>();
    const existingMeta = new Map<string, { mtimeMs: number; fileSizeBytes: number }>();

    if (this.backend === "sqlite" && this.stmts) {
      for (const row of this.stmts.listAllMeta.all()) {
        existingMeta.set(String(row.path_key ?? ""), {
          mtimeMs: Number(row.mtime_ms ?? 0),
          fileSizeBytes: Number(row.file_size_bytes ?? 0)
        });
      }
    } else {
      for (const [k, rec] of this.jsonEntries.entries()) {
        existingMeta.set(k, {
          mtimeMs: rec.mtimeMs,
          fileSizeBytes: rec.fileSizeBytes
        });
      }
    }

    const dedupedPaths = new Map<string, string>();
    for (const rawPath of filePaths) {
      if (!rawPath || !rawPath.trim()) continue;
      const resolved = path.resolve(rawPath);
      const key = normalizeIndexPathKey(resolved);
      if (!dedupedPaths.has(key)) {
        dedupedPaths.set(key, resolved);
      }
    }

    const toUpsert: IndexedSessionRecord[] = [];
    const toDeleteKeys = new Set<string>(prunePathKeys);
    let scanned = 0;
    let parsed = 0;
    let cachedHits = 0;
    let skipped = 0;

    for (const [pathKey, resolvedPath] of dedupedPaths.entries()) {
      scanned += 1;
      let stats: fs.Stats | null = null;
      try {
        const lstat = fs.lstatSync(resolvedPath);
        if (!lstat.isSymbolicLink()) {
          const st = fs.statSync(resolvedPath);
          if (st.isFile()) {
            stats = st;
          }
        }
      } catch {
        stats = null;
      }

      if (!stats) {
        if (removeInvalidTarget && existingMeta.has(pathKey)) {
          toDeleteKeys.add(pathKey);
        }
        skipped += 1;
        continue;
      }

      const cached = existingMeta.get(pathKey);
      if (
        cached &&
        cached.mtimeMs === stats.mtimeMs &&
        cached.fileSizeBytes === stats.size
      ) {
        cachedHits += 1;
        if (!includeRecords) {
          continue;
        }
        const fullCached = this.getByPath(resolvedPath);
        if (fullCached) {
          recordsByPathKey.set(pathKey, fullCached);
          continue;
        }
      }

      const parsedRec = parsePiSessionFile(resolvedPath, {
        maxFirstMessageLength: this.maxFirstMessageLength,
        maxSearchTextLength: this.maxSearchTextLength,
        stats
      });
      if (!parsedRec) {
        if (removeInvalidTarget && existingMeta.has(pathKey)) {
          toDeleteKeys.add(pathKey);
        }
        skipped += 1;
        continue;
      }

      parsed += 1;
      toUpsert.push(parsedRec);
      recordsByPathKey.set(pathKey, parsedRec);
      toDeleteKeys.delete(pathKey);
    }

    let removed = 0;
    const deleteKeysList = [...toDeleteKeys].filter((k) => existingMeta.has(k));

    if (toUpsert.length > 0 || deleteKeysList.length > 0) {
      if (this.backend === "sqlite" && this.stmts) {
        const nowMs = Date.now();
        this.runSqliteMutation(() => {
          for (const rec of toUpsert) {
            this.upsertSqliteRecord(rec, nowMs);
          }
          for (const key of deleteKeysList) {
            const res = this.stmts!.deleteByPathKey.run(key);
            removed += Number(res.changes ?? 0);
          }
        });
      } else {
        for (const rec of toUpsert) {
          this.jsonEntries.set(normalizeIndexPathKey(rec.path), rec);
        }
        for (const key of deleteKeysList) {
          if (this.jsonEntries.delete(key)) {
            removed += 1;
          }
        }
        this.persistJsonFallback();
      }
    }

    return {
      recordsByPathKey,
      stats: {
        backend: this.backend,
        scanned,
        parsed,
        cachedHits,
        removed,
        skipped
      }
    };
  }

  /**
   * 按 mtimeMs 与 fileSizeBytes 增量同步单个 .jsonl 会话文件。
   */
  syncSessionFile(filePath: string): IndexedSessionRecord | null {
    this.assertOpen();
    if (!filePath || !filePath.trim()) return null;
    const resolved = path.resolve(filePath);
    const key = normalizeIndexPathKey(resolved);
    const { recordsByPathKey } = this.syncFileListInternal([resolved], [], true, true);
    return recordsByPathKey.get(key) ?? null;
  }

  /**
   * 批量增量同步指定路径列表，并返回规范化 pathKey 到索引记录的映射。
   */
  syncSessionFiles(filePaths: string[]): {
    recordsByPathKey: Map<string, IndexedSessionRecord>;
    stats: SessionIndexSyncResult;
  } {
    this.assertOpen();
    return this.syncFileListInternal(filePaths, [], true, true);
  }

  /**
   * 增量同步指定目录中的 Pi .jsonl 会话文件，并自动剔除该目录下已删除的文件。
   */
  syncSessionDirectory(
    dirPath: string,
    options?: { recursive?: boolean; pruneMissing?: boolean }
  ): SessionIndexSyncResult {
    this.assertOpen();
    const resolvedDir = path.resolve(dirPath);
    const recursive = Boolean(options?.recursive);
    const pruneMissing = options?.pruneMissing !== false;

    const files = collectJsonlFilesInDir(resolvedDir, recursive);
    const seenKeys = new Set(files.map((f) => normalizeIndexPathKey(f)));

    const pruneKeys: string[] = [];
    if (pruneMissing) {
      if (this.backend === "sqlite" && this.stmts) {
        for (const row of this.stmts.listAllMeta.all()) {
          const pathKey = String(row.path_key ?? "");
          const storedPath = String(row.path ?? "");
          if (
            storedPath &&
            isPathWithinDir(resolvedDir, storedPath, recursive) &&
            !seenKeys.has(pathKey)
          ) {
            pruneKeys.push(pathKey);
          }
        }
      } else {
        for (const [pathKey, rec] of this.jsonEntries.entries()) {
          if (
            isPathWithinDir(resolvedDir, rec.path, recursive) &&
            !seenKeys.has(pathKey)
          ) {
            pruneKeys.push(pathKey);
          }
        }
      }
    }

    return this.syncFileListInternal(files, pruneKeys, true, false).stats;
  }

  /**
   * 增量同步 Pi sessions 根目录下的全量会话文件，并清理所有已不存在的过期索引条目。
   */
  syncAllSessions(options?: {
    sessionsRootDir?: string;
    piAgentHomeDir?: string;
    extraDirs?: string[];
  }): SessionIndexSyncResult {
    this.assertOpen();
    const rootDir = options?.sessionsRootDir
      ? path.resolve(options.sessionsRootDir)
      : this.sessionsRootDir
        ? path.resolve(this.sessionsRootDir)
        : resolvePiSessionsRoot(options?.piAgentHomeDir ?? this.piAgentHomeDir);

    const candidateFiles = collectJsonlFilesInDir(rootDir, true);
    if (Array.isArray(options?.extraDirs)) {
      for (const extraDir of options.extraDirs) {
        if (extraDir && extraDir.trim()) {
          candidateFiles.push(...collectJsonlFilesInDir(path.resolve(extraDir), true));
        }
      }
    }

    const seenKeys = new Set(candidateFiles.map((f) => normalizeIndexPathKey(f)));
    const pruneKeys: string[] = [];

    if (this.backend === "sqlite" && this.stmts) {
      for (const row of this.stmts.listAllMeta.all()) {
        const pathKey = String(row.path_key ?? "");
        if (!seenKeys.has(pathKey)) {
          pruneKeys.push(pathKey);
        }
      }
    } else {
      for (const pathKey of this.jsonEntries.keys()) {
        if (!seenKeys.has(pathKey)) {
          pruneKeys.push(pathKey);
        }
      }
    }

    return this.syncFileListInternal(candidateFiles, pruneKeys, true, false).stats;
  }

  /**
   * 列出已索引会话（支持按 cwd 过滤与 limit 截断，按 modifiedAt 倒序返回）。
   */
  listIndexedSessions(options?: {
    cwd?: string;
    fromMs?: number;
    toMs?: number;
    limit?: number;
  }): IndexedSessionRecord[] {
    this.assertOpen();
    const cwdTrimmed = options?.cwd?.trim();
    const cwdKey = cwdTrimmed ? normalizeIndexPathKey(cwdTrimmed) : undefined;
    const fromMs = typeof options?.fromMs === "number" && Number.isFinite(options.fromMs) ? options.fromMs : undefined;
    const toMs = typeof options?.toMs === "number" && Number.isFinite(options.toMs) ? options.toMs : undefined;
    const limit =
      typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : undefined;

    let items: IndexedSessionRecord[];
    if (this.backend === "sqlite" && this.stmts) {
      const rows = cwdKey ? this.stmts.listByCwd.all(cwdKey) : this.stmts.listAll.all();
      items = rows.map(rowToIndexedRecord);
    } else {
      const all = [...this.jsonEntries.values()];
      const filtered = cwdKey
        ? all.filter((rec) => rec.cwd && normalizeIndexPathKey(rec.cwd) === cwdKey)
        : all;
      items = sortRecordsDesc(filtered).map(cloneRecord);
    }

    if (fromMs !== undefined || toMs !== undefined) {
      items = items.filter((rec) => {
        const ms = toEpochMs(rec.modifiedAt);
        if (fromMs !== undefined && ms < fromMs) return false;
        if (toMs !== undefined && ms > toMs) return false;
        return true;
      });
    }
    return limit ? items.slice(0, limit) : items;
  }

  /**
   * 检索并返回评分排序且已截断的会话记录列表（消除外层调用的重复评分与多余克隆）。
   */
  private searchIndexedSessionsRanked(options: {
    query: string;
    cwd?: string;
    fromMs?: number;
    toMs?: number;
    limit?: number;
  }): Array<{ record: IndexedSessionRecord; score: number }> {
    this.assertOpen();
    const rawQuery = typeof options?.query === "string" ? options.query.trim() : "";
    if (!rawQuery) {
      const records = this.listIndexedSessions({
        cwd: options?.cwd,
        fromMs: options?.fromMs,
        toMs: options?.toMs,
        limit: options?.limit
      });
      return records.map((record, i) => ({
        record,
        score: Math.max(1, records.length - i)
      }));
    }

    const cwdTrimmed = options?.cwd?.trim();
    const cwdKey = cwdTrimmed ? normalizeIndexPathKey(cwdTrimmed) : undefined;
    const limit =
      typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : undefined;

    let candidates: IndexedSessionRecord[];
    if (this.backend === "sqlite" && this.db && this.stmts) {
      const terms = rawQuery.split(/\s+/).filter(Boolean);
      if (terms.length > 0 && !hasNonAsciiCasedLetters(rawQuery)) {
        candidates = querySqliteSessionsFts(this.db, {
          terms,
          cwdKey,
          fromMs: options?.fromMs,
          toMs: options?.toMs,
          limit,
          ftsEnabled: this.ftsEnabled,
          rowToRecord: rowToIndexedRecord
        });
      } else {
        candidates = this.listIndexedSessions({
          cwd: options?.cwd,
          fromMs: options?.fromMs,
          toMs: options?.toMs
        });
      }
    } else {
      candidates = this.listIndexedSessions({
        cwd: options?.cwd,
        fromMs: options?.fromMs,
        toMs: options?.toMs
      });
    }

    const ranked = scoreAndRankIndexedRecords(candidates, rawQuery, toEpochMs);
    const limited = limit ? ranked.slice(0, limit) : ranked;
    return limited.map((x) => ({ record: cloneRecord(x.record), score: x.score }));
  }

  /**
   * 基于 SQLite FTS5 trigram 或主表索引进行跨会话全文检索（支持多关键词、项目、时间范围与相关性排序）。
   */
  searchIndexedSessions(options: {
    query: string;
    cwd?: string;
    fromMs?: number;
    toMs?: number;
    limit?: number;
  }): IndexedSessionRecord[] {
    return this.searchIndexedSessionsRanked(options).map((x) => x.record);
  }

  /** 执行全文检索并为每条命中结果附带上下文摘要片段与命中字段标记 */
  searchIndexedSessionsWithSnippets(options: {
    query: string;
    cwd?: string;
    fromMs?: number;
    toMs?: number;
    limit?: number;
  }): Array<{
    record: IndexedSessionRecord;
    snippet: string;
    matchedField: SessionSearchMatchedField;
    score: number;
  }> {
    const rawQuery = typeof options?.query === "string" ? options.query.trim() : "";
    return this.searchIndexedSessionsRanked(options).map(({ record, score }) => {
      const { snippet, matchedField } = extractMatchSnippet(record, rawQuery);
      return { record, snippet, matchedField, score };
    });
  }

  /**
   * 带 15s TTL 与并发单飞去重的 Git 分支解析辅助方法。
   */
  async resolveCachedGitBranch(cwd: string): Promise<string | undefined> {
    this.assertOpen();
    return await this.gitBranchCache.resolve(cwd);
  }

  clearGitBranchCache(cwd?: string): void {
    this.gitBranchCache.clear(cwd);
  }
}
