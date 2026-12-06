import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { tokenizeText } from "./retriever.mjs";

const DEFAULT_VECTOR_DIMS = 64;
const ONE_DAY_MS = 86_400_000;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const clamp01 = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : 0);

function hash32(text, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  return (h ^ (h >>> 13)) >>> 0;
}

function extractHybridTokens(text) {
  const base = tokenizeText(text, { filterStopwords: true });
  const seen = new Set(base);
  const out = [...base];
  for (const m of String(text ?? "").normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}_-]+/gu)) {
    if (m[0].length >= 2 && !seen.has(m[0])) { seen.add(m[0]); out.push(m[0]); }
  }
  return out;
}

/** 零外部依赖本地语义向量化：结合 Unicode 词元与字符 2/3-gram 哈希投影至定长向量并做 L2 归一化。 */
export function embedTextLocal(text, dims = DEFAULT_VECTOR_DIMS) {
  const safeDims = Number.isInteger(dims) && dims > 0 ? dims : DEFAULT_VECTOR_DIMS;
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase().trim();
  if (!normalized) return new Array(safeDims).fill(0);
  const counts = new Map();
  const add = (k, baseW) => {
    const prev = counts.get(k);
    counts.set(k, { baseW, n: (prev?.n ?? 0) + 1 });
  };
  for (const tok of extractHybridTokens(normalized)) add(`t:${tok}`, 2.5);
  for (const m of normalized.matchAll(/[\p{L}\p{N}]+/gu)) {
    const chars = Array.from(m[0]).slice(0, 128);
    for (let i = 0; i < chars.length - 1; i += 1) {
      add(`2:${chars[i]}${chars[i + 1]}`, 0.45);
      if (i + 2 < chars.length) add(`3:${chars[i]}${chars[i + 1]}${chars[i + 2]}`, 0.85);
    }
  }
  const vec = new Float64Array(safeDims);
  for (const [feature, { baseW, n }] of counts.entries()) {
    const w = baseW * (1 + Math.log(n));
    const h1 = hash32(feature, 0x811c9dc5);
    const h2 = hash32(feature, 0x9e3779b1);
    vec[h1 % safeDims] += ((h2 & 1) === 0 ? 1 : -1) * w;
    if (safeDims >= 16) vec[h2 % safeDims] += ((h1 & 2) === 0 ? 1 : -1) * (w * 0.5);
  }
  let sqNorm = 0;
  for (let i = 0; i < safeDims; i += 1) sqNorm += vec[i] * vec[i];
  const norm = Math.sqrt(sqNorm);
  return norm === 0 ? new Array(safeDims).fill(0) : Array.from(vec, (v) => v / norm);
}

/** 计算两个定长向量间的余弦相似度，长度不一致或零向量安全返回 0。 */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || typeof vecA.length !== "number" || vecA.length === 0 || vecA.length !== vecB.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b; normA += a * a; normB += b * b;
  }
  return normA === 0 || normB === 0 ? 0 : Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

const makeProbeStatus = (sqliteSupported, fts5Supported, reason = null) => ({
  ok: true, sqliteSupported, fts5Supported,
  backend: fts5Supported ? "sqlite-fts5" : "js-bm25",
  degraded: !fts5Supported, degradationBadge: fts5Supported ? null : "degraded:js-bm25", reason
});

function probeDatabaseFts5(sqliteMod, forceJsFallback) {
  if (forceJsFallback) return makeProbeStatus(Boolean(sqliteMod?.DatabaseSync), false, "forceJsFallback enabled");
  if (typeof sqliteMod?.DatabaseSync !== "function") return makeProbeStatus(false, false, "node:sqlite DatabaseSync unavailable");
  let db = null;
  try {
    db = new sqliteMod.DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE __fts5_probe USING fts5(content)");
    return makeProbeStatus(true, true);
  } catch (err) {
    return makeProbeStatus(true, false, err instanceof Error ? err.message : String(err));
  } finally {
    try { db?.close(); } catch { /* catch-ok: 关闭 FTS5 探测临时连接失败可安全忽略 */ }
  }
}

