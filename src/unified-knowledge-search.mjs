/**
 * 双源统一知识检索入口（Unified Knowledge Search）：
 * 一次调用同时检索：
 * 1. `#memory`（项目四层文件记忆：`notes/` 与 memory `wiki/`，存储在 `~/.equaxis/projects/<slug>/memory/`）
 * 2. `src/doc-index.mjs`（工作区 Markdown DocWiki，支持 CJK bigram 与 `[[wikilink]]`）
 *
 * 按规范化路径与标题去重，校准跨源得分并输出统一结构化结果，
 * 严格保持纯只读与外部工作区零瞬态污染（绝不向外部工作区写入 `.equaxis/`）。
 */

import fs from "node:fs";
import path from "node:path";
import { resolveMemoryRoot, searchMemories } from "#memory";
import {
  buildDocIndex,
  collectDocFiles,
  docIndexPath,
  loadDocIndex,
  searchDocIndex
} from "./doc-index.mjs";

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function normalizeLimit(raw, fallback = 8) {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(50, Math.floor(parsed));
}

function normalizePathKey(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/memories\//i, "")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

function normalizeTitleKey(rawTitle) {
  return String(rawTitle ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function buildQueryTerms(query) {
  const base = String(query ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(Boolean);
  const terms = [];
  for (const part of base) {
    if (CJK_RE.test(part)) {
      const segs =
        part.match(
          /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
        ) ?? [part];
      for (const seg of segs) {
        terms.push(seg);
        if (CJK_RE.test(seg) && seg.length >= 2) {
          const chars = [...seg];
          for (let i = 0; i < chars.length - 1; i += 1) {
            terms.push(chars[i] + chars[i + 1]);
          }
        }
      }
    } else {
      terms.push(part);
    }
  }
  return [...new Set(terms)];
}

function buildSnippet(rawText, queryTerms, maxChars = 200) {
  const collapsed = String(rawText ?? "").replace(/\r\n/g, "\n").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  const lower = collapsed.toLowerCase();
  let hitIdx = -1;
  for (const term of queryTerms) {
    if (term.length < 2) continue;
    const idx = lower.indexOf(term);
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) hitIdx = idx;
  }
  if (hitIdx <= 24) return `${collapsed.slice(0, maxChars).trimEnd()}...`;
  const start = Math.max(0, hitIdx - 48);
  const end = Math.min(collapsed.length, start + maxChars);
  return `${start > 0 ? "..." : ""}${collapsed.slice(start, end).trim()}${end < collapsed.length ? "..." : ""}`;
}

/**
 * 将 `#memory` BM25 分数与 `doc-index` 词元重合分数校准到统一 `(0, 1)` 单调饱和区间，
 * 既保持各源内部排序不变，又避免单源高量纲系统性碾压另一源。
 */
function calibrateMemoryScore(rawScore) {
  const s = Math.max(0, Number(rawScore) || 0);
  return Number((s / (s + 4)).toFixed(4));
}

function calibrateDocWikiScore(rawScore, queryTermCount) {
  const s = Math.max(0, Number(rawScore) || 0);
  const halfSat = Math.max(6, Math.min(20, queryTermCount * 2.5));
  return Number((s / (s + halfSat)).toFixed(4));
}

function isCachedDocIndexFresh(cached, files, projectRoot) {
  if (!cached || !Array.isArray(cached.pages)) return false;
  const builtMs = Date.parse(String(cached.builtAt ?? ""));
  if (!Number.isFinite(builtMs)) return false;
  if ((cached.stats?.docs ?? -1) !== files.length) return false;

  const fingerprints =
    cached.fileFingerprints && typeof cached.fileFingerprints === "object" && !Array.isArray(cached.fileFingerprints)
      ? cached.fileFingerprints
      : null;
  const indexedPaths = new Set(
    cached.pages.map((page) => normalizePathKey(page?.path))
  );
  for (const absFile of files) {
    const rel = path.relative(projectRoot, absFile).replace(/\\/g, "/");
    const normRel = normalizePathKey(rel);
    if (!indexedPaths.has(normRel) && !(fingerprints && Object.prototype.hasOwnProperty.call(fingerprints, normRel))) {
      return false;
    }
    try {
      const st = fs.statSync(absFile);
      if (st.mtimeMs > builtMs) return false;
      const fp = fingerprints?.[normRel];
      if (fp && (st.size !== fp.size || Math.abs(st.mtimeMs - fp.mtimeMs) >= 1)) {
        return false;
      }
    } catch {
      // catch-ok: 文件 stat 失败视为缓存过期以触发内存安全重建
      return false;
    }
  }
  return true;
}

/**
 * 纯只读构建/加载工作区 DocWiki 索引：
 * 优先复用运行时缓存目录中未过期的只读索引，否则仅在内存中即时解析工作区 Markdown，
 * 绝不向工作区写入 `.equaxis/` 或任何瞬态文件。
 */
function loadOrBuildDocIndexInMemory(
  projectRoot,
  { includeDirs, extensions, maxFiles, fallbackToWorkspaceRoot, homeDir, env }
) {
  if (!fs.existsSync(projectRoot)) {
    return { index: null, docsIndexed: 0 };
  }
  const files = collectDocFiles(projectRoot, {
    includeDirs,
    ...(extensions ? { extensions } : {}),
    maxFiles,
    fallbackToWorkspaceRoot
  });
  if (files.length === 0) {
    return { index: null, docsIndexed: 0 };
  }

  try {
    const cachedFile = docIndexPath(projectRoot, ".equaxis/runtime/wiki", { homeDir, env });
    const cached = loadDocIndex(cachedFile);
    if (isCachedDocIndexFresh(cached, files, projectRoot)) {
      return { index: cached, docsIndexed: files.length };
    }
  } catch {
    // catch-ok: 读取已有缓存索引异常时安全退回纯内存建索引
  }

  const docs = [];
  for (const absFile of files) {
    try {
      const text = fs.readFileSync(absFile, "utf8");
      docs.push({
        path: path.relative(projectRoot, absFile).replace(/\\/g, "/"),
        text
      });
    } catch {
      // catch-ok: 跳过查询瞬间不可读或被移除的文档文件，不阻断整体检索
    }
  }
  if (docs.length === 0) {
    return { index: null, docsIndexed: 0 };
  }
  return { index: buildDocIndex(docs), docsIndexed: docs.length };
}

/**
 * 统一检索项目四层记忆（`#memory` notes & memory wiki）与工作区 DocWiki（`src/doc-index.mjs`）。
 *
 * @param {{
 *   projectRoot?: string;
 *   query?: string;
 *   limit?: number;
 *   includeMemory?: boolean;
 *   includeDocWiki?: boolean;
 *   fallbackToWorkspaceRoot?: boolean;
 *   includeDirs?: string[];
 *   extensions?: string[];
 *   maxFiles?: number;
 *   memoryRoot?: string;
 *   memoryTypes?: string[] | null;
 *   homeDir?: string;
 *   env?: NodeJS.ProcessEnv;
 *   now?: number;
 * }} [options]
 * @returns {{
 *   query: string;
 *   results: Array<{
 *     source: "memory" | "doc_wiki";
 *     title: string;
 *     path: string;
 *     score: number;
 *     snippet: string;
 *     area?: string;
 *     type?: string;
 *     pageId?: string;
 *   }>;
 *   counts: {
 *     memory: number;
 *     doc_wiki: number;
 *     deduplicated: number;
 *     total: number;
 *   };
 *   sources: {
 *     memory: { enabled: boolean; rootDir: string | null; hits: number };
 *     doc_wiki: { enabled: boolean; docsIndexed: number; hits: number };
 *   };
 * }}
 */
export function searchUnifiedKnowledge(options = {}) {
  const safeOpts = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const projectRoot =
    typeof safeOpts.projectRoot === "string" && safeOpts.projectRoot.trim()
      ? path.resolve(safeOpts.projectRoot)
      : process.cwd();
  const query = typeof safeOpts.query === "string" ? safeOpts.query.trim() : "";
  const limit = normalizeLimit(safeOpts.limit, 8);
  const includeMemory = safeOpts.includeMemory !== false;
  const includeDocWiki = safeOpts.includeDocWiki !== false;
  const fallbackToWorkspaceRoot = safeOpts.fallbackToWorkspaceRoot !== false;
  const includeDirs = Array.isArray(safeOpts.includeDirs) ? safeOpts.includeDirs : ["docs"];
  const maxFiles = Number.isFinite(Number(safeOpts.maxFiles)) && Number(safeOpts.maxFiles) > 0
    ? Math.floor(Number(safeOpts.maxFiles))
    : 2000;

  if (!query || (!includeMemory && !includeDocWiki)) {
    return {
      query,
      results: [],
      counts: { memory: 0, doc_wiki: 0, deduplicated: 0, total: 0 },
      sources: {
        memory: { enabled: includeMemory, rootDir: null, hits: 0 },
        doc_wiki: { enabled: includeDocWiki, docsIndexed: 0, hits: 0 }
      }
    };
  }

  const queryTerms = buildQueryTerms(query);
  const candidateCap = Math.min(50, Math.max(limit * 2, 16));
  const rawCandidates = [];

  let resolvedMemoryRoot = null;
  let memoryRawCount = 0;
  if (includeMemory) {
    resolvedMemoryRoot = resolveMemoryRoot({
      cwd: projectRoot,
      rootDir: typeof safeOpts.memoryRoot === "string" ? safeOpts.memoryRoot : "",
      homeDir: safeOpts.homeDir,
      env: safeOpts.env ?? process.env
    });
    const memHits = searchMemories(resolvedMemoryRoot, query, {
      limit: candidateCap,
      types: Array.isArray(safeOpts.memoryTypes) ? safeOpts.memoryTypes : null,
      now: safeOpts.now ?? Date.now()
    });
    memoryRawCount = memHits.length;
    for (const hit of memHits) {
      const relPath = String(hit.path ?? "").replace(/\\/g, "/");
      const fallbackTitle = path.posix.basename(relPath, path.posix.extname(relPath)) || "Untitled";
      const title = String(hit.name ?? "").trim() || fallbackTitle;
      rawCandidates.push({
        source: "memory",
        title,
        path: relPath,
        score: calibrateMemoryScore(hit.score),
        snippet: buildSnippet(hit.content || hit.description || "", queryTerms),
        ...(hit.area ? { area: hit.area } : {}),
        ...(hit.type ? { type: hit.type } : {})
      });
    }
  }

  let docsIndexed = 0;
  let docWikiRawCount = 0;
  if (includeDocWiki) {
    const loaded = loadOrBuildDocIndexInMemory(projectRoot, {
      includeDirs,
      extensions: Array.isArray(safeOpts.extensions) ? safeOpts.extensions : undefined,
      maxFiles,
      fallbackToWorkspaceRoot,
      homeDir: safeOpts.homeDir,
      env: safeOpts.env ?? process.env
    });
    docsIndexed = loaded.docsIndexed;
    if (loaded.index) {
      const docHits = searchDocIndex(loaded.index, query, { limit: candidateCap });
      docWikiRawCount = docHits.length;
      for (const hit of docHits) {
        const relPath = String(hit.path ?? "").replace(/\\/g, "/");
        rawCandidates.push({
          source: "doc_wiki",
          title: String(hit.title ?? "").trim() || path.posix.basename(relPath, path.posix.extname(relPath)),
          path: relPath,
          score: calibrateDocWikiScore(hit.score, Math.max(1, queryTerms.length)),
          snippet: buildSnippet(hit.snippet || "", queryTerms),
          ...(hit.pageId ? { pageId: hit.pageId } : {})
        });
      }
    }
  }

  // 先全局按校准分降序、再按确定性键排序，确保去重时高分命中胜出
  rawCandidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.path.localeCompare(b.path) ||
      a.title.localeCompare(b.title) ||
      a.source.localeCompare(b.source)
  );

  const seenPaths = new Set();
  const seenTitles = new Set();
  const results = [];
  let deduplicated = 0;

  for (const item of rawCandidates) {
    const pathKey = normalizePathKey(item.path);
    const titleKey = normalizeTitleKey(item.title);
    const isDupPath = Boolean(pathKey && seenPaths.has(pathKey));
    const isDupTitle = Boolean(titleKey && seenTitles.has(titleKey));
    if (isDupPath || isDupTitle) {
      deduplicated += 1;
      continue;
    }
    if (pathKey) seenPaths.add(pathKey);
    if (titleKey) seenTitles.add(titleKey);
    results.push(item);
    if (results.length >= limit) break;
  }

  return {
    query,
    results,
    counts: {
      memory: memoryRawCount,
      doc_wiki: docWikiRawCount,
      deduplicated,
      total: results.length
    },
    sources: {
      memory: { enabled: includeMemory, rootDir: resolvedMemoryRoot, hits: memoryRawCount },
      doc_wiki: { enabled: includeDocWiki, docsIndexed, hits: docWikiRawCount }
    }
  };
}
