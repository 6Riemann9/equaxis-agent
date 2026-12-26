import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { IndexedSessionRecord, SqliteDatabaseSync, SqliteParamValue } from "./session-index.js";
import {
  deriveSessionTitleFromMessage,
  isPlaceholderSessionName,
  redactSessionPreview,
  stripEquaxisControlBlocks
} from "../shared/session-naming.js";

/** 当前 SQLite 会话索引 Schema 版本（v1：引入 FTS5 trigram 全文索引与自动同步触发器） */
export const SESSION_INDEX_SCHEMA_VERSION = 1;

/** 单会话全文检索文本的最大保留字符数（64KB，支持长对话中后段检索） */
export const DEFAULT_MAX_SEARCH_TEXT_LENGTH = 65_536;
export const DEFAULT_MAX_FIRST_MESSAGE_LENGTH = 500;
export const FILE_READ_CHUNK_BYTES = 64 * 1024;
/** 单行 JSON.parse 字符上限（512 KB），超长单行（如 base64 图片块）走流式跳读+轻量头部元信息提取 */
const MAX_JSONL_LINE_PARSE_CHARS = 512 * 1024;
/** 超长单行保留的头部预览字符数，用于轻量提取 type/role/timestamp 与前缀正文 */
const OVERSIZED_LINE_HEAD_CHARS = 32 * 1024;
const MAX_DATE_EPOCH_MS = 8.64e15;

export interface SessionIndexSchemaInitResult {
  ftsEnabled: boolean;
  schemaVersion: number;
  migratedFrom: number;
}

export type SessionSearchMatchedField = "name" | "firstMessage" | "searchText" | "cwd" | "id";

export interface SessionSearchSnippetResult {
  snippet: string;
  matchedField: SessionSearchMatchedField;
}

const preparedStmtCache = new WeakMap<
  SqliteDatabaseSync,
  Map<string, ReturnType<SqliteDatabaseSync["prepare"]>>
>();

export function getCachedStatement(db: SqliteDatabaseSync, sql: string) {
  let perDb = preparedStmtCache.get(db);
  if (!perDb) {
    perDb = new Map();
    preparedStmtCache.set(db, perDb);
  }
  let stmt = perDb.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    if (perDb.size < 128) {
      perDb.set(sql, stmt);
    }
  }
  return stmt;
}