/** 异步安全探测当前运行时是否支持 `node:sqlite` (`DatabaseSync`) 与 FTS5 虚拟表。 */
export async function detectSqliteFts5Support({ sqliteLoader = null, forceJsFallback = false } = {}) {
  let mod = null;
  if (!forceJsFallback) {
    try { mod = typeof sqliteLoader === "function" ? await sqliteLoader() : await import("node:sqlite"); }
    catch { mod = null; /* catch-ok: 运行时不支持 node:sqlite 时返回降级标牌走纯 JS BM25 */ }
  }
  return { ...probeDatabaseFts5(mod, forceJsFallback), sqliteMod: mod };
}

function probeSqliteFts5Sync({ sqliteLoader = null, forceJsFallback = false } = {}) {
  let mod = null;
  if (!forceJsFallback) {
    try { mod = typeof sqliteLoader === "function" ? sqliteLoader() : createRequire(import.meta.url)("node:sqlite"); }
    catch { mod = null; /* catch-ok: 运行时不支持 node:sqlite 时自动降级至纯 JS BM25 词法索引 */ }
  }
  return { ...probeDatabaseFts5(mod, forceJsFallback), sqliteMod: mod };
}

function normalizeDocEntry(raw, vectorDims) {
  const entry = raw && typeof raw === "object" ? raw : {};
  const id = String(entry.id ?? entry.docId ?? "").trim();
  if (!id) throw new Error("Hybrid memory document requires a non-empty id");
  const title = String(entry.title ?? entry.name ?? entry.topicKey ?? "").trim();
  const body = String(entry.text ?? entry.content ?? entry.body ?? entry.summary ?? entry.description ?? "").trim();
  const tags = Array.isArray(entry.tags) ? entry.tags.map((t) => String(t ?? "").trim()).filter(Boolean) : [];
  const metaParts = [entry.category, entry.topicKey, entry.projectRoot, ...tags].filter(Boolean);
  const fullText = [title, body, metaParts.join(" ")].filter(Boolean).join(" ").trim();
  const titleTokens = extractHybridTokens(title);
  const bodyTokens = extractHybridTokens(`${body} ${metaParts.join(" ")}`);
  const weightedTf = new Map();
  for (const t of titleTokens) weightedTf.set(t, (weightedTf.get(t) ?? 0) + 3.0);
  for (const t of bodyTokens) weightedTf.set(t, (weightedTf.get(t) ?? 0) + 1.0);
  return {
    id, title, body, tokensText: [...titleTokens, ...bodyTokens].join(" "),
    weightedTf, weightedLen: titleTokens.length * 3 + bodyTokens.length, tokenSet: new Set(weightedTf.keys()),
    vector: Array.isArray(entry.vector) && entry.vector.length === vectorDims ? entry.vector : embedTextLocal(fullText, vectorDims),
    confidence: entry.confidence, decayedConfidence: entry.decayedConfidence,
    observedAt: entry.observedAt ?? entry.updatedAt ?? null,
    metadata: entry.metadata && typeof entry.metadata === "object" ? entry.metadata : {}, entry
  };
}

function resolveDocConfidence(rec, nowMs, decayDays) {
  if (Number.isFinite(Number(rec.decayedConfidence))) return clamp01(rec.decayedConfidence);
  const base = rec.confidence === undefined ? 1 : clamp01(rec.confidence);
  if (decayDays > 0 && rec.observedAt) {
    const obsMs = typeof rec.observedAt === "number" ? rec.observedAt : Date.parse(String(rec.observedAt));
    if (Number.isFinite(obsMs)) return clamp01(base * Math.pow(0.5, Math.max(0, (nowMs - obsMs) / ONE_DAY_MS) / decayDays));
  }
  return base;
}

