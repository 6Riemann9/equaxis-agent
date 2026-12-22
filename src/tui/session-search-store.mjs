/**
 * Equaxis 会话索引与全文检索引擎（`session-search-store.mjs`）：
 * - 优先使用 `node:sqlite` + FTS5 trigram (`session_index_fts`) 执行全文检索
 * - 当缺少索引库或查询含非 ASCII 大小写字符时，自动安全降级至 JSONL 流式扫描
 * - 严格通过 `lstatSync` 跳过符号链接防越界，并对命中上下文执行 `#protocol/secrets` 脱敏
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import { redactSecretText } from "#protocol/secrets";

const MAX_SEARCH_TEXT_CHARS = 65_536;
const MAX_FIRST_MSG_CHARS = 500;
const CHUNK_BYTES = 64 * 1024;

function loadNodeSqliteSafe(sqliteLoader) {
  if (typeof sqliteLoader === "function") return sqliteLoader();
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite");
    return mod && typeof mod.DatabaseSync === "function" ? mod : null;
  } catch {
    // catch-ok: 运行时不支持 node:sqlite 时自动降级 JSONL 安全扫描
    return null;
  }
}

function normalizePathKey(target) {
  const resolved = path.resolve(String(target || "."));
  const root = path.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function resolveDefaultDbPath(env = process.env) {
  const override = String(env?.EQUAXIS_SESSION_INDEX_DB ?? "").trim();
  if (override) return override === ":memory:" ? ":memory:" : path.resolve(override);
  return path.join(resolveEquaxisHomeDir(undefined, env), "session-index.sqlite");
}

function resolveSessionsRoot({ sessionsRootDir, piAgentHomeDir, env = process.env } = {}) {
  if (sessionsRootDir && String(sessionsRootDir).trim()) return path.resolve(String(sessionsRootDir).trim());
  const homeTrimmed = typeof piAgentHomeDir === "string" ? piAgentHomeDir.trim() : "";
  const baseHome = homeTrimmed
    ? path.resolve(homeTrimmed)
    : (typeof env?.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
      (typeof env?.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
      os.homedir();
  const explicitAgent = !homeTrimmed
    ? (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
      (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
      ""
    : "";
  const primaryAgentDir = explicitAgent
    ? path.resolve(explicitAgent)
    : path.join(baseHome, ".equaxis", "agent");
  const primarySessions = path.join(primaryAgentDir, "sessions");
  if (fs.existsSync(primarySessions) || explicitAgent) {
    return primarySessions;
  }
  const legacySessions = path.join(baseHome, ".pi", "agent", "sessions");
  return fs.existsSync(legacySessions) ? legacySessions : primarySessions;
}

function collapseWs(raw) {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join(" ");
}

function forEachLineSync(filePath, visitor) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let lineIdx = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const combined = carry + decoder.write(buf.subarray(0, n));
      let start = 0;
      let nl = combined.indexOf("\n", start);
      while (nl !== -1) {
        let line = combined.slice(start, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        visitor(line, lineIdx++);
        start = nl + 1;
        nl = combined.indexOf("\n", start);
      }
      carry = combined.slice(start);
    }
    carry += decoder.end();
    if (carry.length > 0) visitor(carry.endsWith("\r") ? carry.slice(0, -1) : carry, lineIdx);
  } finally {
    fs.closeSync(fd);
  }
}

function collectJsonlFiles(dirPath) {
  const out = [];
  if (!dirPath || !fs.existsSync(dirPath)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    // catch-ok: 跳过无权限读取的 sessions 子目录，保障检索不中断
    return out;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) out.push(...collectJsonlFiles(abs));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) out.push(path.resolve(abs));
  }
  return out;
}

/** 安全流式解析单个 `.jsonl` 会话文件（跳过符号链接与损坏 JSON 行）。 */
export function parseSessionJsonlRecord(filePath) {
  const resolved = path.resolve(filePath);
  let stats;
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) return null;
    stats = fs.statSync(resolved);
    if (!stats.isFile() || stats.size === 0) return null;
  } catch {
    // catch-ok: 无法读取的文件或瞬态缺失文件安全忽略
    return null;
  }
  let header = null;
  let invalidHeader = false;
  let sessionInfoName;
  let messageCount = 0;
  let firstMessage = "";
  let lastActivityMs;
  const chunks = [];
  let chunkChars = 0;
  const appendChunk = (raw) => {
    if (chunkChars >= MAX_SEARCH_TEXT_CHARS) return;
    const cleaned = collapseWs(raw);
    if (!cleaned) return;
    const piece = cleaned.slice(0, MAX_SEARCH_TEXT_CHARS - chunkChars);
    chunks.push(piece);
    chunkChars += piece.length + 1;
  };
  try {
    forEachLineSync(resolved, (rawLine, idx) => {
      if (invalidHeader) return;
      const clean = (idx === 0 && rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine).trim();
      if (!clean) return;
      let entry;
      try {
        entry = JSON.parse(clean);
      } catch {
        // catch-ok: 半截写入或损坏的 JSONL 行直接跳过，保持扫描容错
        return;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      if (!header) {
        if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id.trim()) {
          invalidHeader = true;
          return;
        }
        header = {
          id: entry.id.trim(),
          cwd: typeof entry.cwd === "string" ? entry.cwd : "",
          timestamp: typeof entry.timestamp === "string" ? entry.timestamp : ""
        };
        return;
      }
      if (entry.type === "session_info") {
        sessionInfoName = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
      } else if ((entry.type === "compaction" || entry.type === "branch_summary") && typeof entry.summary === "string") {
        appendChunk(entry.summary);
      } else if (entry.type === "custom_message" && entry.display !== false) {
        appendChunk(extractContentText(entry.content));
      } else if (entry.type === "message" && entry.message && typeof entry.message === "object") {
        messageCount += 1;
        const msg = entry.message;
        if (msg.role !== "user" && msg.role !== "assistant") return;
        const ts = typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(String(entry.timestamp ?? ""));
        if (Number.isFinite(ts) && ts > 0) lastActivityMs = Math.max(lastActivityMs ?? 0, ts);
        const text = collapseWs(extractContentText(msg.content));
        if (!text) return;
        if (!firstMessage && msg.role === "user") firstMessage = text.slice(0, MAX_FIRST_MSG_CHARS);
        appendChunk(text);
      }
    });
  } catch {
    // catch-ok: 流式读取过程中 I/O 异常视作该文件不可用
    return null;
  }
  if (invalidHeader || !header) return null;
  const createdMs = Date.parse(header.timestamp);
  const createdAt = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : new Date(stats.birthtimeMs || stats.mtimeMs).toISOString();
  const modifiedAt = new Date(lastActivityMs || (Number.isFinite(createdMs) ? createdMs : stats.mtimeMs)).toISOString();
  const name = sessionInfoName || (firstMessage ? firstMessage.slice(0, 48) : "") || `Session ${header.id.slice(0, 8)}`;
  const searchText = collapseWs([name, header.cwd, header.id, ...chunks].join(" ")).slice(0, MAX_SEARCH_TEXT_CHARS);
  return {
    id: header.id,
    path: resolved,
    cwd: header.cwd,
    name,
    firstMessage,
    messageCount,
    createdAt,
    modifiedAt,
    fileSizeBytes: stats.size,
    mtimeMs: stats.mtimeMs,
    searchText
  };
}