function createCoreTables(db: SqliteDatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    CREATE TABLE IF NOT EXISTS session_index (
      path_key TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      cwd_key TEXT NOT NULL,
      name TEXT NOT NULL,
      first_message TEXT NOT NULL,
      message_count INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      modified_ms REAL NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      search_text TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_index_cwd_key ON session_index(cwd_key);
    CREATE INDEX IF NOT EXISTS idx_session_index_modified_ms ON session_index(modified_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_session_index_modified_path ON session_index(modified_ms DESC, path ASC);
    CREATE INDEX IF NOT EXISTS idx_session_index_cwd_modified_path ON session_index(cwd_key, modified_ms DESC, path ASC);
    CREATE INDEX IF NOT EXISTS idx_session_index_id ON session_index(id);
  `);
}

function installFtsAndTriggers(db: SqliteDatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_index_fts USING fts5(
      name,
      first_message,
      search_text,
      cwd,
      id,
      content='session_index',
      content_rowid='rowid',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS trg_session_index_ai AFTER INSERT ON session_index BEGIN
      INSERT INTO session_index_fts(rowid, name, first_message, search_text, cwd, id)
      VALUES (new.rowid, new.name, new.first_message, new.search_text, new.cwd, new.id);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_session_index_ad AFTER DELETE ON session_index BEGIN
      INSERT INTO session_index_fts(session_index_fts, rowid, name, first_message, search_text, cwd, id)
      VALUES ('delete', old.rowid, old.name, old.first_message, old.search_text, old.cwd, old.id);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_session_index_au AFTER UPDATE ON session_index BEGIN
      INSERT INTO session_index_fts(session_index_fts, rowid, name, first_message, search_text, cwd, id)
      VALUES ('delete', old.rowid, old.name, old.first_message, old.search_text, old.cwd, old.id);
      INSERT INTO session_index_fts(rowid, name, first_message, search_text, cwd, id)
      VALUES (new.rowid, new.name, new.first_message, new.search_text, new.cwd, new.id);
    END;
  `);
}

/**
 * 初始化会话索引主表并执行 `PRAGMA user_version` 平滑迁移（v0 -> v1：FTS5 trigram）。
 * 若 SQLite 未编译 FTS5 扩展，则安全降级为主表索引查询。
 */
export function initializeSessionIndexSchema(db: SqliteDatabaseSync): SessionIndexSchemaInitResult {
  createCoreTables(db);
  const verRow = db.prepare("PRAGMA user_version").get();
  const migratedFrom = Number(verRow?.user_version ?? 0);
  const ftsExisted = Boolean(
    db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_index_fts'")
      .get()?.ok
  );

  let ftsEnabled = false;
  try {
    installFtsAndTriggers(db);
    if (migratedFrom < SESSION_INDEX_SCHEMA_VERSION || !ftsExisted) {
      db.exec("INSERT INTO session_index_fts(session_index_fts) VALUES('rebuild');");
    }
    ftsEnabled = true;
  } catch {
    // catch-ok: 运行环境 SQLite 缺少 FTS5 trigram 时安全回退至主表检索
    ftsEnabled = false;
  }

  if (migratedFrom < SESSION_INDEX_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SESSION_INDEX_SCHEMA_VERSION};`);
  }

  return {
    ftsEnabled,
    schemaVersion: Math.max(migratedFrom, SESSION_INDEX_SCHEMA_VERSION),
    migratedFrom
  };
}

/**
 * 将用户查询词拆分为 FTS5 trigram MATCH 表达式（>=3 Unicode 码点）与短词（<3 码点）。
 * trigram 分词器不索引不足 3 字符的词元，短词需转由精确子串过滤配合处理。
 */
export function buildFtsTrigramQuery(terms: string[]): {
  ftsQuery: string | null;
  shortTerms: string[];
} {
  const longParts: string[] = [];
  const shortTerms: string[] = [];

  for (const rawTerm of terms) {
    const term = rawTerm.replace(/\0/g, "").trim();
    if (!term) continue;
    if (Array.from(term).length >= 3) {
      const escaped = term.replace(/"/g, '""');
      longParts.push(`"${escaped}"`);
    } else {
      shortTerms.push(term);
    }
  }

  return {
    ftsQuery: longParts.length > 0 ? longParts.join(" ") : null,
    shortTerms
  };
}

function escapeLikePattern(term: string): string {
  return `%${term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
}

function appendTermColumnPredicate(
  rawTerm: string,
  clauses: string[],
  params: SqliteParamValue[]
): boolean {
  if (rawTerm.includes("\0")) {
    // NUL 控制字符在会话正文中不可能出现，安全返回空集避免 SQLite C 字符串截断或崩溃
    return false;
  }
  const trimmed = rawTerm.trim();
  if (!trimmed) return true;
  // 按列短路匹配（小字段优先于 64KB search_text），避免每行拼接并 lower 整段 64KB 文本：
  // - 纯无大小写字符（CJK/数字/符号）直接用零分配 instr(col, ?)；
  // - 含 ASCII 字母时用 SQLite 原生大小写不敏感 LIKE ... ESCAPE '\' 实现原地扫描。
  if (trimmed.toLowerCase() === trimmed.toUpperCase()) {
    clauses.push(
      "(instr(s.name, ?) > 0 OR instr(s.first_message, ?) > 0 OR instr(s.cwd, ?) > 0 OR instr(s.id, ?) > 0 OR instr(s.search_text, ?) > 0)"
    );
    params.push(trimmed, trimmed, trimmed, trimmed, trimmed);
  } else {
    const pattern = escapeLikePattern(trimmed);
    clauses.push(
      "(s.name LIKE ? ESCAPE '\\' OR s.first_message LIKE ? ESCAPE '\\' OR s.cwd LIKE ? ESCAPE '\\' OR s.id LIKE ? ESCAPE '\\' OR s.search_text LIKE ? ESCAPE '\\')"
    );
    params.push(pattern, pattern, pattern, pattern, pattern);
  }
  return true;
}

function buildPlainTableQuery<TRecord>(
  db: SqliteDatabaseSync,
  options: {
    terms: string[];
    cwdKey?: string;
    fromMs?: number;
    toMs?: number;
    maxRows: number;
    rowToRecord: (row: Record<string, unknown>) => TRecord;
  }
): TRecord[] {
  const clauses: string[] = [];
  const params: SqliteParamValue[] = [];
  if (options.cwdKey) {
    clauses.push("s.cwd_key = ?");
    params.push(options.cwdKey);
  }
  if (typeof options.fromMs === "number" && Number.isFinite(options.fromMs)) {
    clauses.push("s.modified_ms >= ?");
    params.push(options.fromMs);
  }
  if (typeof options.toMs === "number" && Number.isFinite(options.toMs)) {
    clauses.push("s.modified_ms <= ?");
    params.push(options.toMs);
  }
  for (const rawTerm of options.terms) {
    if (!appendTermColumnPredicate(rawTerm, clauses, params)) {
      return [];
    }
  }
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT s.id, s.path, s.cwd, s.name, s.first_message, s.message_count, s.created_at, s.modified_at, s.file_size_bytes, s.mtime_ms, s.search_text
    FROM session_index s
    ${whereClause}
    ORDER BY s.modified_ms DESC, s.path ASC
    LIMIT ?
  `;
  params.push(options.maxRows);
  return getCachedStatement(db, sql).all(...params).map(options.rowToRecord);
}

/**
 * 利用 FTS5 trigram 虚表或主表索引执行毫秒级会话全文候选查询（含项目与时间范围过滤）。
 */
export function querySqliteSessionsFts<TRecord>(
  db: SqliteDatabaseSync,
  options: {
    terms: string[];
    cwdKey?: string;
    fromMs?: number;
    toMs?: number;
    limit?: number;
    ftsEnabled: boolean;
    rowToRecord: (row: Record<string, unknown>) => TRecord;
  }
): TRecord[] {
  const maxRows = Math.min(Math.max((options.limit ?? 50) * 4, 150), 1000);
  if (options.terms.some((t) => t.includes("\0"))) {
    return [];
  }
  const { ftsQuery, shortTerms } = options.ftsEnabled
    ? buildFtsTrigramQuery(options.terms)
    : { ftsQuery: null, shortTerms: options.terms };

  if (!ftsQuery) {
    return buildPlainTableQuery(db, {
      terms: shortTerms,
      cwdKey: options.cwdKey,
      fromMs: options.fromMs,
      toMs: options.toMs,
      maxRows,
      rowToRecord: options.rowToRecord
    });
  }

  const clauses: string[] = ["session_index_fts MATCH ?"];
  const params: SqliteParamValue[] = [ftsQuery];
  if (options.cwdKey) {
    clauses.push("s.cwd_key = ?");
    params.push(options.cwdKey);
  }
  if (typeof options.fromMs === "number" && Number.isFinite(options.fromMs)) {
    clauses.push("s.modified_ms >= ?");
    params.push(options.fromMs);
  }
  if (typeof options.toMs === "number" && Number.isFinite(options.toMs)) {
    clauses.push("s.modified_ms <= ?");
    params.push(options.toMs);
  }
  for (const shortTerm of shortTerms) {
    if (!appendTermColumnPredicate(shortTerm, clauses, params)) {
      return [];
    }
  }

  const whereClause = `WHERE ${clauses.join(" AND ")}`;
  const ftsOnly =
    Boolean(ftsQuery) &&
    !options.cwdKey &&
    !(typeof options.fromMs === "number" && Number.isFinite(options.fromMs)) &&
    !(typeof options.toMs === "number" && Number.isFinite(options.toMs)) &&
    shortTerms.length === 0;
  // 两段式 CTE：排序临时 B-Tree 仅携带 rowid / bm25 / modified_ms 轻量标量，
  // 截断 LIMIT 后再回表取 64KB search_text，消除带过滤条件时的巨型排序拷贝。
  const sql = ftsOnly
    ? `
      WITH fts_hits AS (
        SELECT rowid, bm25(session_index_fts, 10.0, 6.0, 2.0, 1.0, 1.0) AS fts_rank
        FROM session_index_fts
        WHERE session_index_fts MATCH ?
        ORDER BY fts_rank ASC, rowid DESC
        LIMIT ?
      )
      SELECT s.id, s.path, s.cwd, s.name, s.first_message, s.message_count, s.created_at, s.modified_at, s.file_size_bytes, s.mtime_ms, s.search_text
      FROM fts_hits
      JOIN session_index s ON s.rowid = fts_hits.rowid
      ORDER BY fts_hits.fts_rank ASC, fts_hits.rowid DESC
    `
    : `
      WITH ranked AS (
        SELECT s.rowid, bm25(session_index_fts, 10.0, 6.0, 2.0, 1.0, 1.0) AS fts_rank, s.modified_ms
        FROM session_index_fts
        JOIN session_index s ON s.rowid = session_index_fts.rowid
        ${whereClause}
        ORDER BY fts_rank ASC, s.modified_ms DESC
        LIMIT ?
      )
      SELECT s.id, s.path, s.cwd, s.name, s.first_message, s.message_count, s.created_at, s.modified_at, s.file_size_bytes, s.mtime_ms, s.search_text
      FROM ranked
      JOIN session_index s ON s.rowid = ranked.rowid
      ORDER BY ranked.fts_rank ASC, ranked.modified_ms DESC
    `;

  try {
    return getCachedStatement(db, sql).all(...params, maxRows).map(options.rowToRecord);
  } catch {
    // catch-ok: FTS5 MATCH 对特殊控制符/畸形语法或损坏索引抛错时平滑降级为主表检索
    try {
      return buildPlainTableQuery(db, {
        terms: options.terms,
        cwdKey: options.cwdKey,
        fromMs: options.fromMs,
        toMs: options.toMs,
        maxRows,
        rowToRecord: options.rowToRecord
      });
    } catch {
      // catch-ok: 降级查询仍失败时返回空集，保障检索接口不抛未捕获异常
      return [];
    }
  }
}

/** 对检索候选会话记录执行精确子串复核与多维相关性评分排序 */
export function scoreAndRankIndexedRecords<
  T extends {
    id: string;
    path: string;
    cwd: string;
    name: string;
    firstMessage: string;
    modifiedAt: string;
    searchText: string;
  }
>(
  records: T[],
  query: string,
  toEpochMs: (iso: string) => number
): Array<{ record: T; score: number }> {
  const normalized = query.trim().toLowerCase();
  const sortDesc = (items: T[]): Array<{ record: T; score: number }> =>
    [...items]
      .sort((a, b) => {
        const diff = toEpochMs(b.modifiedAt) - toEpochMs(a.modifiedAt);
        return diff !== 0 ? diff : a.path.localeCompare(b.path);
      })
      .map((record) => ({ record, score: 0 }));

  if (!normalized) return sortDesc(records);
  const terms = normalized.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return sortDesc(records);

  const scored: Array<{ record: T; score: number; modifiedMs: number }> = [];
  for (const rec of records) {
    const nameLower = rec.name.toLowerCase();
    const firstLower = rec.firstMessage.toLowerCase();
    const cwdLower = rec.cwd.toLowerCase();
    const idLower = rec.id.toLowerCase();
    let searchLower: string | null = null;
    let allMatched = true;
    for (const term of terms) {
      if (
        nameLower.includes(term) ||
        firstLower.includes(term) ||
        cwdLower.includes(term) ||
        idLower.includes(term)
      ) {
        continue;
      }
      if (searchLower === null) {
        searchLower = rec.searchText.toLowerCase();
      }
      if (!searchLower.includes(term)) {
        allMatched = false;
        break;
      }
    }
    if (!allMatched) continue;

    if (searchLower === null) {
      searchLower = rec.searchText.toLowerCase();
    }
    let score = 0;
    if (nameLower.includes(normalized)) score += 100;
    if (firstLower.includes(normalized)) score += 80;
    if (searchLower.includes(normalized)) score += 40;
    for (const term of terms) {
      if (nameLower.includes(term)) score += 20;
      if (firstLower.includes(term)) score += 10;
      if (cwdLower.includes(term) || idLower.includes(term)) score += 5;
    }
    scored.push({ record: rec, score, modifiedMs: toEpochMs(rec.modifiedAt) });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.modifiedMs !== a.modifiedMs) return b.modifiedMs - a.modifiedMs;
    return a.record.path.localeCompare(b.record.path);
  });
  return scored.map(({ record, score }) => ({ record, score }));
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 按 UTF-16 代理对安全边界切片，避免在 emoji / 扩展汉字等双码元字符中间截断导致 lone surrogate。
 */
function sliceUtf16Safe(
  text: string,
  start: number,
  end: number,
  expandStart: boolean = true
): { slice: string; start: number; end: number } {
  let safeStart = Math.max(0, Math.min(text.length, start));
  let safeEnd = Math.max(safeStart, Math.min(text.length, end));
  if (
    safeStart > 0 &&
    safeStart < text.length &&
    isLowSurrogate(text.charCodeAt(safeStart)) &&
    isHighSurrogate(text.charCodeAt(safeStart - 1))
  ) {
    safeStart = expandStart ? safeStart - 1 : safeStart + 1;
  }
  if (
    safeEnd > safeStart &&
    safeEnd < text.length &&
    isHighSurrogate(text.charCodeAt(safeEnd - 1)) &&
    isLowSurrogate(text.charCodeAt(safeEnd))
  ) {
    safeEnd -= 1;
  }
  if (safeEnd <= safeStart) {
    return { slice: "", start: safeStart, end: safeStart };
  }
  return { slice: text.slice(safeStart, safeEnd), start: safeStart, end: safeEnd };
}

/**
 * 大小写不敏感查找首个命中词的原串 UTF-16 区间；兼容如 "İ" -> "i\u0307" 的 Unicode 长度展开。
 */
function findCaseInsensitiveSpan(
  text: string,
  terms: readonly string[]
): { start: number; length: number } | null {
  if (terms.length === 0) return null;
  const lower = text.toLowerCase();
  if (lower.length === text.length) {
    let bestIdx = -1;
    let bestLen = 0;
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestLen = term.length;
      }
    }
    return bestIdx !== -1 ? { start: bestIdx, length: bestLen } : null;
  }

  let loweredText = "";
  const lowerToOrigStart: number[] = [];
  const lowerToOrigEnd: number[] = [];
  for (let origIdx = 0; origIdx < text.length; ) {
    const cp = text.codePointAt(origIdx) ?? 0;
    const charLen = cp > 0xffff ? 2 : 1;
    const low = text.slice(origIdx, origIdx + charLen).toLowerCase();
    for (let j = 0; j < low.length; j += 1) {
      lowerToOrigStart.push(origIdx);
      lowerToOrigEnd.push(origIdx + charLen);
    }
    loweredText += low;
    origIdx += charLen;
  }

  let bestLowerIdx = -1;
  let bestTermLen = 0;
  for (const term of terms) {
    const idx = loweredText.indexOf(term);
    if (idx !== -1 && (bestLowerIdx === -1 || idx < bestLowerIdx)) {
      bestLowerIdx = idx;
      bestTermLen = term.length;
    }
  }
  if (bestLowerIdx === -1) return null;
  const origStart = lowerToOrigStart[bestLowerIdx] ?? 0;
  const origEnd =
    bestTermLen > 0
      ? (lowerToOrigEnd[bestLowerIdx + bestTermLen - 1] ?? text.length)
      : origStart;
  return { start: origStart, length: Math.max(0, origEnd - origStart) };
}

/**
 * 从命中记录的全文摘要、首条消息或标题中提取简洁的上下文预览片段。
 */
export function extractMatchSnippet(
  record: {
    name: string;
    firstMessage: string;
    searchText: string;
    cwd: string;
    id: string;
  },
  query: string,
  maxLen: number = 140
): SessionSearchSnippetResult {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  // searchText 头部拼接了 `name cwd id `，提取上下文优先从正文区域找真实命中点
  const headPrefix = [record.name, record.cwd, record.id].filter(Boolean).join(" ");
  const bodyCandidate =
    headPrefix && record.searchText.startsWith(headPrefix)
      ? record.searchText.slice(headPrefix.length).trim()
      : record.searchText;

  const fields: Array<{ field: SessionSearchMatchedField; text: string }> = [
    { field: "searchText", text: bodyCandidate || record.searchText },
    { field: "firstMessage", text: record.firstMessage },
    { field: "name", text: record.name },
    { field: "cwd", text: record.cwd },
    { field: "id", text: record.id }
  ];

  for (const { field, text: raw } of fields) {
    // Mask before extracting a window, which could otherwise expose a token suffix.
    const text = redactSessionPreview(raw);
    if (!text) continue;
    const match = findCaseInsensitiveSpan(text, terms);
    if (match) {
      const halfWindow = Math.max(24, Math.floor((maxLen - match.length) / 2));
      const rawStart = Math.max(0, match.start - halfWindow);
      const rawEnd = Math.min(text.length, match.start + match.length + halfWindow);
      const { slice, start, end } = sliceUtf16Safe(text, rawStart, rawEnd, true);
      const prefix = start > 0 ? "..." : "";
      const suffix = end < text.length ? "..." : "";
      return {
        snippet: `${prefix}${slice.trim()}${suffix}`,
        matchedField: field
      };
    }
  }

  const fallback = redactSessionPreview(record.firstMessage || record.searchText || record.name).trim();
  const sliced =
    fallback.length > maxLen
      ? `${sliceUtf16Safe(fallback, 0, Math.max(0, maxLen - 3), false).slice}...`
      : fallback;
  return {
    snippet: sliced,
    matchedField: record.firstMessage ? "firstMessage" : "searchText"
  };
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function clampText(raw: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (raw.length <= maxLength) return raw;
  return raw.slice(0, maxLength);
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

function toValidIsoTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && Math.abs(parsed) <= MAX_DATE_EPOCH_MS) {
      return new Date(parsed).toISOString();
    }
  }
  return safeIsoFromMs(fallbackMs, Date.now());
}

interface LineVisitInfo {
  line: string;
  lineIndex: number;
  truncated: boolean;
}

/**
 * 按行同步流式扫描文件，兼容任意大小 .jsonl 且无需一次性将整文件读入单个字符串：
 * - 支持 visitor 返回 `false` 立即早停（如第 0 行非法头直接中止）；
 * - 采用分片数组规避 O(N^2) 字符串拼接；
 * - 单行超过 `maxLineChars`（如 12 MiB base64 图片负载）时切换原始字节 `Buffer.indexOf(0x0a)` 跳读，零解码零堆峰值。
 */
function forEachLineSync(
  filePath: string,
  visitor: (info: LineVisitInfo) => boolean | void,
  options?: {
    readBuffer?: Buffer;
    maxLineChars?: number;
    truncatedHeadChars?: number;
  }
): void {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = options?.readBuffer ?? Buffer.allocUnsafe(FILE_READ_CHUNK_BYTES);
    const maxLineChars = options?.maxLineChars ?? MAX_JSONL_LINE_PARSE_CHARS;
    const truncatedHeadChars = options?.truncatedHeadChars ?? OVERSIZED_LINE_HEAD_CHARS;
    let decoder = new StringDecoder("utf8");
    let carryParts: string[] = [];
    let carryLen = 0;
    let droppingOversizedLine = false;
    let oversizedHead = "";
    let lineIndex = 0;
    let stopped = false;

    const emitLine = (rawLine: string, truncated: boolean): boolean => {
      const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const keepGoing = visitor({ line: clean, lineIndex, truncated });
      lineIndex += 1;
      if (keepGoing === false) {
        stopped = true;
        return false;
      }
      return true;
    };

    const buildHeadFromCarry = (parts: string[], tail: string): string => {
      const prefix = parts.length === 0 ? "" : parts.length === 1 ? parts[0] : parts.join("");
      if (prefix.length >= truncatedHeadChars) {
        return prefix.slice(0, truncatedHeadChars);
      }
      return prefix + tail.slice(0, Math.max(0, truncatedHeadChars - prefix.length));
    };

    while (!stopped) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;

      const sliceBuf = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      let byteOffset = 0;

      while (!stopped && byteOffset < bytesRead) {
        if (droppingOversizedLine) {
          const nlByte = sliceBuf.indexOf(0x0a, byteOffset);
          if (nlByte === -1) {
            byteOffset = bytesRead;
            break;
          }
          const head = oversizedHead;
          oversizedHead = "";
          droppingOversizedLine = false;
          decoder = new StringDecoder("utf8");
          byteOffset = nlByte + 1;
          if (!emitLine(head, true)) break;
          continue;
        }

        const chunk = decoder.write(
          byteOffset === 0 ? sliceBuf : sliceBuf.subarray(byteOffset, bytesRead)
        );
        byteOffset = bytesRead;
        if (!chunk) break;

        let start = 0;
        while (!stopped && start < chunk.length) {
          const nlIdx = chunk.indexOf("\n", start);
          if (nlIdx === -1) {
            const tail = start === 0 ? chunk : chunk.slice(start);
            if (carryLen + tail.length > maxLineChars) {
              oversizedHead = buildHeadFromCarry(carryParts, tail);
              carryParts = [];
              carryLen = 0;
              droppingOversizedLine = true;
            } else {
              carryParts.push(tail);
              carryLen += tail.length;
            }
            break;
          }

          const segment = chunk.slice(start, nlIdx);
          start = nlIdx + 1;
          if (carryLen === 0) {
            if (segment.length > maxLineChars) {
              if (!emitLine(segment.slice(0, truncatedHeadChars), true)) break;
            } else if (!emitLine(segment, false)) {
              break;
            }
          } else {
            const totalLen = carryLen + segment.length;
            const parts = carryParts;
            carryParts = [];
            carryLen = 0;
            if (totalLen > maxLineChars) {
              if (!emitLine(buildHeadFromCarry(parts, segment), true)) break;
            } else {
              parts.push(segment);
              if (!emitLine(parts.join(""), false)) break;
            }
          }
        }
      }
    }

    if (!stopped) {
      if (droppingOversizedLine) {
        emitLine(oversizedHead, true);
      } else {
        const rest = decoder.end();
        if (rest) {
          if (carryLen + rest.length > maxLineChars) {
            emitLine(buildHeadFromCarry(carryParts, rest), true);
            carryParts = [];
            carryLen = 0;
          } else {
            carryParts.push(rest);
            carryLen += rest.length;
          }
        }
        if (carryLen > 0) {
          emitLine(carryParts.length === 1 ? carryParts[0] : carryParts.join(""), false);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function extractOversizedLineText(head: string): string {
  const textMatch = head.match(/"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const contentMatch = textMatch ?? head.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!contentMatch?.[1]) return "";
  try {
    const decoded = JSON.parse(`"${contentMatch[1]}"`);
    return typeof decoded === "string" ? decoded : "";
  } catch {
    // catch-ok: 超长行截断在转义序列中间时安全放弃文本提取，仍保留计数与时间戳
    return "";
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
    trustedStat?: boolean;
    readBuffer?: Buffer;
  }
): IndexedSessionRecord | null {
  const resolvedPath = path.resolve(filePath);
  const maxFirstMessageLength =
    options?.maxFirstMessageLength ?? DEFAULT_MAX_FIRST_MESSAGE_LENGTH;
  const maxSearchTextLength =
    options?.maxSearchTextLength ?? DEFAULT_MAX_SEARCH_TEXT_LENGTH;

  let stats: fs.Stats;
  try {
    if (options?.trustedStat && options.stats) {
      stats = options.stats;
    } else {
      const lstat = fs.lstatSync(resolvedPath);
      if (lstat.isSymbolicLink()) return null;
      stats = options?.stats ?? lstat;
    }
    if (!stats.isFile() || stats.size === 0) return null;
  } catch {
    // catch-ok: 文件不存在或无权限 stat 时按无效会话安全跳过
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
    forEachLineSync(
      resolvedPath,
      ({ line: rawLine, lineIndex: idx, truncated }) => {
        if (state.invalidHeader) return false;
        const line = idx === 0 && rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine;
        const trimmed = line.trim();
        if (!trimmed) return;

        if (truncated) {
          if (!state.header) {
            state.invalidHeader = true;
            return false;
          }
          if (!/"type"\s*:\s*"message"/.test(trimmed)) return;
          state.messageCount += 1;
          const roleMatch = trimmed.match(/"role"\s*:\s*"(user|assistant)"/);
          if (!roleMatch) return;
          const role = roleMatch[1];
          const numTsMatch = trimmed.match(/"timestamp"\s*:\s*(\d{10,16})/);
          if (numTsMatch) {
            const parsedNum = Number(numTsMatch[1]);
            if (Number.isFinite(parsedNum) && parsedNum > 0) {
              state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, parsedNum);
            }
          } else {
            const isoTsMatch = trimmed.match(/"timestamp"\s*:\s*"([^"]{8,40})"/);
            if (isoTsMatch) {
              const parsedTs = Date.parse(isoTsMatch[1]);
              if (!Number.isNaN(parsedTs) && parsedTs > 0) {
                state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, parsedTs);
              }
            }
          }
          const needsFirst = !state.firstMessage && role === "user";
          if (needsFirst || state.searchChunkChars < maxSearchTextLength) {
            const extracted = stripEquaxisControlBlocks(extractOversizedLineText(trimmed));
            if (extracted) {
              if (needsFirst) {
                state.firstMessage = clampText(extracted, maxFirstMessageLength);
              }
              appendSearchChunk(extracted);
            }
          }
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // catch-ok: 损坏或半截写入的 JSON 行直接跳过，保障索引构建不崩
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
            return false;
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
          if (state.searchChunkChars < maxSearchTextLength && typeof entry.summary === "string") {
            appendSearchChunk(entry.summary);
          }
          return;
        }

        if (entry.type === "custom_message" && entry.display !== false) {
          if (state.searchChunkChars < maxSearchTextLength) {
            const text = extractMessageText(entry.content);
            if (text) appendSearchChunk(text);
          }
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

        const needsFirstMessage = !state.firstMessage && role === "user";
        if (!needsFirstMessage && state.searchChunkChars >= maxSearchTextLength) {
          return;
        }

        const normalized = stripEquaxisControlBlocks(extractMessageText(msgRec.content));
        if (!normalized) return;

        if (needsFirstMessage) {
          state.firstMessage = clampText(normalized, maxFirstMessageLength);
        }
        appendSearchChunk(normalized);
      },
      { readBuffer: options?.readBuffer }
    );
  } catch {
    // catch-ok: 流式读取会话文件出现 I/O 错误时按不可解析条目安全跳过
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

  const explicitName = !isPlaceholderSessionName(state.sessionInfoName, state.header.id)
    ? state.sessionInfoName
    : "";
  const derivedName =
    explicitName ||
    deriveSessionTitleFromMessage(state.firstMessage) ||
    `Session ${state.header.id.slice(0, 8)}`;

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
