import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLeaseSync } from "#protocol/file-lease";
import { isSameOrInside } from "#protocol/path-safety";
import { hybridSearchEntries } from "./hybrid-search.mjs";
import { containsSecretInValue } from "./secrets.mjs";
import { atomicWriteFile } from "./store.mjs";

export const CROSS_PROJECT_GRAPH_FILE = "cross-project-graph.json";
export const CROSS_PROJECT_CATEGORIES = Object.freeze(["architecture_constraint", "failure_root_cause", "team_preference"]);
export const CROSS_PROJECT_RELATIONS = Object.freeze(["depends_on", "applies_to", "supersedes"]);

const CATEGORY_SET = new Set(CROSS_PROJECT_CATEGORIES);
const RELATION_SET = new Set(CROSS_PROJECT_RELATIONS);
const ONE_DAY_MS = 86_400_000;
const DEFAULT_HALF_LIFE_DAYS = 30;
const DEFAULT_MIN_CONFIDENCE = 0.25;
const clamp01 = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : 0);
const fail = (code, error, details = {}) => ({ ok: false, code, error, ...details });
const resolveNowMs = (now) => (typeof now === "function" ? Number(now()) : Number(now ?? Date.now()));

function stripWinExtendedPrefix(p) {
  const s = String(p ?? "");
  if (s.startsWith("\\\\?\\UNC\\") || s.startsWith("\\\\?\\unc\\")) return `\\\\${s.slice(8)}`;
  return s.startsWith("\\\\?\\") ? s.slice(4) : s;
}

function canonicalizeProjectPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) return null;
  if (/^[A-Za-z]:(?![/\\])/.test(rawPath.trim())) return null;
  const resolved = path.resolve(stripWinExtendedPrefix(rawPath.trim()));
  const root = path.parse(resolved).root;
  const tail = [];
  let cursor = resolved;
  while (cursor && cursor !== root && !fs.existsSync(cursor)) {
    tail.unshift(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  let realBase = cursor;
  if (fs.existsSync(cursor)) {
    try { realBase = stripWinExtendedPrefix(fs.realpathSync.native(cursor)); }
    catch { realBase = cursor; /* catch-ok: realpath 解析失败回退词法路径守卫比较 */ }
  }
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

/** 归一化并去重授权项目路径列表。 */
export function normalizeAuthorizedProjects(authorizedProjects) {
  if (!Array.isArray(authorizedProjects)) return [];
  const seen = new Set();
  const out = [];
  for (const item of authorizedProjects) {
    const canon = canonicalizeProjectPath(item);
    if (!canon) continue;
    const key = process.platform === "win32" || process.platform === "darwin" ? canon.toLowerCase() : canon;
    if (!seen.has(key)) { seen.add(key); out.push(canon); }
  }
  return out;
}

/** 校验目标项目路径是否严格位于 authorizedProjects 内（未配置或越界一律 fail-closed 拒绝）。 */
export function isProjectAuthorized(projectRoot, authorizedProjects) {
  const authRoots = normalizeAuthorizedProjects(authorizedProjects);
  const canonTarget = authRoots.length ? canonicalizeProjectPath(projectRoot) : null;
  return Boolean(canonTarget && authRoots.some((root) => isSameOrInside(root, canonTarget)));
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === "") return NaN;
  return typeof raw === "number" ? (Number.isFinite(raw) ? raw : NaN) : Date.parse(String(raw).trim());
}

function latestObservedMs(entry) {
  let maxMs = -Infinity;
  for (const cand of [entry?.observedAt, ...(Array.isArray(entry?.evidence) ? entry.evidence.map((e) => e?.observedAt) : [])]) {
    const ms = parseTimestampMs(cand);
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
  }
  return Number.isFinite(maxMs) && maxMs > -Infinity ? maxMs : parseTimestampMs(entry?.updatedAt);
}

/** 计算半衰期衰减置信度，综合观测时间、halfLifeDays 与独立来源证据数增强。 */
export function computeDecayedConfidence(entry, nowMs = Date.now(), { halfLifeDays } = {}) {
  const now = resolveNowMs(nowMs);
  const base = entry?.confidence === undefined ? 0.8 : clamp01(entry.confidence);
  const hlRaw = Number(halfLifeDays ?? entry?.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS);
  const hl = Number.isFinite(hlRaw) && hlRaw > 0 ? hlRaw : DEFAULT_HALF_LIFE_DAYS;
  const obsMs = latestObservedMs(entry);
  const ageDays = Number.isFinite(obsMs) && Number.isFinite(now) ? Math.max(0, (now - obsMs) / ONE_DAY_MS) : 0;
  const uniqueSources = new Set();
  for (const ev of Array.isArray(entry?.evidence) ? entry.evidence : []) {
    const sid = String(ev?.sessionId ?? "").trim();
    const proj = canonicalizeProjectPath(ev?.projectRoot) ?? String(ev?.projectRoot ?? "").trim();
    if (sid && proj) uniqueSources.add(`${sid}::${proj.toLowerCase()}`);
  }
  const boost = 1 + 0.1 * Math.log2(Math.max(1, uniqueSources.size));
  return Number(clamp01(base * Math.pow(0.5, ageDays / hl) * boost).toFixed(6));
}

function validateScopeAndEvidence(item, authorizedProjects, nowMs) {
  const authRoots = normalizeAuthorizedProjects(authorizedProjects);
  if (!authRoots.length) return fail("UNAUTHORIZED_PROJECT", "No authorizedProjects configured (fail-closed).");
  if (!item || typeof item !== "object" || Array.isArray(item)) return fail("INVALID_ARGUMENT", "Memory entry must be an object.");
  if (item.projectRoot !== undefined && item.projectRoot !== null && String(item.projectRoot).trim() !== "" && !isProjectAuthorized(item.projectRoot, authRoots)) {
    return fail("UNAUTHORIZED_PROJECT", `Project root is outside authorizedProjects: ${item.projectRoot}`);
  }
  if (containsSecretInValue(item)) return fail("SECRET_DETECTED", "Refused to store plaintext credentials or secrets in cross-project memory.");
  if (!Array.isArray(item.evidence) || !item.evidence.length) return fail("UNGROUNDED_MEMORY", "Cross-project memory entry must include non-empty evidence.");

  const evidence = [];
  for (const ev of item.evidence) {
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) return fail("UNGROUNDED_MEMORY", "Evidence entry must be an object.");
    const sessionId = String(ev.sessionId ?? "").trim();
    const rawRoot = String(ev.projectRoot ?? "").trim();
    const excerptHash = String(ev.excerptHash ?? "").trim();
    if (!sessionId || !rawRoot || !excerptHash) return fail("UNGROUNDED_MEMORY", "Evidence requires non-empty sessionId, projectRoot, and excerptHash.");
    if (!isProjectAuthorized(rawRoot, authRoots)) return fail("UNAUTHORIZED_PROJECT", `Evidence projectRoot is outside authorizedProjects: ${rawRoot}`);
    let obsMs = nowMs;
    if (ev.observedAt !== undefined && ev.observedAt !== null && String(ev.observedAt).trim() !== "") {
      obsMs = parseTimestampMs(ev.observedAt);
      if (!Number.isFinite(obsMs)) return fail("UNGROUNDED_MEMORY", `Invalid evidence observedAt timestamp: ${ev.observedAt}`);
    }
    evidence.push({ sessionId, projectRoot: canonicalizeProjectPath(rawRoot) ?? rawRoot, excerptHash, observedAt: new Date(obsMs).toISOString() });
  }
  const topProject = item.projectRoot && String(item.projectRoot).trim() ? canonicalizeProjectPath(item.projectRoot) : evidence[0].projectRoot;
  return { ok: true, projectRoot: topProject, evidence };
}

function mergeEvidence(existingList = [], incomingList = []) {
  const seen = new Set();
  const merged = [];
  for (const ev of [...existingList, ...incomingList]) {
    const key = `${ev.sessionId}::${String(ev.projectRoot).toLowerCase()}::${ev.excerptHash}`;
    if (!seen.has(key)) { seen.add(key); merged.push(ev); }
  }
  return merged;
}

const hasValidEvidence = (evList) => Array.isArray(evList) && evList.length > 0 && evList.every(
  (ev) => ev && String(ev.sessionId ?? "").trim() && String(ev.projectRoot ?? "").trim() && String(ev.excerptHash ?? "").trim()
);

function withGraphWriteLock(storeDir, fn) {
  const lockPath = path.join(path.resolve(String(storeDir || "")), ".graph.lock");
  return withFileLeaseSync(lockPath, fn, { timeoutMs: 5000, staleTtlMs: 30_000 });
}