function buildRecordFromSessionManager(sessionManager, fallbackCwd) {
  if (!sessionManager || typeof sessionManager.getEntries !== "function") return null;
  const entries = sessionManager.getEntries() ?? [];
  const id = sessionManager.getSessionId?.() || "current";
  const cwd = sessionManager.getCwd?.() || fallbackCwd || "";
  const filePath = sessionManager.getSessionFile?.() || `(内存会话:${id})`;
  const explicitName = sessionManager.getSessionName?.();
  let firstMessage = "";
  let messageCount = 0;
  let lastTs = 0;
  const chunks = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "message" && entry.message) {
      messageCount += 1;
      const role = entry.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = collapseWs(extractContentText(entry.message.content));
      if (!text) continue;
      if (!firstMessage && role === "user") firstMessage = text.slice(0, MAX_FIRST_MSG_CHARS);
      chunks.push(text);
      const ts = typeof entry.message.timestamp === "number" ? entry.message.timestamp : Date.parse(String(entry.timestamp ?? ""));
      if (Number.isFinite(ts) && ts > 0) lastTs = Math.max(lastTs, ts);
    } else if ((entry.type === "compaction" || entry.type === "branch_summary") && typeof entry.summary === "string") {
      chunks.push(collapseWs(entry.summary));
    }
  }
  const name = explicitName || (firstMessage ? firstMessage.slice(0, 48) : "") || `当前会话 ${id.slice(0, 8)}`;
  const searchText = collapseWs([name, cwd, id, ...chunks].join(" ")).slice(0, MAX_SEARCH_TEXT_CHARS);
  return {
    id,
    path: filePath,
    cwd,
    name,
    firstMessage,
    messageCount,
    createdAt: new Date(lastTs || Date.now()).toISOString(),
    modifiedAt: new Date(lastTs || Date.now()).toISOString(),
    searchText,
    isCurrent: true
  };
}

