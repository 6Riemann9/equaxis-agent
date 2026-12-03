import { MEMORY_LIMITS } from "#protocol/memory-port";
import { scanMemoryFiles } from "./scanner.mjs";

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const ENGLISH_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "into", "onto", "about", "what", "when",
  "where", "which", "who", "how", "why", "all", "any", "can", "will", "just",
  "than", "then", "also", "only", "use", "using", "used", "is", "in", "on",
  "to", "of", "at", "by", "as", "an", "or", "if", "it", "be", "do", "no", "so",
  "we", "he", "my", "you", "your", "they", "their", "our", "its", "them", "been",
  "being", "more", "most", "such", "there", "here", "does", "did", "done"
]);

const CHINESE_STOPWORDS = new Set([
  "的", "了", "在", "是", "和", "与", "或", "对", "将", "把", "被", "给", "从",
  "向", "到", "为", "而", "也", "都", "就", "还", "很", "更", "最", "个", "种",
  "这", "那", "我", "你", "他", "她", "它", "们", "有", "无", "不", "没", "已",
  "会", "能", "要", "可", "以", "上", "下", "中", "内", "外", "及", "于", "着",
  "以及", "可以", "进行", "使用", "通过", "关于", "如果", "因为", "所以", "但是"
]);

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const DEFAULT_SIDE_QUERY_CANDIDATE_CAP = 30;

function isStopword(token) {
  return ENGLISH_STOPWORDS.has(token) || CHINESE_STOPWORDS.has(token);
}

/**
 * 零外部依赖的中英双语分词器：提取英文/数字词元，并对中文提取单字与相邻二元组，过滤常见停用词。
 */
export function tokenizeText(text, { filterStopwords = true } = {}) {
  const normalized = String(text ?? "").toLowerCase();
  if (!normalized.trim()) return [];

  const rawTokens = [];
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9_-]*/g)) {
    const word = match[0];
    if (word.length >= 2 || /^\d+$/.test(word)) rawTokens.push(word);
    if (word.includes("-") || word.includes("_")) {
      for (const part of word.split(/[-_]+/)) {
        if (part.length >= 2 || /^\d+$/.test(part)) rawTokens.push(part);
      }
    }
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    for (let i = 0; i < run.length; i += 1) {
      rawTokens.push(run[i]);
      if (i + 1 < run.length) {
        rawTokens.push(run.slice(i, i + 2));
      }
    }
  }

  if (!filterStopwords) return rawTokens;
  const filtered = rawTokens.filter((token) => !isStopword(token));
  // 若整句均为停用词，保留原始词元避免极短查询退化为空
  return filtered.length > 0 ? filtered : rawTokens;
}

function buildTermFreqMap(tokens) {
  const map = new Map();
  for (const token of tokens) {
    map.set(token, (map.get(token) ?? 0) + 1);
  }
  return { map, length: tokens.length };
}

function prepareCorpus(files) {
  const docs = [];
  const docFreq = new Map();
  let sumTitleLen = 0;
  let sumMetaLen = 0;
  let sumBodyLen = 0;

  for (const file of files) {
    const title = buildTermFreqMap(tokenizeText(`${file.name} ${file.relPath}`));
    const meta = buildTermFreqMap(tokenizeText(`${file.description} ${file.tags.join(" ")} ${file.type}`));
    const body = buildTermFreqMap(tokenizeText(file.body));

    sumTitleLen += title.length;
    sumMetaLen += meta.length;
    sumBodyLen += body.length;

    const docTokens = new Set([...title.map.keys(), ...meta.map.keys(), ...body.map.keys()]);
    for (const token of docTokens) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
    }

    docs.push({ file, title, meta, body });
  }

  const count = Math.max(1, files.length);
  return {
    docs,
    docFreq,
    totalDocs: files.length,
    avgTitleLen: Math.max(1, sumTitleLen / count),
    avgMetaLen: Math.max(1, sumMetaLen / count),
    avgBodyLen: Math.max(1, sumBodyLen / count)
  };
}