function loadGraphSnapshot(storeDir) {
  const filePath = path.join(path.resolve(String(storeDir || "")), CROSS_PROJECT_GRAPH_FILE);
  if (!storeDir) return { exists: false, filePath, graph: { version: 1, updatedAt: null, nodes: [], edges: [] } };
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return { exists: false, filePath, graph: { version: 1, updatedAt: null, nodes: [], edges: [] } };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to read cross-project graph through symlink or non-file: ${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return {
    exists: true, filePath,
    graph: { version: Number(parsed?.version ?? 1), updatedAt: parsed?.updatedAt ?? null, nodes: Array.isArray(parsed?.nodes) ? parsed.nodes : [], edges: Array.isArray(parsed?.edges) ? parsed.edges : [] }
  };
}

function saveGraphSnapshot(storeDir, graph, nowMs) {
  const filePath = path.join(path.resolve(String(storeDir || "")), CROSS_PROJECT_GRAPH_FILE);
  atomicWriteFile(filePath, `${JSON.stringify({ version: 1, updatedAt: new Date(nowMs).toISOString(), nodes: graph.nodes, edges: graph.edges }, null, 2)}\n`);
  return filePath;
}

function normalizeNodeRecord(raw, projectRoot, evidence, nowMs, halfLifeDays) {
  const id = String(raw.id ?? "").trim() || `cp_${crypto.randomUUID().slice(0, 12)}`;
  const topicKey = String(raw.topicKey ?? raw.key ?? raw.title ?? id).trim();
  const obsFromEv = evidence.reduce((m, e) => Math.max(m, parseTimestampMs(e.observedAt) || 0), 0);
  const explicitObs = parseTimestampMs(raw.observedAt);
  const node = {
    id, category: raw.category, topicKey,
    ...(raw.premise ? {premise:String(raw.premise).replace(/\s+/g," ").trim().slice(0,240)} : {}),
    title: String(raw.title ?? raw.name ?? topicKey).trim(),
    content: String(raw.content ?? raw.summary ?? raw.statement ?? raw.text ?? "").trim(),
    projectRoot,
    tags: Array.isArray(raw.tags) ? [...new Set(raw.tags.map((t) => String(t ?? "").trim()).filter(Boolean))] : [],
    confidence: raw.confidence === undefined ? 0.8 : clamp01(raw.confidence),
    decayedConfidence: 0.8,
    observedAt: new Date(Number.isFinite(explicitObs) ? explicitObs : (obsFromEv || nowMs)).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    status: "active", supersededBy: null, supersededAt: null, evidence
  };
  node.decayedConfidence = computeDecayedConfidence(node, nowMs, { halfLifeDays });
  return node;
}

function corroborateNode(existing, incoming, nowMs, halfLifeDays, updateBody = false) {
  existing.evidence = mergeEvidence(existing.evidence, incoming.evidence);
  existing.confidence = Math.max(existing.confidence, incoming.confidence);
  if (parseTimestampMs(incoming.observedAt) > parseTimestampMs(existing.observedAt)) {
    existing.observedAt = incoming.observedAt;
    if (updateBody) {
      existing.content = incoming.content || existing.content;
      existing.title = incoming.title || existing.title;
    }
  }
  existing.updatedAt = new Date(nowMs).toISOString();
  existing.status = "active";
  existing.supersededBy = null;
  existing.decayedConfidence = computeDecayedConfidence(existing, nowMs, { halfLifeDays });
  return existing;
}

function insertOrMergeEdge(graph, edgeInput, projectRoot, evidence, nowMs) {
  const existing = graph.edges.find((e) => e.source === edgeInput.source && e.target === edgeInput.target && e.relation === edgeInput.relation);
  if (existing) {
    existing.evidence = mergeEvidence(existing.evidence, evidence);
    existing.updatedAt = new Date(nowMs).toISOString();
    return { edge: existing, created: false };
  }
  const edge = {
    id: String(edgeInput.id ?? "").trim() || `edge:${edgeInput.source}->${edgeInput.target}:${edgeInput.relation}`,
    source: edgeInput.source, target: edgeInput.target, relation: edgeInput.relation, projectRoot,
    confidence: clamp01(edgeInput.confidence ?? 0.8),
    observedAt: edgeInput.observedAt ?? evidence[0].observedAt,
    updatedAt: new Date(nowMs).toISOString(),
    evidence
  };
  graph.edges.push(edge);
  return { edge, created: true };
}

function isBetterConflictWinner(candidate, incumbent, nowMs, halfLifeDays) {
  const candNonStale = candidate.status !== "stale";
  const incNonStale = incumbent.status !== "stale";
  if (candNonStale !== incNonStale) return candNonStale;
  const candObs = latestObservedMs(candidate);
  const incObs = latestObservedMs(incumbent);
  if (candObs !== incObs) return candObs > incObs;
  const candDecayed = computeDecayedConfidence(candidate, nowMs, { halfLifeDays });
  const incDecayed = computeDecayedConfidence(incumbent, nowMs, { halfLifeDays });
  return candDecayed > incDecayed;
}

function resolveTopicConflicts(graph, targetNode, nowMs, halfLifeDays) {
  const topicNorm = String(targetNode.topicKey ?? "").trim().toLowerCase();
  const peers = graph.nodes.filter(
    (existing) =>
      existing.id !== targetNode.id &&
      existing.status !== "superseded" &&
      existing.category === targetNode.category &&
      String(existing.topicKey ?? "").trim().toLowerCase() === topicNorm
  );
  if (!peers.length) {
    return { supersededCount: 0, supersededIds: [] };
  }

  // 与节点存储顺序无关：先在全部竞争节点中选出唯一胜者（平手时优先新写入的 targetNode），再统一下沉其余败者
  let winner = targetNode;
  for (const peer of peers) {
    if (isBetterConflictWinner(peer, winner, nowMs, halfLifeDays)) {
      winner = peer;
    }
  }

  const supersededIds = [];
  const winnerConf = computeDecayedConfidence(winner, nowMs, { halfLifeDays });
  for (const node of [targetNode, ...peers]) {
    if (node.id === winner.id) continue;
    node.status = "superseded";
    node.supersededBy = winner.id;
    node.supersededAt = new Date(nowMs).toISOString();
    // 清理反向的过期 supersedes 边，保证冲突图谱单向无环
    graph.edges = graph.edges.filter(
      (e) => !(e.relation === "supersedes" && e.source === node.id && e.target === winner.id)
    );
    supersededIds.push(node.id);
    insertOrMergeEdge(
      graph,
      {
        source: winner.id,
        target: node.id,
        relation: "supersedes",
        confidence: winnerConf,
        observedAt: winner.observedAt
      },
      winner.projectRoot,
      winner.evidence,
      nowMs
    );
  }

  return { supersededCount: supersededIds.length, supersededIds };
}

function applyConflictSupersession(graph, candidateNode, nowMs, halfLifeDays) {
  const byId = graph.nodes.find((e) => e.id === candidateNode.id);
  if (byId) {
    const merged = corroborateNode(byId, candidateNode, nowMs, halfLifeDays, true);
    const { supersededCount, supersededIds } = resolveTopicConflicts(graph, merged, nowMs, halfLifeDays);
    return { mergedInto: merged, supersededCount, supersededIds };
  }

  const topicNorm = candidateNode.topicKey.trim().toLowerCase();
  const contentNorm = candidateNode.content.trim().replace(/\s+/g, " ").toLowerCase();

  for (const existing of graph.nodes) {
    if (existing.status !== "active" || existing.category !== candidateNode.category) continue;
    if (String(existing.topicKey ?? "").trim().toLowerCase() !== topicNorm) continue;
    const existingContentNorm = String(existing.content ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    if (existingContentNorm === contentNorm) {
      return { mergedInto: corroborateNode(existing, candidateNode, nowMs, halfLifeDays, false), supersededCount: 0, supersededIds: [] };
    }
  }

  const { supersededCount, supersededIds } = resolveTopicConflicts(graph, candidateNode, nowMs, halfLifeDays);
  graph.nodes.push(candidateNode);
  return { mergedInto: candidateNode, supersededCount, supersededIds };
}

function measureConflictAccuracy(graph, nowMs, halfLifeDays) {
  const byTopic = new Map();
  for (const n of graph.nodes) {
    const key = `${n.category}::${String(n.topicKey ?? "").trim().toLowerCase()}`;
    const list = byTopic.get(key) ?? [];
    list.push(n);
    byTopic.set(key, list);
  }
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  let total = 0;
  let accurate = 0;
  for (const group of byTopic.values()) {
    if (group.length <= 1) continue;
    total += 1;
    const active = group.filter((n) => n.status === "active");
    const winnerOk = active.length <= 1 && (active.length === 0 || group.every((n) => {
      if (n.id === active[0].id) return true;
      const aObs = latestObservedMs(active[0]);
      const nObs = latestObservedMs(n);
      return aObs !== nObs ? aObs >= nObs : computeDecayedConfidence(active[0], nowMs, { halfLifeDays }) >= computeDecayedConfidence(n, nowMs, { halfLifeDays });
    }));
    const edgesOk = group.filter((n) => n.status === "superseded").every((n) =>
      Boolean(n.supersededBy && nodeById.has(n.supersededBy)) &&
      graph.edges.some((e) => e.relation === "supersedes" && e.source === n.supersededBy && e.target === n.id)
    );
    if (winnerOk && edgesOk) accurate += 1;
  }
  return total > 0 ? Number((accurate / total).toFixed(4)) : 1;
}

/** 写入或更新单个跨项目知识节点（强校验授权范围、非空证据链与 Secret）。 */
export function upsertCrossProjectNode(storeDir, nodeInput, { authorizedProjects, halfLifeDays = DEFAULT_HALF_LIFE_DAYS, now = Date.now(), hybridIndex = null } = {}) {
  const nowMs = resolveNowMs(now);
  if (!CATEGORY_SET.has(nodeInput?.category)) return fail("INVALID_CATEGORY", `Category must be one of: ${CROSS_PROJECT_CATEGORIES.join(", ")}`);
  const checked = validateScopeAndEvidence(nodeInput, authorizedProjects, nowMs);
  if (!checked.ok) return checked;

  return withGraphWriteLock(storeDir, () => {
    const { graph } = loadGraphSnapshot(storeDir);
    const candidate = normalizeNodeRecord(nodeInput, checked.projectRoot, checked.evidence, nowMs, halfLifeDays);
    const res = applyConflictSupersession(graph, candidate, nowMs, halfLifeDays);
    saveGraphSnapshot(storeDir, graph, nowMs);
    if (hybridIndex?.upsertDocuments) {
      const updated = [res.mergedInto, ...graph.nodes.filter((n) => res.supersededIds.includes(n.id))];
      hybridIndex.upsertDocuments(updated);
    }
    return { ok: true, node: res.mergedInto, supersededCount: res.supersededCount, supersededIds: res.supersededIds };
  });
}

/** 写入或更新跨项目知识关系边（`depends_on` / `applies_to` / `supersedes`），强制证据链与授权守卫。 */
export function upsertCrossProjectEdge(storeDir, edgeInput, { authorizedProjects, now = Date.now() } = {}) {
  const nowMs = resolveNowMs(now);
  if (!RELATION_SET.has(edgeInput?.relation)) return fail("INVALID_RELATION", `Relation must be one of: ${CROSS_PROJECT_RELATIONS.join(", ")}`);
  const source = String(edgeInput?.source ?? "").trim();
  const target = String(edgeInput?.target ?? "").trim();
  if (!source || !target || source === target) return fail("INVALID_ARGUMENT", "Edge requires distinct non-empty source and target node IDs.");
  const checked = validateScopeAndEvidence(edgeInput, authorizedProjects, nowMs);
  if (!checked.ok) return checked;

  return withGraphWriteLock(storeDir, () => {
    const { graph } = loadGraphSnapshot(storeDir);
    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    if (!nodeIds.has(source) || !nodeIds.has(target)) return fail("ENTITY_NOT_FOUND", `Edge endpoint not found in graph (source=${source}, target=${target}).`);

    const { edge } = insertOrMergeEdge(graph, { ...edgeInput, source, target }, checked.projectRoot, checked.evidence, nowMs);
    saveGraphSnapshot(storeDir, graph, nowMs);
    return { ok: true, edge };
  });
}

/**
 * 执行跨项目 Dream 记忆巩固：衰减历史置信度、拦截无证据/越界/Secret 候选，
 * 并对同 (category, topicKey) 冲突或陈旧条目自动覆盖生成 supersedes 边与质量指标。
 */
export function consolidateCrossProjectDream(storeDir, {
  authorizedProjects = [], candidates = [], candidateEdges = [],
  halfLifeDays = DEFAULT_HALF_LIFE_DAYS, minConfidence = DEFAULT_MIN_CONFIDENCE, now = () => Date.now(), hybridIndex = null
} = {}) {
  const authRoots = normalizeAuthorizedProjects(authorizedProjects);
  if (!authRoots.length) return fail("UNAUTHORIZED_PROJECT", "No authorizedProjects configured (fail-closed).");
  const nowMs = resolveNowMs(now);

  return withGraphWriteLock(storeDir, () => {
    const { graph } = loadGraphSnapshot(storeDir);

    for (const node of graph.nodes) {
      node.decayedConfidence = computeDecayedConfidence(node, nowMs, { halfLifeDays });
      if (node.status === "active" && node.decayedConfidence < minConfidence) {
        node.status = "stale";
        node.updatedAt = new Date(nowMs).toISOString();
      }
    }

    let acceptedCount = 0, rejectedUngrounded = 0, rejectedUnauthorized = 0, rejectedSecret = 0, rejectedLowConfidence = 0, supersededCount = 0;
    const rejections = [];
    const touchedIds = new Set();

    for (const raw of Array.isArray(candidates) ? candidates : []) {
      if (!CATEGORY_SET.has(raw?.category)) { rejections.push({ id: raw?.id ?? null, code: "INVALID_CATEGORY" }); continue; }
      const checked = validateScopeAndEvidence(raw, authRoots, nowMs);
      if (!checked.ok) {
        if (checked.code === "UNGROUNDED_MEMORY") rejectedUngrounded += 1;
        else if (checked.code === "UNAUTHORIZED_PROJECT") rejectedUnauthorized += 1;
        else if (checked.code === "SECRET_DETECTED") rejectedSecret += 1;
        rejections.push({ id: raw?.id ?? null, topicKey: raw?.topicKey ?? null, code: checked.code, error: checked.error });
        continue;
      }
      const candidateNode = normalizeNodeRecord(raw, checked.projectRoot, checked.evidence, nowMs, halfLifeDays);
      if (candidateNode.decayedConfidence < minConfidence) {
        rejectedLowConfidence += 1;
        rejections.push({ id: candidateNode.id, topicKey: candidateNode.topicKey, code: "LOW_CONFIDENCE" });
        continue;
      }
      const res = applyConflictSupersession(graph, candidateNode, nowMs, halfLifeDays);
      supersededCount += res.supersededCount;
      acceptedCount += 1;
      touchedIds.add(res.mergedInto.id);
      for (const sid of res.supersededIds) touchedIds.add(sid);
    }

    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    for (const rawEdge of Array.isArray(candidateEdges) ? candidateEdges : []) {
      if (!RELATION_SET.has(rawEdge?.relation) || !nodeIds.has(rawEdge?.source) || !nodeIds.has(rawEdge?.target)) continue;
      const checked = validateScopeAndEvidence(rawEdge, authRoots, nowMs);
      if (checked.ok) insertOrMergeEdge(graph, rawEdge, checked.projectRoot, checked.evidence, nowMs);
    }

    saveGraphSnapshot(storeDir, graph, nowMs);
    if (hybridIndex?.upsertDocuments && touchedIds.size > 0) {
      hybridIndex.upsertDocuments(graph.nodes.filter((n) => touchedIds.has(n.id)));
    }

    const persistedUngrounded = graph.nodes.filter((n) => !hasValidEvidence(n.evidence)).length;
    return {
      ok: true, acceptedCount, rejectedUngrounded, rejectedUnauthorized, rejectedSecret, rejectedLowConfidence, supersededCount,
      hallucinationPollutionRate: graph.nodes.length > 0 ? Number((persistedUngrounded / graph.nodes.length).toFixed(4)) : 0,
      conflictSupersessionAccuracy: measureConflictAccuracy(graph, nowMs, halfLifeDays),
      totalNodes: graph.nodes.length, activeNodes: graph.nodes.filter((n) => n.status === "active").length, totalEdges: graph.edges.length,
      rejections
    };
  });
}

/** 纯只读获取授权范围内的跨项目图谱快照（目录不存在时零磁盘副作用）。 */
export function readCrossProjectGraph(storeDir, {
  authorizedProjects = [], projectRoot = null, includeSuperseded = true, includeStale = true,
  halfLifeDays = DEFAULT_HALF_LIFE_DAYS, now = Date.now()
} = {}) {
  const authRoots = normalizeAuthorizedProjects(authorizedProjects);
  if (!authRoots.length) return fail("UNAUTHORIZED_PROJECT", "No authorizedProjects configured (fail-closed).");
  if (projectRoot && !isProjectAuthorized(projectRoot, authRoots)) {
    return fail("UNAUTHORIZED_PROJECT", `Requested projectRoot is outside authorizedProjects: ${projectRoot}`);
  }
  const snap = loadGraphSnapshot(storeDir);
  if (!snap.exists) return { ok: true, exists: false, nodes: [], edges: [] };

  const nowMs = resolveNowMs(now);
  const reqCanon = projectRoot ? canonicalizeProjectPath(projectRoot) : null;
  const nodes = [];
  for (const n of snap.graph.nodes) {
    if (!isProjectAuthorized(n.projectRoot, authRoots)) continue;
    if ((!includeSuperseded && n.status === "superseded") || (!includeStale && n.status === "stale")) continue;
    const authEvidence = (n.evidence ?? []).filter((ev) => isProjectAuthorized(ev.projectRoot, authRoots));
    if (!authEvidence.length) continue;
    if (reqCanon && !isSameOrInside(reqCanon, canonicalizeProjectPath(n.projectRoot)) &&
        !authEvidence.some((ev) => isSameOrInside(reqCanon, canonicalizeProjectPath(ev.projectRoot)))) continue;
    nodes.push({ ...n, evidence: authEvidence, decayedConfidence: computeDecayedConfidence(n, nowMs, { halfLifeDays }) });
  }
  const keptIds = new Set(nodes.map((n) => n.id));
  const edges = snap.graph.edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target) && isProjectAuthorized(e.projectRoot, authRoots));
  return { ok: true, exists: true, nodes, edges };
}