function scoreJsBm25(docs, queryTokens) {
  const uniqueTokens = [...new Set(queryTokens)];
  const totalDocs = docs.length;
  if (!totalDocs || !uniqueTokens.length) return new Map();
  const docFreq = new Map();
  let sumLen = 0;
  for (const rec of docs) { sumLen += rec.weightedLen; for (const t of rec.tokenSet) docFreq.set(t, (docFreq.get(t) ?? 0) + 1); }
  const avgLen = Math.max(1, sumLen / totalDocs);
  const rawScores = new Map();
  let maxRaw = 0;
  for (const rec of docs) {
    let raw = 0, matched = 0;
    const lenFactor = 1 - BM25_B + BM25_B * (rec.weightedLen / avgLen);
    for (const tok of uniqueTokens) {
      const tf = rec.weightedTf.get(tok) ?? 0;
      if (tf <= 0) continue;
      matched += 1;
      const df = docFreq.get(tok) ?? 0;
      raw += Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5)) * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lenFactor));
    }
    if (raw > 0) {
      const weighted = raw * (0.4 + 0.6 * (matched / uniqueTokens.length));
      rawScores.set(rec.id, weighted);
      if (weighted > maxRaw) maxRaw = weighted;
    }
  }
  return new Map([...rawScores.entries()].map(([id, s]) => [id, maxRaw > 0 ? clamp01((s / maxRaw) * 0.75 + (s / (s + 2.5)) * 0.25) : 0]));
}

function runSqliteTx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { fn(); db.exec("COMMIT"); }
  catch (err) { try { db.exec("ROLLBACK"); } catch { /* catch-ok: 回滚失败保持原始异常上抛 */ } throw err; }
}

function queryFts5LexicalScores(db, candidateMap, queryTokens) {
  const ftsExpr = queryTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
  const rows = db.prepare("SELECT doc_id, bm25(hybrid_docs_fts, 0.0, 3.0, 1.5, 1.0) AS rank FROM hybrid_docs_fts WHERE hybrid_docs_fts MATCH ?").all(ftsExpr);
  const rawHits = new Map();
  let maxRaw = 0;
  for (const row of rows) {
    const rec = candidateMap.get(row.doc_id);
    if (!rec) continue;
    const matched = queryTokens.filter((t) => rec.tokenSet.has(t)).length;
    const raw = Math.max(1e-6, -Number(row.rank || 0)) * (0.4 + 0.6 * (matched > 0 ? matched / queryTokens.length : 1 / queryTokens.length));
    rawHits.set(row.doc_id, raw);
    if (raw > maxRaw) maxRaw = raw;
  }
  return new Map([...rawHits.entries()].map(([id, raw]) => [id, maxRaw > 0 ? clamp01((raw / maxRaw) * 0.8 + (1 - Math.exp(-raw)) * 0.2) : 0]));
}

function openSqliteStore(dbPath, probe, safeDims, docs) {
  if (probe.backend !== "sqlite-fts5" || !probe.sqliteMod) return { db: null, ...probe };
  let db = null;
  try {
    const targetPath = dbPath === ":memory:" ? ":memory:" : path.resolve(String(dbPath));
    if (targetPath !== ":memory:") fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    db = new probe.sqliteMod.DatabaseSync(targetPath);
    db.exec(`CREATE TABLE IF NOT EXISTS hybrid_docs (doc_id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, tokens TEXT NOT NULL, confidence REAL NOT NULL, observed_at TEXT, vector_json TEXT NOT NULL, entry_json TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS hybrid_docs_fts USING fts5(doc_id UNINDEXED, title, body, tokens);`);
    for (const row of db.prepare("SELECT doc_id, entry_json, vector_json FROM hybrid_docs").all()) {
      try { docs.set(row.doc_id, normalizeDocEntry({ ...JSON.parse(row.entry_json), id: row.doc_id, vector: JSON.parse(row.vector_json) }, safeDims)); }
      catch { /* catch-ok: 跳过损坏的历史 SQLite 缓存行，防止影响索引加载 */ }
    }
    return { db, ...probe };
  } catch (err) {
    try { db?.close(); } catch { /* catch-ok: 初始化失败关闭残留句柄 */ }
    return { db: null, ...makeProbeStatus(probe.sqliteSupported, false, err instanceof Error ? err.message : String(err)) };
  }
}