function scoreFieldBm25(uniqueQueryTokens, hasCjkBigram, fieldData, avgdl, weight, docFreq, totalDocs) {
  if (fieldData.map.size === 0 || uniqueQueryTokens.length === 0) return 0;

  let score = 0;
  const lengthFactor = 1 - BM25_B + BM25_B * (fieldData.length / Math.max(1, avgdl));
  for (const token of uniqueQueryTokens) {
    const tf = fieldData.map.get(token) ?? 0;
    if (tf <= 0) continue;

    const df = docFreq.get(token) ?? 0;
    // 带 +1 平滑的 Okapi BM25 IDF，确保小语料下高共有词仍保持正向低权而不归零
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    const tfNorm = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthFactor);

    let cjkWeight = 1.0;
    if (CJK_CHAR_RE.test(token)) {
      if (token.length === 2) cjkWeight = 1.5;
      else if (hasCjkBigram && token.length === 1) cjkWeight = 0.45;
    }

    score += weight * cjkWeight * idf * tfNorm;
  }
  return score;
}

function toSearchItem(file, score) {
  return {
    id: file.relPath,
    path: file.relPath,
    name: file.name,
    description: file.description,
    type: file.type,
    area: file.area,
    wing: file.area,
    room: file.type,
    hall: file.type,
    content: file.body || file.description || file.raw,
    score: Number(score.toFixed(4)),
    updatedAt: file.updatedAt,
    createdAt: file.updatedAt,
    age: file.age,
    stale: file.age.stale,
    warning: file.age.warning
  };
}

/**
 * 基于全量轻量语料索引（BM25 + 停用词 + IDF + 字段长度归一化）的本地记忆检索（纯只读）。
 * 支持通过 `files` 注入单次扫描快照避免重复读盘，默认检索全量笔记突破 mtime 200 篇盲截。
 */
export function searchMemories(
  memoryRoot,
  query,
  {
    limit = 5,
    types = null,
    maxFiles = null,
    files = null,
    now = Date.now()
  } = {}
) {
  const cap = Math.max(1, Math.min(50, Number(limit) || 5));
  const snapshot = Array.isArray(files)
    ? files
    : scanMemoryFiles(memoryRoot, { maxFiles: maxFiles ?? Infinity, includeWiki: true, now });
  if (!snapshot.length) return [];

  const typeFilter = Array.isArray(types) && types.length
    ? new Set(types.map((t) => String(t).trim().toLowerCase()))
    : null;

  const filtered = typeFilter
    ? snapshot.filter((file) => typeFilter.has(file.type) || typeFilter.has(file.area))
    : snapshot;
  if (!filtered.length) return [];

  const trimmedQuery = String(query ?? "").trim();
  if (!trimmedQuery) {
    return filtered.slice(0, cap).map((file) => toSearchItem(file, 1));
  }

  const queryTokens = tokenizeText(trimmedQuery);
  if (!queryTokens.length) return [];
  const uniqueQueryTokens = [...new Set(queryTokens)];
  const hasCjkBigram = uniqueQueryTokens.some((token) => CJK_CHAR_RE.test(token) && token.length === 2);

  const corpus = prepareCorpus(filtered);
  const ranked = [];

  for (const doc of corpus.docs) {
    const titleScore = scoreFieldBm25(
      uniqueQueryTokens,
      hasCjkBigram,
      doc.title,
      corpus.avgTitleLen,
      4.0,
      corpus.docFreq,
      corpus.totalDocs
    );
    const metaScore = scoreFieldBm25(
      uniqueQueryTokens,
      hasCjkBigram,
      doc.meta,
      corpus.avgMetaLen,
      3.0,
      corpus.docFreq,
      corpus.totalDocs
    );
    const bodyScore = scoreFieldBm25(
      uniqueQueryTokens,
      hasCjkBigram,
      doc.body,
      corpus.avgBodyLen,
      1.0,
      corpus.docFreq,
      corpus.totalDocs
    );

    const lexicalScore = titleScore + metaScore + bodyScore;
    if (lexicalScore <= 0) continue;

    // 轻微时效加权：同分下优先近期记忆
    const recencyBoost = 0.05 / (1 + doc.file.age.days * 0.05);
    ranked.push(toSearchItem(doc.file, lexicalScore + recencyBoost));
  }

  ranked.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
  return ranked.slice(0, cap);
}

