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
  "吗", "呢", "吧", "啊", "呀", "哦", "嗯", "哈", "嘛", "啦", "帮", "请",
  "一下", "一些", "什么", "怎么", "如何", "为什么", "帮我", "看看",
  "您好", "你好", "早安", "午安", "晚安", "谢谢", "好的", "不能", "不要",
  "以及", "可以", "进行", "使用", "通过", "关于", "如果", "因为", "所以", "但是",
  "工具", "现在", "目前", "东西", "事情", "地方", "时候", "问题", "内容", "信息",
  "功能", "方式", "方法", "情况", "知道", "觉得", "需要", "应该", "继续", "再试", "一次", "试试"
]);

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const DEFAULT_SIDE_QUERY_CANDIDATE_CAP = 30;

const MULTI_CHAR_CJK_STOPWORDS = [...CHINESE_STOPWORDS]
  .filter((word) => word.length >= 2 && CJK_CHAR_RE.test(word))
  .sort((a, b) => b.length - a.length);

function isStopword(token) {
  return ENGLISH_STOPWORDS.has(token) || CHINESE_STOPWORDS.has(token);
}

/**
 * 零外部依赖的中英双语分词器：提取英文/数字词元，并对中文提取单字与相邻二元组，过滤常见停用词。
 */
export function tokenizeText(text, { filterStopwords = true, isQuery = false } = {}) {
  const normalized = String(text ?? "").toLowerCase();
  if (!normalized.trim()) return [];

  const rawTokens = [];
  const filteredTokens = [];
  const pushToken = (token, covered = false) => {
    rawTokens.push(token);
    if (!filterStopwords || (!covered && !isStopword(token))) {
      filteredTokens.push(token);
    }
  };

  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9_-]*/g)) {
    const word = match[0];
    if (word.length >= 2 || /^\d+$/.test(word)) pushToken(word);
    if (word.includes("-") || word.includes("_")) {
      for (const part of word.split(/[-_]+/)) {
        if (part.length >= 2 || /^\d+$/.test(part)) pushToken(part);
      }
    }
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    const coveredByStopword = new Uint8Array(run.length);
    if (filterStopwords) {
      for (let i = 0; i < run.length; i += 1) {
        for (const sw of MULTI_CHAR_CJK_STOPWORDS) {
          if (run.startsWith(sw, i)) {
            for (let k = i; k < i + sw.length; k += 1) {
              coveredByStopword[k] = 1;
            }
          }
        }
      }
    }
    for (let i = 0; i < run.length; i += 1) {
      pushToken(run[i], Boolean(coveredByStopword[i]));
      if (i + 1 < run.length) {
        pushToken(run.slice(i, i + 2), Boolean(coveredByStopword[i] && coveredByStopword[i + 1]));
      }
    }
  }

  if (!filterStopwords) return rawTokens;
  if (filteredTokens.length > 0) return filteredTokens;
  // 查询场景下若整句均为停用词，返回空数组避免误召回；索引侧仍保留原始词元以维持文档非空
  return isQuery ? [] : rawTokens;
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
    const meta = buildTermFreqMap(tokenizeText(`${file.description} ${file.tags.join(" ")} ${file.type} ${file.rationale??""} ${(file.relatedFiles??[]).join(" ")}`));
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
    ...(file.drift ? {drift:file.drift} : {}),
    ...(file.rationale ? {rationale:file.rationale} : {}),
    ...(file.relatedFiles ? {relatedFiles:file.relatedFiles} : {}),
    ...(file.anchorCommit ? {anchorCommit:file.anchorCommit} : {}),
    ...(file.sourceKind !== undefined ? { sourceKind: file.sourceKind } : {}),
    ...(file.dreamVerified !== undefined ? { dreamVerified: file.dreamVerified } : {}),
    ...(file.sourceSession !== undefined ? { sourceSession: file.sourceSession } : {}),
    ...(file.promoted !== undefined ? { promoted: file.promoted } : {}),
    stale: file.drift?.stale ?? file.age.stale,
    warning: file.drift?.warning ?? file.age.warning
  };
}