/** 在授权项目范围内执行跨项目混合检索引擎查询（只读、未初始化目录零副作用）。 */
export function searchCrossProjectMemory(storeDir, query, opts = {}) {
  const readRes = readCrossProjectGraph(storeDir, {
    authorizedProjects: opts.authorizedProjects, projectRoot: opts.projectRoot ?? null,
    includeSuperseded: Boolean(opts.includeSuperseded), includeStale: Boolean(opts.includeStale),
    halfLifeDays: opts.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS, now: opts.now ?? Date.now()
  });
  if (!readRes.ok) return readRes;

  const categorySet = Array.isArray(opts.categories) && opts.categories.length ? new Set(opts.categories) : null;
  const minConfidence = Number(opts.minConfidence ?? 0);
  const filteredNodes = readRes.nodes.filter((n) => (!categorySet || categorySet.has(n.category)) && n.decayedConfidence >= minConfidence);
  if (!filteredNodes.length) return { ok: true, backend: opts.hybridIndex?.backend ?? (opts.forceJsFallback ? "js-bm25" : "sqlite-fts5"), results: [] };

  const nodeById = new Map(filteredNodes.map((n) => [n.id, n]));
  let results;
  if (opts.hybridIndex?.search) {
    const limit = Math.max(1, Number(opts.limit ?? 10) || 10);
    const minScore = Number(opts.minScore ?? 0);
    const lw = Number(opts.lexicalWeight ?? 0.55);
    const vw = Number(opts.vectorWeight ?? 0.45);
    const wSum = lw + vw > 0 ? lw + vw : 1;
    const emptyQuery = !String(query ?? "").trim();
    const rawHits = opts.hybridIndex.search(query, {
      ...opts,
      limit: Math.max(limit, filteredNodes.length),
      minScore: 0,
      filter: (entry) => nodeById.has(entry.id)
    });
    // 始终投影回经过授权过滤与实时半衰期衰减的节点副本，防止持久化 hybridIndex 泄露已撤权证据或返回过期置信度
    results = rawHits
      .map((hit) => {
        const freshNode = nodeById.get(hit.id);
        if (!freshNode) return null;
        const freshConf = clamp01(freshNode.decayedConfidence);
        const freshScore = emptyQuery
          ? freshConf
          : ((lw / wSum) * hit.lexicalScore + (vw / wSum) * hit.vectorScore) * (0.4 + 0.6 * freshConf);
        return {
          ...hit,
          entry: freshNode,
          confidence: Number(freshConf.toFixed(6)),
          score: Number(freshScore.toFixed(6))
        };
      })
      .filter((hit) => hit && hit.score >= minScore)
      .sort((a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore || b.vectorScore - a.vectorScore || a.id.localeCompare(b.id))
      .slice(0, limit);
  } else {
    results = hybridSearchEntries(filteredNodes, query, opts);
  }
  return { ok: true, backend: results[0]?.backend ?? opts.hybridIndex?.backend ?? (opts.forceJsFallback ? "js-bm25" : "sqlite-fts5"), results };
}

function cascadeRemoveNodeIds(graph, removedNodeSet, nowMs, halfLifeDays, minConfidence) {
  const updatedNodes = [];
  graph.nodes = graph.nodes.filter((n) => !removedNodeSet.has(n.id));
  for (const n of graph.nodes) {
    if (n.supersededBy && removedNodeSet.has(n.supersededBy)) {
      n.supersededBy = null;
      n.supersededAt = null;
      n.decayedConfidence = computeDecayedConfidence(n, nowMs, { halfLifeDays });
      n.status = n.decayedConfidence >= minConfidence ? "active" : "stale";
      n.updatedAt = new Date(nowMs).toISOString();
      updatedNodes.push(n.id);
    }
  }
  const removedEdges = [];
  graph.edges = graph.edges.filter((e) => {
    if (removedNodeSet.has(e.source) || removedNodeSet.has(e.target)) { removedEdges.push(e.id); return false; }
    return true;
  });
  return { removedEdges, updatedNodes };
}

/** 一键级联遗忘指定会话：剥离 sessionId 证据并 100% 删除无剩证据的衍生节点、悬挂边与索引条目。 */
export function forgetSession(storeDir, sessionId, {
  index = null, hybridIndex = null, halfLifeDays = DEFAULT_HALF_LIFE_DAYS, minConfidence = DEFAULT_MIN_CONFIDENCE, now = Date.now()
} = {}) {
  const targetSession = String(sessionId ?? "").trim();
  if (!targetSession) return fail("INVALID_ARGUMENT", "sessionId must be a non-empty string.");
  const preSnap = loadGraphSnapshot(storeDir);
  if (!preSnap.exists) return { ok: true, sessionId: targetSession, removedNodes: [], removedEdges: [], updatedNodes: [] };

  return withGraphWriteLock(storeDir, () => {
    const snap = loadGraphSnapshot(storeDir);
    if (!snap.exists) return { ok: true, sessionId: targetSession, removedNodes: [], removedEdges: [], updatedNodes: [] };

    const nowMs = resolveNowMs(now);
    const removedNodeSet = new Set();
    const updatedSet = new Set();
    for (const node of snap.graph.nodes) {
      const before = Array.isArray(node.evidence) ? node.evidence : [];
      const remaining = before.filter((ev) => String(ev?.sessionId ?? "").trim() !== targetSession);
      if (!remaining.length) removedNodeSet.add(node.id);
      else if (remaining.length < before.length) {
        node.evidence = remaining;
        node.decayedConfidence = computeDecayedConfidence(node, nowMs, { halfLifeDays });
        node.updatedAt = new Date(nowMs).toISOString();
        updatedSet.add(node.id);
      }
    }

    const { removedEdges, updatedNodes: refUpdated } = cascadeRemoveNodeIds(snap.graph, removedNodeSet, nowMs, halfLifeDays, minConfidence);
    for (const id of refUpdated) updatedSet.add(id);
    snap.graph.edges = snap.graph.edges.filter((edge) => {
      const before = Array.isArray(edge.evidence) ? edge.evidence : [];
      const remaining = before.filter((ev) => String(ev?.sessionId ?? "").trim() !== targetSession);
      if (!remaining.length) { removedEdges.push(edge.id); return false; }
      if (remaining.length < before.length) { edge.evidence = remaining; edge.updatedAt = new Date(nowMs).toISOString(); }
      return true;
    });

    const removedNodes = [...removedNodeSet];
    const updatedNodes = [...updatedSet].filter((id) => !removedNodeSet.has(id));
    if (removedNodes.length || removedEdges.length || updatedNodes.length) saveGraphSnapshot(storeDir, snap.graph, nowMs);
    const activeIdx = index ?? hybridIndex;
    if (activeIdx?.removeByDocIds && removedNodes.length) activeIdx.removeByDocIds(removedNodes);
    if (activeIdx?.upsertDocuments && updatedNodes.length) activeIdx.upsertDocuments(snap.graph.nodes.filter((n) => updatedNodes.includes(n.id)));
    return { ok: true, sessionId: targetSession, removedNodes, removedEdges, updatedNodes };
  });
}

/** 一键删除目标知识实体并级联清理以其为端点的边、孤儿引用及检索索引。 */
export function forgetEntity(storeDir, entityId, {
  index = null, hybridIndex = null, halfLifeDays = DEFAULT_HALF_LIFE_DAYS, minConfidence = DEFAULT_MIN_CONFIDENCE, now = Date.now()
} = {}) {
  const targetId = String(entityId ?? "").trim();
  if (!targetId) return fail("INVALID_ARGUMENT", "entityId must be a non-empty string.");
  const preSnap = loadGraphSnapshot(storeDir);
  if (!preSnap.exists || !preSnap.graph.nodes.some((n) => n.id === targetId)) {
    return { ok: true, entityId: targetId, removedNodes: [], removedEdges: [], updatedNodes: [] };
  }
  return withGraphWriteLock(storeDir, () => {
    const snap = loadGraphSnapshot(storeDir);
    if (!snap.exists || !snap.graph.nodes.some((n) => n.id === targetId)) {
      return { ok: true, entityId: targetId, removedNodes: [], removedEdges: [], updatedNodes: [] };
    }
    const nowMs = resolveNowMs(now);
    const { removedEdges, updatedNodes } = cascadeRemoveNodeIds(snap.graph, new Set([targetId]), nowMs, halfLifeDays, minConfidence);
    saveGraphSnapshot(storeDir, snap.graph, nowMs);
    const activeIdx = index ?? hybridIndex;
    if (activeIdx?.removeByDocIds) activeIdx.removeByDocIds([targetId]);
    if (activeIdx?.upsertDocuments && updatedNodes.length) {
      activeIdx.upsertDocuments(snap.graph.nodes.filter((n) => updatedNodes.includes(n.id)));
    }
    return { ok: true, entityId: targetId, removedNodes: [targetId], removedEdges, updatedNodes };
  });
}
