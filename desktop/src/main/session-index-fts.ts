import type { SqliteDatabaseSync, SqliteParamValue } from "./session-index.js";
import { redactSessionPreview } from "../shared/session-naming.js";

/** 当前 SQLite 会话索引 Schema 版本（v1：引入 FTS5 trigram 全文索引与自动同步触发器） */
export const SESSION_INDEX_SCHEMA_VERSION = 1;

/** 单会话全文检索文本的最大保留字符数（64KB，支持长对话中后段检索） */
export const DEFAULT_MAX_SEARCH_TEXT_LENGTH = 65_536;
export const DEFAULT_MAX_FIRST_MESSAGE_LENGTH = 500;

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

export function clampText(raw: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (raw.length <= maxLength) return raw;
  return raw.slice(0, maxLength);
}
