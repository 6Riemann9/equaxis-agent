import path from "node:path";
import { MEMORY_LIMITS } from "#protocol/memory-port";
import { scanMemoryFiles } from "./scanner.mjs";

const WIKILINK_RE = /\[\[([^\]]+)\]\]/g;
const MD_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g;

function normalizeKey(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "");
}

function unresolvedIdFor(target) {
  const slug = String(target ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^\p{L}\p{N}_/-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return `unresolved:${slug || "unknown"}`;
}

function stripFencedCodeBlocks(body) {
  let inFence = false;
  const kept = [];
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join("\n");
}

function extractRawLinks(file) {
  const body = stripFencedCodeBlocks(file.body);
  const refs = [];

  for (const match of body.matchAll(WIKILINK_RE)) {
    const raw = match[1].split("|")[0].split("#")[0].trim();
    if (raw) refs.push({ target: raw, kind: "wikilink" });
  }

  for (const match of body.matchAll(MD_LINK_RE)) {
    const href = match[2].trim();
    if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const cleanTarget = href.split("#")[0].trim();
    if (cleanTarget) refs.push({ target: cleanTarget, kind: "markdown" });
  }

  for (const link of file.links ?? []) {
    const clean = String(link ?? "").trim();
    if (clean) refs.push({ target: clean, kind: "frontmatter" });
  }

  return refs;
}

function buildFileIndex(files) {
  const byRelLower = new Map();
  const byNoExtLower = new Map();
  const byStemLower = new Map();
  const byNameLower = new Map();

  for (const file of files) {
    const relLower = file.relPath.toLowerCase();
    const noExtLower = relLower.replace(/\.md$/i, "");
    const stemLower = path.posix.basename(noExtLower);
    const nameLower = file.name.trim().toLowerCase();

    byRelLower.set(relLower, file);
    byNoExtLower.set(noExtLower, file);
    if (!byStemLower.has(stemLower)) byStemLower.set(stemLower, file);
    if (nameLower && !byNameLower.has(nameLower)) byNameLower.set(nameLower, file);
  }

  return { byRelLower, byNoExtLower, byStemLower, byNameLower };
}

function resolveLinkTarget(sourceFile, rawTarget, index) {
  const cleaned = rawTarget.replace(/\\/g, "/").replace(/^\/memories\//i, "").replace(/^\.\//, "");
  const lower = cleaned.toLowerCase();

  if (index.byRelLower.has(lower)) return index.byRelLower.get(lower);
  if (index.byNoExtLower.has(lower.replace(/\.md$/i, ""))) {
    return index.byNoExtLower.get(lower.replace(/\.md$/i, ""));
  }

  // 解析相对于源笔记/Wiki 文件所在目录的相对路径
  const sourceDir = path.posix.dirname(sourceFile.relPath);
  if (sourceDir && sourceDir !== ".") {
    const joined = path.posix.normalize(path.posix.join(sourceDir, cleaned)).toLowerCase();
    if (index.byRelLower.has(joined)) return index.byRelLower.get(joined);
    const joinedNoExt = joined.replace(/\.md$/i, "");
    if (index.byNoExtLower.has(joinedNoExt)) return index.byNoExtLower.get(joinedNoExt);
  }

  const key = normalizeKey(cleaned);
  return index.byStemLower.get(key) ?? index.byNameLower.get(key) ?? null;
}

/**
 * 解析 `wiki/` 与 `notes/` 中的 `[[wikilink]]` 及相对 Markdown 链接，构建纯只读知识图谱视图并识别断链。
 */
export function buildWikiGraph(
  memoryRoot,
  { limit = 120, maxFiles = MEMORY_LIMITS.MAX_MEMORY_FILES, now = Date.now() } = {}
) {
  const files = scanMemoryFiles(memoryRoot, { maxFiles, includeWiki: true, now });
  if (!files.length) {
    return { nodes: [], edges: [], brokenLinks: [] };
  }

  const index = buildFileIndex(files);
  const nodeMap = new Map();
  const edgeMap = new Map();
  const brokenLinks = [];

  for (const file of files) {
    nodeMap.set(file.relPath, {
      id: file.relPath,
      label: file.name,
      kind: file.area === "wiki" ? "wiki" : "note",
      type: file.type,
      path: file.relPath,
      description: file.description,
      degree: 0
    });
  }

  for (const file of files) {
    const refs = extractRawLinks(file);
    for (const ref of refs) {
      const targetFile = resolveLinkTarget(file, ref.target, index);
      let targetId;
      if (targetFile) {
        targetId = targetFile.relPath;
      } else {
        targetId = unresolvedIdFor(ref.target);
        brokenLinks.push({
          source: file.name,
          sourcePath: file.relPath,
          target: ref.target
        });
        if (!nodeMap.has(targetId)) {
          nodeMap.set(targetId, {
            id: targetId,
            label: ref.target,
            kind: "unresolved",
            type: "unresolved",
            path: null,
            description: "",
            degree: 0
          });
        }
      }

      if (targetId === file.relPath) continue;
      const predicate = file.area === "wiki" ? "links_to" : "references";
      const edgeKey = `${file.relPath}->${targetId}:${predicate}`;
      const existing = edgeMap.get(edgeKey);
      if (existing) {
        existing.weight += 1;
      } else {
        edgeMap.set(edgeKey, {
          source: file.relPath,
          target: targetId,
          predicate,
          weight: 1
        });
      }
    }
  }

  for (const edge of edgeMap.values()) {
    const src = nodeMap.get(edge.source);
    const dst = nodeMap.get(edge.target);
    if (src) src.degree += 1;
    if (dst) dst.degree += 1;
  }

  const cap = Math.max(1, Number(limit) || 120);
  const nodes = [...nodeMap.values()]
    .sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
    .slice(0, cap);
  const keptIds = new Set(nodes.map((node) => node.id));
  const edges = [...edgeMap.values()].filter(
    (edge) => keptIds.has(edge.source) && keptIds.has(edge.target)
  );

  return { nodes, edges, brokenLinks };
}

/**
 * 查询单个实体/Wiki 页面在链接图中的入边、出边与邻接节点（纯只读）。
 */
export function queryWikiEntity(memoryRoot, entityName, { now = Date.now() } = {}) {
  const query = String(entityName ?? "").trim();
  if (!query) return null;

  const graph = buildWikiGraph(memoryRoot, { limit: 1000, maxFiles: Infinity, now });
  if (!graph.nodes.length) return null;

  const lower = query.toLowerCase();
  const normalized = normalizeKey(query);
  const targetNode = graph.nodes.find((node) => {
    const idLower = node.id.toLowerCase();
    const stem = path.posix.basename(idLower.replace(/\.md$/i, ""));
    return (
      idLower === lower ||
      node.label.toLowerCase() === lower ||
      idLower.replace(/\.md$/i, "") === normalized ||
      stem === normalized ||
      node.id === unresolvedIdFor(query)
    );
  });

  if (!targetNode) return null;

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const incoming = [];
  const outgoing = [];
  const neighborIds = new Set();

  for (const edge of graph.edges) {
    if (edge.target === targetNode.id) {
      const srcNode = byId.get(edge.source);
      incoming.push({
        subject: srcNode?.label ?? edge.source,
        predicate: edge.predicate,
        source: edge.source
      });
      if (srcNode) neighborIds.add(srcNode.id);
    } else if (edge.source === targetNode.id) {
      const dstNode = byId.get(edge.target);
      outgoing.push({
        predicate: edge.predicate,
        object: dstNode?.label ?? edge.target,
        source: targetNode.path ?? targetNode.id
      });
      if (dstNode) neighborIds.add(dstNode.id);
    }
  }

  const neighbors = [...neighborIds]
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((node) => ({
      name: node.label,
      id: node.id,
      degree: node.degree
    }))
    .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name));

  return {
    entity: targetNode.label,
    id: targetNode.id,
    kind: targetNode.kind,
    path: targetNode.path,
    description: targetNode.description,
    incoming,
    outgoing,
    neighbors
  };
}