function hasNonAsciiCased(text) {
  for (const ch of String(text ?? "")) {
    if (ch.charCodeAt(0) > 0x7f && ch.toLowerCase() !== ch.toUpperCase()) return true;
  }
  return false;
}

/** 提取上下文命中片段并强制脱敏，防止检索预览回显敏感凭据。 */
export function extractSearchSnippet(record, query, maxLen = 140) {
  const terms = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const head = [record.name, record.cwd, record.id].filter(Boolean).join(" ");
  const rawSearch = String(record.searchText ?? "");
  const body = head && rawSearch.startsWith(head) ? rawSearch.slice(head.length).trim() : rawSearch;
  const fields = [
    { field: "searchText", text: body || rawSearch },
    { field: "firstMessage", text: String(record.firstMessage ?? "") },
    { field: "name", text: String(record.name ?? "") },
    { field: "cwd", text: String(record.cwd ?? "") },
    { field: "id", text: String(record.id ?? "") }
  ];
  for (const { field, text } of fields) {
    if (!text) continue;
    const lower = text.toLowerCase();
    let bestIdx = -1;
    let bestLen = 0;
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) { bestIdx = idx; bestLen = term.length; }
    }
    if (bestIdx !== -1) {
      const half = Math.max(24, Math.floor((maxLen - bestLen) / 2));
      const start = Math.max(0, bestIdx - half);
      const end = Math.min(text.length, bestIdx + bestLen + half);
      const snippet = `${start > 0 ? "..." : ""}${text.slice(start, end).trim()}${end < text.length ? "..." : ""}`;
      return { snippet: redactSecretText(snippet, { mode: "full" }), matchedField: field };
    }
  }
  const fallback = String(record.firstMessage || record.searchText || record.name || "").trim();
  const clipped = fallback.length > maxLen ? `${fallback.slice(0, maxLen - 3)}...` : fallback;
  return { snippet: redactSecretText(clipped, { mode: "full" }), matchedField: record.firstMessage ? "firstMessage" : "searchText" };
}

function rankRecords(records, query) {
  const norm = String(query ?? "").trim().toLowerCase();
  const toMs = (iso) => { const n = Date.parse(String(iso ?? "")); return Number.isNaN(n) ? 0 : n; };
  if (!norm) {
    return [...records]
      .sort((a, b) => toMs(b.modifiedAt) - toMs(a.modifiedAt) || String(a.path).localeCompare(String(b.path)))
      .map((record, i) => ({ record, score: Math.max(1, records.length - i) }));
  }
  const terms = norm.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const rec of records) {
    const nameL = String(rec.name ?? "").toLowerCase();
    const firstL = String(rec.firstMessage ?? "").toLowerCase();
    const cwdL = String(rec.cwd ?? "").toLowerCase();
    const idL = String(rec.id ?? "").toLowerCase();
    const searchL = String(rec.searchText ?? "").toLowerCase();
    const combined = `${nameL}\n${firstL}\n${cwdL}\n${idL}\n${searchL}`;
    if (!terms.every((t) => combined.includes(t))) continue;
    let score = rec.isCurrent ? 5 : 0;
    if (nameL.includes(norm)) score += 100;
    if (firstL.includes(norm)) score += 80;
    if (searchL.includes(norm)) score += 40;
    for (const t of terms) {
      if (nameL.includes(t)) score += 20;
      if (firstL.includes(t)) score += 10;
      if (cwdL.includes(t) || idL.includes(t)) score += 5;
    }
    scored.push({ record: rec, score, modifiedMs: toMs(rec.modifiedAt) });
  }
  scored.sort((a, b) => b.score - a.score || b.modifiedMs - a.modifiedMs || String(a.record.path).localeCompare(String(b.record.path)));
  return scored.map(({ record, score }) => ({ record, score }));
}