function searchMemoriesScored(
  memoryRoot,
  query,
  {
    limit = 5,
    types = null,
    maxFiles = null,
    files = null,
    excludePaths = null,
    hiddenPaths = null,
    now = Date.now()
  } = {}
) {
  const cap = Math.max(1, Math.min(50, Number(limit) || 5));
  const emptyResult = {
    entries: [],
    totalDocs: 0,
    strongQueryTokens: [],
    queryAsciiTokens: []
  };
  const snapshot = Array.isArray(files)
    ? files
    : scanMemoryFiles(memoryRoot, { maxFiles: maxFiles ?? Infinity, includeWiki: true, now });
  if (!snapshot.length) return emptyResult;

  const typeFilter = Array.isArray(types) && types.length
    ? new Set(types.map((t) => String(t).trim().toLowerCase()))
    : null;

  const filtered = typeFilter
    ? snapshot.filter((file) => typeFilter.has(file.type) || typeFilter.has(file.area))
    : snapshot;
  if (!filtered.length) return emptyResult;

  const effectiveExclude = new Set();
  if (excludePaths) {
    for (const p of excludePaths) {
      const norm = normalizeCandidatePath(p);
      if (norm) effectiveExclude.add(norm);
    }
  }
  if (hiddenPaths) {
    for (const p of hiddenPaths) {
      const norm = normalizeCandidatePath(p);
      if (norm) effectiveExclude.add(norm);
    }
  }

  const trimmedQuery = String(query ?? "").trim();
  if (!trimmedQuery) {
    const visible = effectiveExclude.size
      ? filtered.filter((file) => !effectiveExclude.has(file.relPath))
      : filtered;
    return {
      entries: visible.slice(0, cap).map((file) => ({
        item: toSearchItem(file, 1),
        lexicalScore: 1,
        matchedStrongCount: 0,
        matchedAsciiCount: 0
      })),
      totalDocs: filtered.length,
      strongQueryTokens: [],
      queryAsciiTokens: []
    };
  }

  const queryTokens = tokenizeText(trimmedQuery, { isQuery: true });
  if (!queryTokens.length) return emptyResult;
  const uniqueQueryTokens = [...new Set(queryTokens)];
  // 若查询存在强词元（英文/数字词元或中文>=2字二元组），仅使用强词元打分，杜绝中文单字泛匹配（如 "好" 误命中 "偏好"）
  const strongQueryTokens = uniqueQueryTokens.filter(
    (token) => !CJK_CHAR_RE.test(token) || token.length >= 2
  );
  const scoringTokens = strongQueryTokens.length > 0 ? strongQueryTokens : uniqueQueryTokens;
  const hasCjkBigram = scoringTokens.some((token) => CJK_CHAR_RE.test(token) && token.length === 2);
  const queryAsciiTokens = scoringTokens.filter((token) => !CJK_CHAR_RE.test(token));

  // 基于未过滤 alreadyLoaded/hiddenPaths 的全量语料构建 BM25 IDF 与 totalDocs，防止长会话后期或分叉隔离导致相关性门限退化为 0
  const corpus = prepareCorpus(filtered);
  const ranked = [];

  for (const doc of corpus.docs) {
    if (effectiveExclude.has(doc.file.relPath)) continue;
    const titleScore = scoreFieldBm25(
      scoringTokens,
      hasCjkBigram,
      doc.title,
      corpus.avgTitleLen,
      4.0,
      corpus.docFreq,
      corpus.totalDocs
    );
    const metaScore = scoreFieldBm25(
      scoringTokens,
      hasCjkBigram,
      doc.meta,
      corpus.avgMetaLen,
      3.0,
      corpus.docFreq,
      corpus.totalDocs
    );
    const bodyScore = scoreFieldBm25(
      scoringTokens,
      hasCjkBigram,
      doc.body,
      corpus.avgBodyLen,
      1.0,
      corpus.docFreq,
      corpus.totalDocs
    );

    const lexicalScore = titleScore + metaScore + bodyScore;
    if (lexicalScore <= 0) continue;

    let matchedStrongCount = 0;
    let matchedAsciiCount = 0;
    for (const token of scoringTokens) {
      if (
        (doc.title.map.get(token) ?? 0) > 0 ||
        (doc.meta.map.get(token) ?? 0) > 0 ||
        (doc.body.map.get(token) ?? 0) > 0
      ) {
        matchedStrongCount += 1;
        if (!CJK_CHAR_RE.test(token)) matchedAsciiCount += 1;
      }
    }

    // 轻微时效加权：同分下优先近期记忆
    const recencyBoost = 0.05 / (1 + doc.file.age.days * 0.05);
    ranked.push({
      item: toSearchItem(doc.file, lexicalScore + recencyBoost),
      lexicalScore,
      matchedStrongCount,
      matchedAsciiCount
    });
  }

  ranked.sort((left, right) => right.item.score - left.item.score || left.item.path.localeCompare(right.item.path));
  return {
    entries: ranked.slice(0, cap),
    totalDocs: corpus.totalDocs,
    strongQueryTokens: scoringTokens,
    queryAsciiTokens
  };
}