/**
 * 收集笔记在知识图谱中的所有可命中目标键（完整路径、去扩展路径、文件名词干与标题）。
 */
export function collectFileTargetKeys(relPath, name = "") {
  const keys = new Set();
  const cleanRel = String(relPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/memories\//i, "")
    .replace(/^\.\//, "");
  if (cleanRel) {
    const lowerRel = cleanRel.toLowerCase();
    const noExt = lowerRel.replace(/\.md$/i, "");
    const stem = path.posix.basename(noExt);
    keys.add(lowerRel);
    if (noExt) keys.add(noExt);
    if (stem) keys.add(stem);
  }
  const cleanName = String(name ?? "").trim().toLowerCase();
  if (cleanName) keys.add(cleanName);
  return keys;
}

function matchesTargetKey(rawTarget, keySet, sourceRelPath = null) {
  const cleaned = String(rawTarget ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/memories\//i, "")
    .replace(/^\.\//, "");
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  const noExt = lower.replace(/\.md$/i, "");

  if (cleaned.includes("/")) {
    if (keySet.has(lower) || keySet.has(noExt)) return true;
    if (sourceRelPath) {
      const sourceDir = path.posix.dirname(sourceRelPath);
      if (sourceDir && sourceDir !== ".") {
        const joined = path.posix.normalize(path.posix.join(sourceDir, cleaned)).toLowerCase();
        const joinedNoExt = joined.replace(/\.md$/i, "");
        if (keySet.has(joined) || keySet.has(joinedNoExt)) return true;
      }
    }
    return false;
  }

  if (keySet.has(lower) || keySet.has(noExt)) return true;
  if (sourceRelPath) {
    const sourceDir = path.posix.dirname(sourceRelPath);
    if (sourceDir && sourceDir !== ".") {
      const joined = path.posix.normalize(path.posix.join(sourceDir, cleaned)).toLowerCase();
      const joinedNoExt = joined.replace(/\.md$/i, "");
      if (keySet.has(joined) || keySet.has(joinedNoExt)) return true;
    }
  }
  return false;
}

function formatUpdatedHref(oldHrefNoHash, newTargetStem, newRelPath, sourceRelPath) {
  if (newRelPath && sourceRelPath) {
    const sourceDir = path.posix.dirname(sourceRelPath);
    const rel = path.posix.relative(sourceDir === "." ? "" : sourceDir, newRelPath);
    return rel || path.posix.basename(newRelPath);
  }
  const dirPart = path.posix.dirname(oldHrefNoHash.replace(/\\/g, "/"));
  if (dirPart && dirPart !== ".") return `${dirPart}/${newTargetStem}.md`;
  return `${newTargetStem}.md`;
}

/**
 * 扫描并改写/清理笔记正文、frontmatter `links:` 中的 `[[wikilink]]` 与相对 Markdown 链接（跳过代码块）。
 */
export function rewriteWikiLinksInContent(
  rawContent,
  oldTargetKeys,
  newTargetStem = null,
  { newRelPath = null, sourceRelPath = null } = {}
) {
  const text = String(rawContent ?? "");
  const keySet = oldTargetKeys instanceof Set ? oldTargetKeys : new Set(oldTargetKeys ?? []);
  if (!text || keySet.size === 0) {
    return { content: text, changed: false, count: 0 };
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  if (trailingNewline && lines[lines.length - 1] === "") lines.pop();

  const replacementStem = typeof newTargetStem === "string" && newTargetStem.trim()
    ? newTargetStem.trim().replace(/\.md$/i, "")
    : null;
  const replacementPathNoExt = typeof newRelPath === "string" && newRelPath.trim()
    ? newRelPath.trim().replace(/\\/g, "/").replace(/\.md$/i, "")
    : null;

  let fmCloseLine = -1;
  if (lines[0]?.trim() === "---") {
    const maxScan = Math.min(lines.length - 1, MEMORY_LIMITS.FRONTMATTER_MAX_LINES - 1);
    for (let i = 1; i <= maxScan; i += 1) {
      if (lines[i].trim() === "---") {
        fmCloseLine = i;
        break;
      }
    }
  }

  let count = 0;
  let inLinksArray = false;
  let inFence = false;
  const outLines = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    // 1. YAML frontmatter links 维护
    if (fmCloseLine > 0 && i >= 1 && i < fmCloseLine) {
      const listMatch = line.match(/^(\s*-\s+)(.+)$/);
      if (inLinksArray && listMatch) {
        const rawItem = listMatch[2].trim();
        const quotedMatch = rawItem.match(/^(["'])(.*)\1$/);
        const unwrapped = (quotedMatch ? quotedMatch[2] : rawItem).trim();
        if (matchesTargetKey(unwrapped, keySet, sourceRelPath)) {
          count += 1;
          if (!replacementStem) continue;
          const nextVal = unwrapped.includes("/") && replacementPathNoExt ? replacementPathNoExt : replacementStem;
          outLines.push(`${listMatch[1]}${quotedMatch ? `${quotedMatch[1]}${nextVal}${quotedMatch[1]}` : nextVal}`);
          continue;
        }
      } else {
        const inlineMatch = line.match(/^links\s*:\s*\[(.*)\]\s*$/);
        if (inlineMatch) {
          inLinksArray = false;
          const items = inlineMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
          const nextItems = [];
          let lineChanged = false;
          for (const item of items) {
            const qm = item.match(/^(["'])(.*)\1$/);
            const val = (qm ? qm[2] : item).trim();
            if (matchesTargetKey(val, keySet, sourceRelPath)) {
              count += 1;
              lineChanged = true;
              if (replacementStem) {
                const nextVal = val.includes("/") && replacementPathNoExt ? replacementPathNoExt : replacementStem;
                nextItems.push(qm ? `${qm[1]}${nextVal}${qm[1]}` : nextVal);
              }
            } else {
              nextItems.push(item);
            }
          }
          outLines.push(lineChanged ? `links: [${nextItems.join(", ")}]` : line);
          continue;
        }
        inLinksArray = /^links\s*:\s*$/.test(line.trim());
      }
      outLines.push(line);
      continue;
    }

    // 2. 跳过 Markdown 围栏代码块
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      outLines.push(line);
      continue;
    }
    if (inFence) {
      outLines.push(line);
      continue;
    }

    // 3. 删除模式下若整行仅为孤立链接列表项，直接移除该行
    if (!replacementStem) {
      const bulletWiki = line.match(/^\s*[-*+]\s+\[\[([^\]]+)\]\]\s*$/);
      if (bulletWiki) {
        const targetOnly = bulletWiki[1].split("|")[0].split("#")[0].trim();
        if (matchesTargetKey(targetOnly, keySet, sourceRelPath)) {
          count += 1;
          continue;
        }
      }
      const bulletMd = line.match(/^\s*[-*+]\s+\[([^\]]+)\]\(([^)\s]+)\)\s*$/);
      if (bulletMd) {
        const hrefNoHash = bulletMd[2].split("#")[0].trim();
        if (hrefNoHash && !hrefNoHash.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(hrefNoHash)) {
          if (matchesTargetKey(hrefNoHash, keySet, sourceRelPath)) {
            count += 1;
            continue;
          }
        }
      }
    }

    // 4. 改写或解包正文 [[wikilink]] 与相对 Markdown 链接
    let updatedLine = line.replace(WIKILINK_RE, (full, inner) => {
      const pipeIdx = inner.indexOf("|");
      const beforePipe = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
      const pipeSuffix = pipeIdx >= 0 ? inner.slice(pipeIdx) : "";
      const hashIdx = beforePipe.indexOf("#");
      const rawTarget = (hashIdx >= 0 ? beforePipe.slice(0, hashIdx) : beforePipe).trim();
      const hashSuffix = hashIdx >= 0 ? beforePipe.slice(hashIdx) : "";
      if (!rawTarget || !matchesTargetKey(rawTarget, keySet, sourceRelPath)) {
        return full;
      }
      count += 1;
      if (replacementStem) {
        const nextTarget =
          rawTarget.replace(/\\/g, "/").includes("/") && replacementPathNoExt
            ? replacementPathNoExt
            : replacementStem;
        return `[[${nextTarget}${hashSuffix}${pipeSuffix}]]`;
      }
      return pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() || rawTarget : rawTarget;
    });

    updatedLine = updatedLine.replace(MD_LINK_RE, (full, label, href) => {
      const cleanHref = href.trim();
      if (!cleanHref || cleanHref.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(cleanHref)) {
        return full;
      }
      const hashIdx = cleanHref.indexOf("#");
      const hrefNoHash = (hashIdx >= 0 ? cleanHref.slice(0, hashIdx) : cleanHref).trim();
      const hashSuffix = hashIdx >= 0 ? cleanHref.slice(hashIdx) : "";
      if (!hrefNoHash || !matchesTargetKey(hrefNoHash, keySet, sourceRelPath)) {
        return full;
      }
      count += 1;
      if (replacementStem) {
        const nextHref = formatUpdatedHref(hrefNoHash, replacementStem, newRelPath, sourceRelPath);
        return `[${label}](${nextHref}${hashSuffix})`;
      }
      return label;
    });

    outLines.push(updatedLine);
  }

  const nextContent = `${outLines.join(eol)}${trailingNewline || outLines.length > 0 ? eol : ""}`;
  return {
    content: count > 0 ? nextContent : text,
    changed: count > 0 && nextContent !== text,
    count
  };
}