function rowToRecord(row) {
  return {
    id: String(row.id ?? ""),
    path: String(row.path ?? ""),
    cwd: String(row.cwd ?? ""),
    name: String(row.name ?? ""),
    firstMessage: String(row.first_message ?? ""),
    messageCount: Number(row.message_count ?? 0),
    createdAt: String(row.created_at ?? ""),
    modifiedAt: String(row.modified_at ?? ""),
    searchText: String(row.search_text ?? "")
  };
}

/** 将 `.jsonl` 会话文件同步写入 SQLite FTS5 trigram 索引库。 */
export function syncJsonlSessionsToSqlite({ dbPath, sessionsRootDir, piAgentHomeDir, sqliteLoader, env } = {}) {
  const sqlite = loadNodeSqliteSafe(sqliteLoader);
  if (!sqlite) return { ok: false, backend: "jsonl-scan", synced: 0 };
  const targetDb = dbPath || resolveDefaultDbPath(env);
  if (targetDb !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(targetDb)), { recursive: true });
  const db = new sqlite.DatabaseSync(targetDb);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_index (
        path_key TEXT PRIMARY KEY, id TEXT NOT NULL, path TEXT NOT NULL, cwd TEXT NOT NULL, cwd_key TEXT NOT NULL,
        name TEXT NOT NULL, first_message TEXT NOT NULL, message_count INTEGER NOT NULL, created_at TEXT NOT NULL,
        modified_at TEXT NOT NULL, modified_ms REAL NOT NULL, file_size_bytes INTEGER NOT NULL, mtime_ms REAL NOT NULL,
        search_text TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
      );
    `);
    let ftsEnabled = false;
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS session_index_fts USING fts5(
          name, first_message, search_text, cwd, id,
          content='session_index', content_rowid='rowid', tokenize='trigram'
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
      ftsEnabled = true;
    } catch {
      // catch-ok: 环境缺少 FTS5 trigram 时降级仅用主表索引
      ftsEnabled = false;
    }
    const root = resolveSessionsRoot({ sessionsRootDir, piAgentHomeDir, env });
    const files = collectJsonlFiles(root);
    const upsert = db.prepare(`
      INSERT INTO session_index (path_key, id, path, cwd, cwd_key, name, first_message, message_count, created_at, modified_at, modified_ms, file_size_bytes, mtime_ms, search_text, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path_key) DO UPDATE SET
        id=excluded.id, path=excluded.path, cwd=excluded.cwd, cwd_key=excluded.cwd_key, name=excluded.name,
        first_message=excluded.first_message, message_count=excluded.message_count, created_at=excluded.created_at,
        modified_at=excluded.modified_at, modified_ms=excluded.modified_ms, file_size_bytes=excluded.file_size_bytes,
        mtime_ms=excluded.mtime_ms, search_text=excluded.search_text, updated_at_ms=excluded.updated_at_ms
    `);
    let synced = 0;
    for (const f of files) {
      const rec = parseSessionJsonlRecord(f);
      if (!rec) continue;
      upsert.run(
        normalizePathKey(rec.path), rec.id, rec.path, rec.cwd, rec.cwd ? normalizePathKey(rec.cwd) : "",
        rec.name, rec.firstMessage, rec.messageCount, rec.createdAt, rec.modifiedAt,
        Date.parse(rec.modifiedAt) || 0, rec.fileSizeBytes, rec.mtimeMs, rec.searchText, Date.now()
      );
      synced += 1;
    }
    return { ok: true, backend: ftsEnabled ? "sqlite-fts5" : "sqlite-like", dbPath: targetDb, ftsEnabled, synced };
  } finally {
    db.close();
  }
}

function querySqliteIndex({ dbPath, query, cwdKey, limit, sqliteLoader }) {
  const sqlite = loadNodeSqliteSafe(sqliteLoader);
  if (!sqlite || !dbPath || (dbPath !== ":memory:" && !fs.existsSync(dbPath))) return null;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const hasMain = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='session_index'").get()?.ok);
    if (!hasMain) return null;
    const hasFts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='session_index_fts'").get()?.ok);
    const maxRows = Math.min(Math.max((limit || 30) * 4, 100), 500);
    const terms = String(query ?? "").trim().split(/\s+/).filter(Boolean);
    if (!terms.length) {
      const sql = cwdKey
        ? "SELECT * FROM session_index WHERE cwd_key = ? ORDER BY modified_ms DESC, path ASC LIMIT ?"
        : "SELECT * FROM session_index ORDER BY modified_ms DESC, path ASC LIMIT ?";
      const rows = cwdKey ? db.prepare(sql).all(cwdKey, maxRows) : db.prepare(sql).all(maxRows);
      return { backend: hasFts ? "sqlite-fts5" : "sqlite-like", records: rows.map(rowToRecord) };
    }
    if (hasFts && !hasNonAsciiCased(query)) {
      const longParts = [];
      const shortTerms = [];
      for (const term of terms) {
        if (Array.from(term).length >= 3) longParts.push(`"${term.replace(/"/g, '""')}"`);
        else shortTerms.push(term);
      }
      const clauses = [];
      const params = [];
      if (longParts.length) { clauses.push("session_index_fts MATCH ?"); params.push(longParts.join(" ")); }
      if (cwdKey) { clauses.push("s.cwd_key = ?"); params.push(cwdKey); }
      for (const st of shortTerms) {
        clauses.push("instr(lower(s.name || char(10) || s.first_message || char(10) || s.search_text || char(10) || s.cwd || char(10) || s.id), ?) > 0");
        params.push(st.toLowerCase());
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const sql = longParts.length
        ? `SELECT s.* FROM session_index_fts JOIN session_index s ON s.rowid = session_index_fts.rowid ${where} ORDER BY bm25(session_index_fts, 10.0, 6.0, 2.0, 1.0, 1.0) ASC, s.modified_ms DESC LIMIT ?`
        : `SELECT s.* FROM session_index s ${where} ORDER BY s.modified_ms DESC LIMIT ?`;
      params.push(maxRows);
      return { backend: "sqlite-fts5", records: db.prepare(sql).all(...params).map(rowToRecord) };
    }
    const sql = cwdKey ? "SELECT * FROM session_index WHERE cwd_key = ? ORDER BY modified_ms DESC" : "SELECT * FROM session_index ORDER BY modified_ms DESC";
    const rows = cwdKey ? db.prepare(sql).all(cwdKey) : db.prepare(sql).all();
    return { backend: "sqlite-like", records: rows.map(rowToRecord) };
  } catch {
    // catch-ok: SQLite 查询失败或数据库损坏时安全回退 JSONL 流式扫描
    return null;
  } finally {
    try { db?.close(); } catch { /* catch-ok: 关闭只读连接失败时忽略 */ }
  }
}