/**
 * 基于全量轻量语料索引（BM25 + 停用词 + IDF + 字段长度归一化）的本地记忆检索（纯只读）。
 * 支持通过 `files` 注入单次扫描快照避免重复读盘，默认检索全量笔记突破 mtime 200 篇盲截。
 */
export function searchMemories(memoryRoot, query, options = {}) {
  return searchMemoriesScored(memoryRoot, query, options).entries.map((entry) => entry.item);
}

function passesAutoInjectGate(
  entry,
  { topLexicalScore, totalDocs, strongQueryTokens, queryAsciiTokens }
) {
  // 小语料（totalDocs < 3）BM25 IDF 偏低，仅在语料>=3 篇时启用绝对词法分下限
  const minAbsoluteScore = totalDocs >= 3 ? (strongQueryTokens.length <= 1 ? 1.0 : 1.5) : 0;
  if (entry.lexicalScore < minAbsoluteScore) return false;
  if (topLexicalScore > 0 && entry.lexicalScore < topLexicalScore * 0.35) return false;
  if (queryAsciiTokens.length > 0 && entry.matchedAsciiCount === 0 && entry.matchedStrongCount < 2) {
    return false;
  }
  return true;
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
 * 严格白名单过滤并封顶 5 篇，sideQuery 未配置或异常时经高精度门控裁剪后复用词法结果。
 */
export async function findRelevantMemories(
  memoryRoot,
  query,
  {
    maxFiles = MEMORY_LIMITS.MAX_RELEVANT_FILES,
    sideQuery = null,
    alreadyLoaded = [],
    hiddenPaths = null,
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

  const excludedSet = new Set((alreadyLoaded ?? []).map(normalizeCandidatePath).filter(Boolean));
  if (hiddenPaths) {
    for (const p of hiddenPaths) {
      const norm = normalizeCandidatePath(p);
      if (norm) excludedSet.add(norm);
    }
  }
  const candidates = snapshot.filter((file) => !excludedSet.has(file.relPath));
  if (!candidates.length) return [];

  const byRelPath = new Map(candidates.map((file) => [file.relPath, file]));
  const topKLimit = Math.max(cap, Number(prefilterLimit) || DEFAULT_SIDE_QUERY_CANDIDATE_CAP);

  // 基于全量 snapshot 计算 BM25 IDF 与 totalDocs，仅在输出候选时排除 alreadyLoaded 与 hiddenPaths，防止语料萎缩放穿门限
  const scored = searchMemoriesScored(memoryRoot, query, {
    limit: topKLimit,
    files: snapshot,
    excludePaths: excludedSet,
    now
  });
  const topLexicalScore = scored.entries.length > 0 ? scored.entries[0].lexicalScore : 0;
  const gatedHits = scored.entries
    .filter((entry) =>
      passesAutoInjectGate(entry, {
        topLexicalScore,
        totalDocs: snapshot.length,
        strongQueryTokens: scored.strongQueryTokens,
        queryAsciiTokens: scored.queryAsciiTokens
      })
    )
    .map((entry) => entry.item);

  if (typeof sideQuery === "function") {
    let orderedCandidates = candidates;
    if (candidates.length > topKLimit) {
      const pickedSet = new Set();
      const topFiles = [];
      for (const entry of scored.entries) {
        const matched = byRelPath.get(entry.item.path);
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
      // catch-ok: fail-open，轻量模型选路异常自动降级为确定性词法检索
    }
  }

  return gatedHits.slice(0, cap);
}