const formatHit = (rec, lexicalScore, vectorScore, confidence, score, backend, degraded) => ({
  id: rec.id, title: rec.title, text: rec.body, content: rec.body, metadata: rec.metadata, entry: rec.entry,
  lexicalScore: Number(lexicalScore.toFixed(6)), vectorScore: Number(vectorScore.toFixed(6)),
  confidence: Number(confidence.toFixed(6)), score: Number(score.toFixed(6)), backend, degraded
});

/** 创建混合记忆检索引擎（SQLite FTS5 + 本地向量余弦检索；无 FTS5 时自动安全降级至纯 JS BM25）。 */
export function createHybridMemoryIndex({ dbPath = ":memory:", vectorDims = DEFAULT_VECTOR_DIMS, sqliteLoader = null, forceJsFallback = false } = {}) {
  const safeDims = Number.isInteger(vectorDims) && vectorDims > 0 ? vectorDims : DEFAULT_VECTOR_DIMS;
  const docs = new Map();
  const state = openSqliteStore(dbPath, probeSqliteFts5Sync({ sqliteLoader, forceJsFallback }), safeDims, docs);
  let { db, backend, degraded, degradationBadge, reason: degradationReason } = state;

  const upsertDocuments = (entries) => {
    const records = (Array.isArray(entries) ? entries : [entries]).filter(Boolean).map((e) => normalizeDocEntry(e, safeDims));
    if (!records.length) return { ok: true, count: 0 };
    if (db) {
      const delFts = db.prepare("DELETE FROM hybrid_docs_fts WHERE doc_id = ?");
      const insFts = db.prepare("INSERT INTO hybrid_docs_fts(doc_id, title, body, tokens) VALUES (?, ?, ?, ?)");
      const upsertMain = db.prepare(`INSERT INTO hybrid_docs(doc_id, title, body, tokens, confidence, observed_at, vector_json, entry_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET title=excluded.title, body=excluded.body,
        tokens=excluded.tokens, confidence=excluded.confidence, observed_at=excluded.observed_at, vector_json=excluded.vector_json, entry_json=excluded.entry_json`);
      runSqliteTx(db, () => {
        for (const r of records) {
          delFts.run(r.id); insFts.run(r.id, r.title, r.body, r.tokensText);
          upsertMain.run(r.id, r.title, r.body, r.tokensText, r.confidence === undefined ? 1 : clamp01(r.confidence),
            r.observedAt ? String(r.observedAt) : null, JSON.stringify(r.vector), JSON.stringify(r.entry));
        }
      });
    }
    for (const r of records) docs.set(r.id, r);
    return { ok: true, count: records.length };
  };

  const removeByDocIds = (ids) => {
    const idList = [...new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id ?? "").trim()).filter(Boolean))];
    if (!idList.length) return { ok: true, removedCount: 0, remainingCount: docs.size };
    if (db) {
      const delFts = db.prepare("DELETE FROM hybrid_docs_fts WHERE doc_id = ?");
      const delMain = db.prepare("DELETE FROM hybrid_docs WHERE doc_id = ?");
      runSqliteTx(db, () => { for (const id of idList) { delFts.run(id); delMain.run(id); } });
    }
    let removedCount = 0;
    for (const id of idList) if (docs.delete(id)) removedCount += 1;
    return { ok: true, removedCount, remainingCount: docs.size };
  };

  const search = (query, opts = {}) => {
    const { limit: rawLimit = 10, minScore = 0, minVectorScore = 0.05, lexicalWeight = 0.55, vectorWeight = 0.45, decayWithHalfLifeDays = 0 } = opts;
    const limit = Math.max(1, Number(rawLimit) || 10);
    const wSum = Number(lexicalWeight) + Number(vectorWeight) > 0 ? Number(lexicalWeight) + Number(vectorWeight) : 1;
    const nowMs = typeof opts.now === "function" ? Number(opts.now()) : Number(opts.now ?? Date.now());
    const candidates = typeof opts.filter === "function" ? [...docs.values()].filter((r) => opts.filter(r.entry)) : [...docs.values()];
    if (!candidates.length) return [];

    const trimmedQuery = String(query ?? "").trim();
    if (!trimmedQuery) {
      return candidates
        .map((r) => { const c = resolveDocConfidence(r, nowMs, Number(decayWithHalfLifeDays)); return formatHit(r, 0, 0, c, c, backend, degraded); })
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
    }

    const queryTokens = [...new Set(extractHybridTokens(trimmedQuery))];
    const queryVec = embedTextLocal(trimmedQuery, safeDims);
    let lexicalMap;
    if (db && backend === "sqlite-fts5" && queryTokens.length > 0) {
      try { lexicalMap = queryFts5LexicalScores(db, new Map(candidates.map((r) => [r.id, r])), queryTokens); }
      catch { lexicalMap = scoreJsBm25(candidates, queryTokens); /* catch-ok: FTS5 MATCH 语法异常时安全降级为 JS BM25 */ }
    } else {
      lexicalMap = scoreJsBm25(candidates, queryTokens);
    }

    const hits = [];
    for (const rec of candidates) {
      const lexicalScore = lexicalMap.get(rec.id) ?? 0;
      const vectorScore = Math.max(0, cosineSimilarity(queryVec, rec.vector));
      if (lexicalScore <= 0 && vectorScore < Number(minVectorScore)) continue;
      const confidence = resolveDocConfidence(rec, nowMs, Number(decayWithHalfLifeDays));
      const score = ((Number(lexicalWeight) / wSum) * lexicalScore + (Number(vectorWeight) / wSum) * vectorScore) * (0.4 + 0.6 * confidence);
      if (score >= Number(minScore)) hits.push(formatHit(rec, lexicalScore, vectorScore, confidence, score, backend, degraded));
    }
    return hits.sort((a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore || b.vectorScore - a.vectorScore || a.id.localeCompare(b.id)).slice(0, limit);
  };

  return {
    backend, degraded, degradationBadge, degradationReason,
    sqliteSupported: state.sqliteSupported, fts5Supported: state.fts5Supported && !degraded, vectorDims: safeDims,
    upsertDocument: (doc) => upsertDocuments([doc]), upsertDocuments, addDocuments: upsertDocuments, removeByDocIds,
    hasDocument: (id) => docs.has(String(id ?? "").trim()), listDocIds: () => [...docs.keys()], size: () => docs.size,
    search, close: () => { if (db) { try { db.close(); } catch { /* catch-ok: 关闭混合检索连接失败忽略 */ } db = null; } }
  };
}

/** 一次性针对传入条目数组执行 SQLite FTS5 + 本地向量 + 置信度混合检索。 */
export function hybridSearchEntries(entries, query, opts = {}) {
  const index = createHybridMemoryIndex({
    dbPath: opts.dbPath ?? ":memory:", vectorDims: opts.vectorDims ?? DEFAULT_VECTOR_DIMS,
    sqliteLoader: opts.sqliteLoader ?? null, forceJsFallback: Boolean(opts.forceJsFallback)
  });
  try {
    if (Array.isArray(entries) && entries.length > 0) index.upsertDocuments(entries);
    return index.search(query, opts);
  } finally {
    index.close();
  }
}
