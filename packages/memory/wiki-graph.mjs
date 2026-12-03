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

function extractRawLinks(file) {
  const body = String(file.body ?? "");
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

  const graph = buildWikiGraph(memoryRoot, { limit: 1000, now });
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