function normalizeCandidatePath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/memories\//, "")
    .replace(/^\/+/, "");
}

/**
 * Just-in-Time 按需记忆筛选（对齐 Claude Code `findRelevantMemories`）：
 * 先基于全量笔记执行 BM25 词法 Top-K 预筛，再将候选轻量 manifest（绝不泄露正文）送入可选 sideQuery；
 * 严格白名单过滤并封顶 5 篇，sideQuery 未配置或异常时无缝复用预筛词法结果。
 */
export async function findRelevantMemories(
  memoryRoot,
  query,
  {
    maxFiles = MEMORY_LIMITS.MAX_RELEVANT_FILES,
    sideQuery = null,
    alreadyLoaded = [],
    scanLimit = null,
    files = null,
    prefilterLimit = DEFAULT_SIDE_QUERY_CANDIDATE_CAP,
    now = Date.now()
  } = {}
) {
  const cap = Math.max(
    1,
    Math.min(MEMORY_LIMITS.MAX_RELEVANT_FILES, Number(maxFiles) || MEMORY_LIMITS.MAX_RELEVANT_FILES)
  );
  const snapshot = Array.isArray(files)
    ? files
    : scanMemoryFiles(memoryRoot, { maxFiles: scanLimit ?? Infinity, includeWiki: true, now });
  if (!snapshot.length) return [];

  const loadedSet = new Set((alreadyLoaded ?? []).map(normalizeCandidatePath).filter(Boolean));
  const candidates = snapshot.filter((file) => !loadedSet.has(file.relPath));
  if (!candidates.length) return [];

  const byRelPath = new Map(candidates.map((file) => [file.relPath, file]));
  const topKLimit = Math.max(cap, Number(prefilterLimit) || DEFAULT_SIDE_QUERY_CANDIDATE_CAP);

  // 先做一次基于同一内存快照的词法 Top-K 排序，既突破 200 篇盲截，又避免把海量清单塞进 sideQuery
  const lexicalHits = searchMemories(memoryRoot, query, {
    limit: topKLimit,
    files: candidates,
    now
  });

  if (typeof sideQuery === "function") {
    let orderedCandidates = candidates;
    if (candidates.length > topKLimit) {
      const pickedSet = new Set();
      const topFiles = [];
      for (const hit of lexicalHits) {
        const matched = byRelPath.get(hit.path);
        if (matched && !pickedSet.has(matched.relPath)) {
          pickedSet.add(matched.relPath);
          topFiles.push(matched);
        }
      }
      for (const file of candidates) {
        if (topFiles.length >= topKLimit) break;
        if (!pickedSet.has(file.relPath)) {
          pickedSet.add(file.relPath);
          topFiles.push(file);
        }
      }
      orderedCandidates = topFiles;
    }

    const manifest = orderedCandidates.map((file) => ({
      path: file.relPath,
      name: file.name,
      type: file.type,
      area: file.area,
      description: file.description,
      age: file.age.label
    }));
    try {
      const picked = await sideQuery({
        query: String(query ?? ""),
        manifest,
        maxFiles: cap
      });
      if (Array.isArray(picked) && picked.length > 0) {
        const selected = [];
        const seen = new Set();
        for (const item of picked) {
          const rawPath = typeof item === "string" ? item : item?.path;
          const rel = normalizeCandidatePath(rawPath);
          const matched = byRelPath.get(rel);
          if (!matched || seen.has(matched.relPath)) continue;
          seen.add(matched.relPath);
          selected.push(toSearchItem(matched, 10 - selected.length * 0.1));
          if (selected.length >= cap) break;
        }
        if (selected.length > 0) return selected;
      }
    } catch {
      // fail-open：轻量模型选路异常自动降级为确定性词法检索
    }
  }

  return lexicalHits.slice(0, cap);
}