/**
 * 执行跨会话全文检索（SQLite FTS5 优先，自动降级 JSONL 安全扫描，并合并当前内存会话）。
 */
export function searchSessions(options = {}) {
  const query = String(options.query ?? "").trim();
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const cwdKey = options.onlyCurrentCwd && cwd ? normalizePathKey(cwd) : undefined;
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 30;
  const dbPath = options.dbPath ?? resolveDefaultDbPath(options.env);

  let backend = "jsonl-scan";
  let candidates = [];
  if (!options.forceJsonlFallback) {
    const sqliteRes = querySqliteIndex({ dbPath, query, cwdKey, limit, sqliteLoader: options.sqliteLoader });
    if (sqliteRes) {
      backend = sqliteRes.backend;
      candidates = sqliteRes.records;
    }
  }

  let totalScanned = candidates.length;
  if (backend === "jsonl-scan") {
    const root = resolveSessionsRoot(options);
    const files = collectJsonlFiles(root);
    totalScanned = files.length;
    for (const filePath of files) {
      const rec = parseSessionJsonlRecord(filePath);
      if (!rec) continue;
      if (cwdKey && (!rec.cwd || normalizePathKey(rec.cwd) !== cwdKey)) continue;
      candidates.push(rec);
    }
  }

  const curRec = options.currentSession ?? buildRecordFromSessionManager(options.sessionManager, cwd);
  if (curRec && (!cwdKey || (curRec.cwd && normalizePathKey(curRec.cwd) === cwdKey))) {
    const curKey = normalizePathKey(curRec.path);
    const existingIdx = candidates.findIndex((r) => normalizePathKey(r.path) === curKey || r.id === curRec.id);
    if (existingIdx >= 0) candidates[existingIdx] = { ...candidates[existingIdx], ...curRec, isCurrent: true };
    else candidates.unshift(curRec);
  }

  const ranked = rankRecords(candidates, query).slice(0, limit).map(({ record, score }) => {
    const { snippet, matchedField } = extractSearchSnippet(record, query);
    return {
      ...record,
      name: redactSecretText(record.name, { mode: "full" }),
      firstMessage: redactSecretText(record.firstMessage, { mode: "full" }),
      snippet,
      matchedField,
      score
    };
  });

  return { backend, query, totalScanned, results: ranked };
}
