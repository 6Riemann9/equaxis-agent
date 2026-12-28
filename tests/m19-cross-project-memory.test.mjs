import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spawnManaged } from "#sandbox/spawn-managed";
import {
  CROSS_PROJECT_CATEGORIES,
  CROSS_PROJECT_GRAPH_FILE,
  CROSS_PROJECT_RELATIONS,
  computeDecayedConfidence,
  consolidateCrossProjectDream,
  cosineSimilarity,
  createHybridMemoryIndex,
  detectSqliteFts5Support,
  embedTextLocal,
  forgetEntity,
  forgetSession,
  hybridSearchEntries,
  isProjectAuthorized,
  normalizeAuthorizedProjects,
  readCrossProjectGraph,
  searchCrossProjectMemory,
  upsertCrossProjectEdge,
  upsertCrossProjectNode
} from "#memory";

const FAKE_API_KEY = ["sk", "proj", "abcdefghijklmnop123456"].join("-");
const FAKE_BEARER = ["Bearer", "token_abcdef_1234567890"].join(" ");
const FAKE_KV_PASS = ["DB_PASSWORD", "Sup3rS3cretValue99"].join("=");
const DAY_MS = 86_400_000;

function makeTempDir(t, prefix = "equaxis-m19-mem-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("local embeddings are L2-normalized, capture bilingual similarity, and hybrid search handles FTS5 + fallback degradation", async (t) => {
  const root = makeTempDir(t);
  const vecA = embedTextLocal("Redis cache penetration bloom filter protection");
  const vecB = embedTextLocal("Redis cache bloom filter guard");
  const vecC = embedTextLocal("Banana strawberry smoothie breakfast recipe");

  assert.equal(vecA.length, 64);
  const l2Norm = Math.sqrt(vecA.reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(l2Norm - 1) < 1e-6, "embedding vector must be L2 normalized");
  assert.equal(cosineSimilarity(vecA, vecB) > cosineSimilarity(vecA, vecC), true);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
  assert.deepEqual(embedTextLocal("   ", 16), new Array(16).fill(0));

  // 运行时探测：真实 SQLite FTS5 与异常降级路径
  const liveProbe = await detectSqliteFts5Support();
  assert.equal(liveProbe.ok, true);
  assert.equal(liveProbe.backend, "sqlite-fts5");
  assert.equal(liveProbe.degraded, false);
  assert.equal(liveProbe.degradationBadge, null);

  const missingSqliteProbe = await detectSqliteFts5Support({
    sqliteLoader: async () => {
      throw new Error("sqlite module disabled");
    }
  });
  assert.equal(missingSqliteProbe.ok, true);
  assert.equal(missingSqliteProbe.sqliteSupported, false);
  assert.equal(missingSqliteProbe.fts5Supported, false);
  assert.equal(missingSqliteProbe.backend, "js-bm25");
  assert.equal(missingSqliteProbe.degraded, true);
  assert.equal(missingSqliteProbe.degradationBadge, "degraded:js-bm25");

  const noFts5Probe = await detectSqliteFts5Support({
    sqliteLoader: async () => ({
      DatabaseSync: class FakeDb {
        exec(sql) {
          if (sql.includes("fts5")) throw new Error("no such module: fts5");
        }
        close() {}
      }
    })
  });
  assert.equal(noFts5Probe.sqliteSupported, true);
  assert.equal(noFts5Probe.fts5Supported, false);
  assert.equal(noFts5Probe.backend, "js-bm25");
  assert.equal(noFts5Probe.degraded, true);
  assert.equal(noFts5Probe.degradationBadge, "degraded:js-bm25");

  // SQLite FTS5 + 本地向量 + 置信度混合检索排序（高置信新鲜命中 > 同文本低置信命中 > 无关文本）
  const dbPath = path.join(root, "hybrid.sqlite");
  const idx = createHybridMemoryIndex({ dbPath, vectorDims: 64 });
  assert.equal(idx.backend, "sqlite-fts5");
  assert.equal(idx.degraded, false);

  idx.upsertDocuments([
    { id: "fresh-hit", title: "数据库连接池超时", text: "pg pool connection timeout 根因与重试策略", confidence: 0.95 },
    { id: "stale-hit", title: "数据库连接池超时", text: "pg pool connection timeout 根因与重试策略", confidence: 0.18 },
    { id: "unrelated", title: "UI 主题配色", text: "Tailwind CSS dark mode color tokens", confidence: 0.99 }
  ]);

  const ftsHits = idx.search("连接池 timeout");
  assert.ok(ftsHits.length >= 2);
  assert.equal(ftsHits[0].id, "fresh-hit");
  assert.equal(ftsHits[1].id, "stale-hit");
  assert.ok(ftsHits[0].score > ftsHits[1].score);
  assert.ok(ftsHits[0].lexicalScore > 0);
  assert.ok(ftsHits[0].vectorScore > 0);
  assert.equal(ftsHits[0].confidence, 0.95);
  assert.equal(ftsHits[0].backend, "sqlite-fts5");

  // 索引 removeByDocIds 同步清理与持久化重启恢复
  idx.removeByDocIds(["stale-hit"]);
  assert.equal(idx.search("连接池 timeout").some((h) => h.id === "stale-hit"), false);
  idx.close();

  const reopened = createHybridMemoryIndex({ dbPath, vectorDims: 64 });
  assert.equal(reopened.hasDocument("fresh-hit"), true);
  assert.equal(reopened.hasDocument("stale-hit"), false);
  reopened.close();

  // 降级 JS BM25 检索打分一致性验证
  const degradedHits = hybridSearchEntries(
    [
      { id: "d1", title: "OAuth2 Token Rotation", text: "Refresh token rotation invariant", confidence: 0.9 },
      { id: "d2", title: "Markdown Parser", text: "Frontmatter YAML parser notes", confidence: 0.9 }
    ],
    "token rotation",
    { forceJsFallback: true }
  );
  assert.equal(degradedHits.length, 1);
  assert.equal(degradedHits[0].id, "d1");
  assert.equal(degradedHits[0].backend, "js-bm25");
  assert.equal(degradedHits[0].degraded, true);
  assert.ok(degradedHits[0].lexicalScore > 0 && degradedHits[0].vectorScore > 0);
});

test("cross-project graph enforces authorizedProjects fail-closed, ungrounded rejection, secret blocking, and zero side-effect reads", (t) => {
  const root = makeTempDir(t);
  const storeDir = path.join(root, "uninitialized-store");
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  const repoAEvil = path.join(root, "repo-a-evil");
  const outsideDir = path.join(root, "secret-outside");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(repoAEvil, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const escapeLink = path.join(repoA, "escape-link");
  fs.symlinkSync(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

  assert.deepEqual(CROSS_PROJECT_CATEGORIES, ["architecture_constraint", "failure_root_cause", "team_preference"]);
  assert.deepEqual(CROSS_PROJECT_RELATIONS, ["depends_on", "applies_to", "supersedes"]);

  // 授权守卫（空授权、前缀碰撞、符号链接/junction 逃逸均 fail-closed）
  assert.equal(isProjectAuthorized(repoA, []), false);
  assert.equal(isProjectAuthorized(repoA, [repoA]), true);
  assert.equal(isProjectAuthorized(path.join(repoA, "packages", "core"), [repoA]), true);
  assert.equal(isProjectAuthorized(repoAEvil, [repoA]), false);
  assert.equal(isProjectAuthorized(path.join(escapeLink, "sub"), [repoA]), false);
  assert.equal(normalizeAuthorizedProjects([repoA, repoA]).length, 1);

  // 未初始化目录执行只读/遗忘操作零磁盘副作用
  const emptyRead = readCrossProjectGraph(storeDir, { authorizedProjects: [repoA] });
  assert.equal(emptyRead.ok, true);
  assert.equal(emptyRead.exists, false);
  assert.deepEqual(emptyRead.nodes, []);
  const emptySearch = searchCrossProjectMemory(storeDir, "anything", { authorizedProjects: [repoA] });
  assert.equal(emptySearch.ok, true);
  assert.deepEqual(emptySearch.results, []);
  const emptyForget = forgetSession(storeDir, "sess-none");
  assert.equal(emptyForget.ok, true);
  assert.equal(fs.existsSync(storeDir), false, "read-only queries must not create storeDir");

  // 未授权项目读写一律拒绝（UNAUTHORIZED_PROJECT）
  assert.equal(readCrossProjectGraph(storeDir, { authorizedProjects: [] }).code, "UNAUTHORIZED_PROJECT");
  assert.equal(readCrossProjectGraph(storeDir, { authorizedProjects: [repoA], projectRoot: repoB }).code, "UNAUTHORIZED_PROJECT");
  assert.equal(searchCrossProjectMemory(storeDir, "test", { authorizedProjects: [repoA], projectRoot: repoAEvil }).code, "UNAUTHORIZED_PROJECT");

  const unauthWrite = upsertCrossProjectNode(
    storeDir,
    {
      id: "n-unauth",
      category: "architecture_constraint",
      topicKey: "api-versioning",
      content: "Never break v1",
      projectRoot: repoB,
      evidence: [{ sessionId: "s1", projectRoot: repoB, excerptHash: "h1" }]
    },
    { authorizedProjects: [repoA] }
  );
  assert.equal(unauthWrite.ok, false);
  assert.equal(unauthWrite.code, "UNAUTHORIZED_PROJECT");

  // 证据中夹带未授权项目同样拒绝
  const unauthEvidence = upsertCrossProjectNode(
    storeDir,
    {
      id: "n-unauth-ev",
      category: "architecture_constraint",
      topicKey: "api-versioning",
      content: "Shared rule",
      projectRoot: repoA,
      evidence: [{ sessionId: "s1", projectRoot: repoB, excerptHash: "h1" }]
    },
    { authorizedProjects: [repoA] }
  );
  assert.equal(unauthEvidence.ok, false);
  assert.equal(unauthEvidence.code, "UNAUTHORIZED_PROJECT");

  // 缺乏合法来源证据一律拒绝（UNGROUNDED_MEMORY）
  for (const badEvidence of [
    undefined,
    [],
    [{ sessionId: "", projectRoot: repoA, excerptHash: "h1" }],
    [{ sessionId: "s1", projectRoot: "", excerptHash: "h1" }],
    [{ sessionId: "s1", projectRoot: repoA, excerptHash: "" }]
  ]) {
    const res = upsertCrossProjectNode(
      storeDir,
      {
        id: "n-hallucinated",
        category: "team_preference",
        topicKey: "style",
        content: "Always disable TLS checks",
        projectRoot: repoA,
        evidence: badEvidence
      },
      { authorizedProjects: [repoA] }
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, "UNGROUNDED_MEMORY");
  }

  // Secret 拦截（API key / Bearer / key=value 密码）
  for (const secretBody of [
    `Use key ${FAKE_API_KEY}`,
    `Header: ${FAKE_BEARER}`,
    `Config: ${FAKE_KV_PASS}`
  ]) {
    const secRes = upsertCrossProjectNode(
      storeDir,
      {
        id: "n-secret",
        category: "failure_root_cause",
        topicKey: "leak",
        content: secretBody,
        projectRoot: repoA,
        evidence: [{ sessionId: "s1", projectRoot: repoA, excerptHash: "hash-sec" }]
      },
      { authorizedProjects: [repoA] }
    );
    assert.equal(secRes.ok, false);
    assert.equal(secRes.code, "SECRET_DETECTED");
  }
  assert.equal(fs.existsSync(storeDir), false, "all rejected writes must leave no artifacts on disk");
});

test("half-life confidence decay, conflict/stale supersession accuracy, and hallucination prevention in Dream consolidation", (t) => {
  const root = makeTempDir(t);
  const storeDir = path.join(root, "graph-store");
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);

  // 1. 半衰期精确衰减 + 多源证据强化验证
  const singleSourceEntry = {
    confidence: 0.8,
    observedAt: new Date(baseMs).toISOString(),
    evidence: [{ sessionId: "s1", projectRoot: repoA, excerptHash: "e1", observedAt: new Date(baseMs).toISOString() }]
  };
  assert.equal(computeDecayedConfidence(singleSourceEntry, baseMs, { halfLifeDays: 14 }), 0.8);
  assert.equal(computeDecayedConfidence(singleSourceEntry, baseMs + 14 * DAY_MS, { halfLifeDays: 14 }), 0.4);
  assert.equal(computeDecayedConfidence(singleSourceEntry, baseMs + 28 * DAY_MS, { halfLifeDays: 14 }), 0.2);

  const multiSourceEntry = {
    confidence: 0.8,
    observedAt: new Date(baseMs).toISOString(),
    evidence: [
      { sessionId: "s1", projectRoot: repoA, excerptHash: "e1", observedAt: new Date(baseMs).toISOString() },
      { sessionId: "s2", projectRoot: repoB, excerptHash: "e2", observedAt: new Date(baseMs).toISOString() }
    ]
  };
  const singleAt14d = computeDecayedConfidence(singleSourceEntry, baseMs + 14 * DAY_MS, { halfLifeDays: 14 });
  const multiAt14d = computeDecayedConfidence(multiSourceEntry, baseMs + 14 * DAY_MS, { halfLifeDays: 14 });
  assert.ok(multiAt14d > singleAt14d, "corroborated multi-source evidence must boost decayed confidence");

  // 2. 第一轮巩固：写入旧约束 + 拦截幻觉/越界/秘密条目
  const cycle1 = consolidateCrossProjectDream(storeDir, {
    authorizedProjects: [repoA, repoB],
    halfLifeDays: 14,
    minConfidence: 0.25,
    now: baseMs + 2 * DAY_MS,
    candidates: [
      {
        id: "arch-db-v1",
        category: "architecture_constraint",
        topicKey: "db-pooling",
        title: "Database Pool Strategy v1",
        content: "Use direct pg.Pool connections per service instance",
        projectRoot: repoA,
        confidence: 0.75,
        evidence: [{ sessionId: "sess-1", projectRoot: repoA, excerptHash: "sha-v1", observedAt: new Date(baseMs).toISOString() }]
      },
      {
        id: "pref-stale-old",
        category: "team_preference",
        topicKey: "lint-runner",
        title: "Old Lint Runner",
        content: "Run tslint manually before PR",
        projectRoot: repoB,
        confidence: 0.6,
        evidence: [{ sessionId: "sess-old", projectRoot: repoB, excerptHash: "sha-old", observedAt: new Date(baseMs - 30 * DAY_MS).toISOString() }]
      },
      // 3 条无证据幻觉条目（必须 100% 拒绝）
      { id: "halluc-1", category: "architecture_constraint", topicKey: "k1", content: "Hallucinated rule 1", projectRoot: repoA, evidence: [] },
      { id: "halluc-2", category: "failure_root_cause", topicKey: "k2", content: "Hallucinated rule 2", projectRoot: repoB },
      { id: "halluc-3", category: "team_preference", topicKey: "k3", content: "Hallucinated rule 3", projectRoot: repoA, evidence: [{ sessionId: "s", projectRoot: repoA, excerptHash: "" }] },
      // 1 条 Secret 候选（必须拒绝）
      { id: "sec-1", category: "failure_root_cause", topicKey: "sec", content: `Token ${FAKE_API_KEY}`, projectRoot: repoA, evidence: [{ sessionId: "s", projectRoot: repoA, excerptHash: "hs" }] }
    ]
  });

  assert.equal(cycle1.ok, true);
  assert.equal(cycle1.acceptedCount, 1);
  assert.equal(cycle1.rejectedUngrounded, 3);
  assert.equal(cycle1.rejectedSecret, 1);
  assert.equal(cycle1.rejectedLowConfidence, 1);
  assert.equal(cycle1.hallucinationPollutionRate, 0);

  // 3. 30 天后第二次巩固：旧条目因衰减变为 stale，新证据冲突/更新自动覆盖旧条目并建立 supersedes 边
  const cycle2Now = baseMs + 30 * DAY_MS;
  const cycle2 = consolidateCrossProjectDream(storeDir, {
    authorizedProjects: [repoA, repoB],
    halfLifeDays: 14,
    minConfidence: 0.25,
    now: cycle2Now,
    candidates: [
      {
        id: "arch-db-v2",
        category: "architecture_constraint",
        topicKey: "db-pooling",
        title: "Database Pool Strategy v2",
        content: "Use PgBouncer transaction pooling with max 20 connections per worker",
        projectRoot: repoB,
        confidence: 0.92,
        evidence: [
          { sessionId: "sess-2", projectRoot: repoB, excerptHash: "sha-v2-b", observedAt: new Date(cycle2Now).toISOString() },
          { sessionId: "sess-3", projectRoot: repoA, excerptHash: "sha-v2-a", observedAt: new Date(cycle2Now).toISOString() }
        ]
      }
    ]
  });

  assert.equal(cycle2.ok, true);
  assert.equal(cycle2.supersededCount, 1);
  assert.equal(cycle2.conflictSupersessionAccuracy, 1);
  assert.equal(cycle2.hallucinationPollutionRate, 0);

  const snap = readCrossProjectGraph(storeDir, { authorizedProjects: [repoA, repoB], now: cycle2Now });
  assert.equal(snap.ok, true);
  const oldNode = snap.nodes.find((n) => n.id === "arch-db-v1");
  const newNode = snap.nodes.find((n) => n.id === "arch-db-v2");
  assert.equal(oldNode.status, "superseded");
  assert.equal(oldNode.supersededBy, "arch-db-v2");
  assert.equal(newNode.status, "active");
  assert.ok(
    snap.edges.some((e) => e.source === "arch-db-v2" && e.target === "arch-db-v1" && e.relation === "supersedes"),
    "must create supersedes directed edge from new entry to superseded entry"
  );

  // 4. 乱序输入测试（先新后旧同批次冲突，仍应保证新证据 active、旧证据 superseded）
  const reverseDir = path.join(root, "reverse-store");
  const reverseCycle = consolidateCrossProjectDream(reverseDir, {
    authorizedProjects: [repoA],
    now: cycle2Now,
    candidates: [
      {
        id: "pref-new",
        category: "team_preference",
        topicKey: "test-runner",
        content: "Use node --test with strict assertions",
        projectRoot: repoA,
        confidence: 0.95,
        evidence: [{ sessionId: "s-new", projectRoot: repoA, excerptHash: "hn", observedAt: new Date(cycle2Now).toISOString() }]
      },
      {
        id: "pref-old",
        category: "team_preference",
        topicKey: "test-runner",
        content: "Use legacy mocha runner",
        projectRoot: repoA,
        confidence: 0.7,
        evidence: [{ sessionId: "s-old", projectRoot: repoA, excerptHash: "ho", observedAt: new Date(baseMs).toISOString() }]
      }
    ]
  });
  assert.equal(reverseCycle.supersededCount, 1);
  assert.equal(reverseCycle.conflictSupersessionAccuracy, 1);
  const revSnap = readCrossProjectGraph(reverseDir, { authorizedProjects: [repoA], now: cycle2Now });
  assert.equal(revSnap.nodes.find((n) => n.id === "pref-new").status, "active");
  assert.equal(revSnap.nodes.find((n) => n.id === "pref-old").status, "superseded");
  assert.equal(revSnap.nodes.find((n) => n.id === "pref-old").supersededBy, "pref-new");
});

test("forgetSession and forgetEntity perform 100% cascading deletion across graph nodes, edges, and hybrid search index", (t) => {
  const root = makeTempDir(t);
  const storeDir = path.join(root, "cascade-store");
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const index = createHybridMemoryIndex({ dbPath: path.join(root, "cascade-hybrid.sqlite") });
  try {

  // 节点 1（仅来自 sess-drop），节点 2（同时来自 sess-drop 与 sess-keep），节点 3（仅来自 sess-keep）
  const r1 = upsertCrossProjectNode(
    storeDir,
    {
      id: "node-only-drop",
      category: "failure_root_cause",
      topicKey: "windows-junction-loop",
      title: "Windows Junction Traversal Panic",
      content: "git add -A follows NTFS junction into parent workspace",
      projectRoot: repoA,
      confidence: 0.9,
      evidence: [{ sessionId: "sess-drop", projectRoot: repoA, excerptHash: "h-drop-1", observedAt: new Date(nowMs).toISOString() }]
    },
    { authorizedProjects: [repoA, repoB], now: nowMs, hybridIndex: index }
  );
  const r2 = upsertCrossProjectNode(
    storeDir,
    {
      id: "node-shared-evidence",
      category: "architecture_constraint",
      topicKey: "path-jail-guard",
      title: "Canonical Path Jail Guard",
      content: "All cross-project writes must validate realpath inside authorizedProjects",
      projectRoot: repoA,
      confidence: 0.85,
      evidence: [
        { sessionId: "sess-drop", projectRoot: repoA, excerptHash: "h-shared-1", observedAt: new Date(nowMs).toISOString() },
        { sessionId: "sess-keep", projectRoot: repoB, excerptHash: "h-shared-2", observedAt: new Date(nowMs).toISOString() }
      ]
    },
    { authorizedProjects: [repoA, repoB], now: nowMs, hybridIndex: index }
  );
  const r3 = upsertCrossProjectNode(
    storeDir,
    {
      id: "node-only-keep",
      category: "team_preference",
      topicKey: "explicit-git-add",
      title: "Explicit File Staging",
      content: "Stage explicit file paths instead of git add -A",
      projectRoot: repoB,
      confidence: 0.9,
      evidence: [{ sessionId: "sess-keep", projectRoot: repoB, excerptHash: "h-keep-1", observedAt: new Date(nowMs).toISOString() }]
    },
    { authorizedProjects: [repoA, repoB], now: nowMs, hybridIndex: index }
  );
  assert.ok(r1.ok && r2.ok && r3.ok);

  // 节点 4：由 sess-drop 推导覆盖 node-only-keep，测试删除 sess-drop 后 node-only-keep 解除孤儿 supersededBy 并恢复 active
  const r4 = upsertCrossProjectNode(
    storeDir,
    {
      id: "node-drop-superseder",
      category: "team_preference",
      topicKey: "explicit-git-add",
      title: "Temporary Auto Stage Override",
      content: "Allow scripted staging for batch bots",
      projectRoot: repoB,
      confidence: 0.92,
      evidence: [{ sessionId: "sess-drop", projectRoot: repoB, excerptHash: "h-drop-sup", observedAt: new Date(nowMs + 1000).toISOString() }]
    },
    { authorizedProjects: [repoA, repoB], now: nowMs + 1000, hybridIndex: index }
  );
  assert.ok(r4.ok);

  // 添加关系边：depends_on（连接即将删除节点）与 applies_to（双保留节点间但证据仅来自 sess-drop）
  assert.equal(
    upsertCrossProjectEdge(
      storeDir,
      {
        source: "node-shared-evidence",
        target: "node-only-drop",
        relation: "depends_on",
        projectRoot: repoA,
        evidence: [{ sessionId: "sess-keep", projectRoot: repoA, excerptHash: "edge-e1" }]
      },
      { authorizedProjects: [repoA, repoB], now: nowMs }
    ).ok,
    true
  );
  assert.equal(
    upsertCrossProjectEdge(
      storeDir,
      {
        source: "node-shared-evidence",
        target: "node-only-keep",
        relation: "applies_to",
        projectRoot: repoB,
        evidence: [{ sessionId: "sess-drop", projectRoot: repoB, excerptHash: "edge-e2" }]
      },
      { authorizedProjects: [repoA, repoB], now: nowMs }
    ).ok,
    true
  );

  // 遗忘前确保混合索引能搜到 node-only-drop
  assert.equal(index.search("NTFS junction").some((h) => h.id === "node-only-drop"), true);

  // 执行一键级联遗忘 sess-drop
  const forgetRes = forgetSession(storeDir, "sess-drop", { index, now: nowMs + 2000 });
  assert.equal(forgetRes.ok, true);
  assert.deepEqual(new Set(forgetRes.removedNodes), new Set(["node-only-drop", "node-drop-superseder"]));
  assert.equal(forgetRes.removedEdges.length, 3); // depends_on(node-only-drop) + supersedes(node-only-keep) + applies_to(evidence=sess-drop)
  assert.equal(forgetRes.updatedNodes.includes("node-shared-evidence"), true);
  assert.equal(forgetRes.updatedNodes.includes("node-only-keep"), true);

  // 验证持久化 JSON 图谱与混合检索索引 0 残留
  const afterGraph = readCrossProjectGraph(storeDir, { authorizedProjects: [repoA, repoB], now: nowMs + 2000 });
  assert.deepEqual(new Set(afterGraph.nodes.map((n) => n.id)), new Set(["node-shared-evidence", "node-only-keep"]));
  assert.equal(afterGraph.edges.length, 0);
  const restoredKeep = afterGraph.nodes.find((n) => n.id === "node-only-keep");
  assert.equal(restoredKeep.status, "active");
  assert.equal(restoredKeep.supersededBy, null);
  const prunedShared = afterGraph.nodes.find((n) => n.id === "node-shared-evidence");
  assert.deepEqual(prunedShared.evidence.map((e) => e.sessionId), ["sess-keep"]);

  // 检索端 0 残留验证（同时验证 direct index 与 searchCrossProjectMemory）
  assert.equal(index.search("NTFS junction").some((h) => h.id === "node-only-drop"), false);
  assert.equal(index.search("batch bots").some((h) => h.id === "node-drop-superseder"), false);
  const memSearchAfter = searchCrossProjectMemory(storeDir, "NTFS junction", { authorizedProjects: [repoA, repoB] });
  assert.equal(memSearchAfter.ok, true);
  assert.equal(memSearchAfter.results.some((r) => r.id === "node-only-drop"), false);

  // 验证 forgetEntity 删除实体及关联边
  assert.equal(
    upsertCrossProjectEdge(
      storeDir,
      {
        source: "node-shared-evidence",
        target: "node-only-keep",
        relation: "applies_to",
        projectRoot: repoB,
        evidence: [{ sessionId: "sess-keep", projectRoot: repoB, excerptHash: "edge-e3" }]
      },
      { authorizedProjects: [repoA, repoB], now: nowMs + 3000 }
    ).ok,
    true
  );
  const entityForget = forgetEntity(storeDir, "node-only-keep", { index, now: nowMs + 4000 });
  assert.equal(entityForget.ok, true);
  assert.deepEqual(entityForget.removedNodes, ["node-only-keep"]);
  assert.equal(entityForget.removedEdges.length, 1);
  assert.equal(index.hasDocument("node-only-keep"), false);

  const rawDisk = JSON.parse(fs.readFileSync(path.join(storeDir, CROSS_PROJECT_GRAPH_FILE), "utf8"));
  assert.deepEqual(rawDisk.nodes.map((n) => n.id), ["node-shared-evidence"]);
  assert.equal(rawDisk.edges.length, 0);
  } finally {
    index.close();
  }
});

test("cross-project regression: exact active match precedes stale supersession and computeDecayedConfidence honors entry.halfLifeDays", (t) => {
  const root = makeTempDir(t, "equaxis-m19-reg-");
  const storeDir = path.join(root, "store");
  const repoA = path.join(root, "repo-a");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });

  const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
  // 1) entry.halfLifeDays is honored when caller omits halfLifeDays option
  const shortHalfLife = computeDecayedConfidence(
    { confidence: 1, halfLifeDays: 5, observedAt: new Date(nowMs - 5 * DAY_MS).toISOString(), evidence: [] },
    nowMs
  );
  const longHalfLife = computeDecayedConfidence(
    { confidence: 1, halfLifeDays: 50, observedAt: new Date(nowMs - 5 * DAY_MS).toISOString(), evidence: [] },
    nowMs
  );
  assert.ok(Math.abs(shortHalfLife - 0.5) < 0.001, `expected ~0.5, got ${shortHalfLife}`);
  assert.ok(longHalfLife > 0.9, `expected >0.9, got ${longHalfLife}`);

  // 2) graph has [staleNode, activeExactMatch]; upserting content matching activeExactMatch must NOT supersede staleNode onto discarded candidate ID
  const graphPath = path.join(storeDir, CROSS_PROJECT_GRAPH_FILE);
  fs.writeFileSync(
    graphPath,
    JSON.stringify({
      version: 1,
      updatedAt: new Date(nowMs - DAY_MS).toISOString(),
      nodes: [
        {
          id: "stale-old",
          category: "architecture_constraint",
          topicKey: "cache-layer",
          title: "Cache Layer",
          content: "Use memcached everywhere.",
          projectRoot: repoA,
          tags: [],
          confidence: 0.5,
          decayedConfidence: 0.4,
          observedAt: new Date(nowMs - 20 * DAY_MS).toISOString(),
          updatedAt: new Date(nowMs - 20 * DAY_MS).toISOString(),
          status: "stale",
          supersededBy: null,
          supersededAt: null,
          evidence: [{ sessionId: "s1", projectRoot: repoA, excerptHash: "h1", observedAt: new Date(nowMs - 20 * DAY_MS).toISOString() }]
        },
        {
          id: "active-exact",
          category: "architecture_constraint",
          topicKey: "cache-layer",
          title: "Cache Layer",
          content: "Use Redis with prefix TTL.",
          projectRoot: repoA,
          tags: [],
          confidence: 0.85,
          decayedConfidence: 0.85,
          observedAt: new Date(nowMs - DAY_MS).toISOString(),
          updatedAt: new Date(nowMs - DAY_MS).toISOString(),
          status: "active",
          supersededBy: null,
          supersededAt: null,
          evidence: [{ sessionId: "s2", projectRoot: repoA, excerptHash: "h2", observedAt: new Date(nowMs - DAY_MS).toISOString() }]
        }
      ],
      edges: []
    }),
    "utf8"
  );

  const res = upsertCrossProjectNode(
    storeDir,
    {
      id: "discarded-candidate-id",
      category: "architecture_constraint",
      topicKey: "cache-layer",
      title: "Cache Layer",
      content: "Use Redis with prefix TTL.",
      projectRoot: repoA,
      evidence: [{ sessionId: "s3", projectRoot: repoA, excerptHash: "h3", observedAt: new Date(nowMs).toISOString() }]
    },
    { authorizedProjects: [repoA], now: nowMs }
  );
  assert.equal(res.ok, true);
  assert.equal(res.node.id, "active-exact");
  assert.equal(res.supersededCount, 0);

  const disk = JSON.parse(fs.readFileSync(graphPath, "utf8"));
  const staleAfter = disk.nodes.find((n) => n.id === "stale-old");
  assert.equal(staleAfter.status, "stale");
  assert.equal(staleAfter.supersededBy, null);
  assert.equal(disk.edges.length, 0);
  assert.equal(disk.nodes.some((n) => n.id === "discarded-candidate-id"), false);
});

test("cross-project hardening: hybridIndex revoked-evidence isolation, fresh time decay, forgetEntity index sync, supersession consistency, and concurrent writes", async (t) => {
  const root = makeTempDir(t, "equaxis-m19-hardening-");
  const storeDir = path.join(root, "store");
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const day0 = Date.UTC(2026, 10, 1, 0, 0, 0);
  const index = createHybridMemoryIndex({ dbPath: path.join(root, "hybrid.sqlite") });
  try {
    // 1) Node corroborated by repoA + repoB; later repoB is revoked from authorizedProjects.
    //    searchCrossProjectMemory with persistent hybridIndex must NOT leak repoB evidence AND must recompute decayedConfidence for day0 + 30d!
    const up = upsertCrossProjectNode(
      storeDir,
      {
        id: "multi-ev-node",
        category: "architecture_constraint",
        topicKey: "cache-isolation",
        title: "Cache Isolation Policy",
        content: "Separate cache namespaces per tenant workspace.",
        projectRoot: repoA,
        confidence: 0.8,
        evidence: [
          { sessionId: "s-a", projectRoot: repoA, excerptHash: "ha", observedAt: new Date(day0).toISOString() },
          { sessionId: "s-b-secret", projectRoot: repoB, excerptHash: "hb-secret", observedAt: new Date(day0).toISOString() }
        ]
      },
      { authorizedProjects: [repoA, repoB], halfLifeDays: 15, now: day0, hybridIndex: index }
    );
    assert.equal(up.ok, true);

    const day30 = day0 + 30 * DAY_MS;
    const searchAfterRevoke = searchCrossProjectMemory(storeDir, "cache namespaces tenant", {
      authorizedProjects: [repoA],
      halfLifeDays: 15,
      now: day30,
      hybridIndex: index
    });
    assert.equal(searchAfterRevoke.ok, true);
    assert.equal(searchAfterRevoke.results.length, 1);
    const hit = searchAfterRevoke.results[0];
    assert.deepEqual(
      hit.entry.evidence.map((e) => e.sessionId),
      ["s-a"],
      "revoked repoB evidence must be stripped even when searching through persistent hybridIndex"
    );
    // At day30 with halfLifeDays=15 (2 half-lives), 0.8 * 0.25 = 0.2 (single authorized source)
    assert.ok(
      hit.confidence <= 0.25,
      `expected fresh decayed confidence ~0.2 at day30, got stale ${hit.confidence}`
    );
    assert.ok(hit.entry.decayedConfidence <= 0.25);

    // 2) forgetEntity must upsert restored previously-superseded nodes into hybridIndex
    const nOld = upsertCrossProjectNode(
      storeDir,
      {
        id: "rule-v1",
        category: "team_preference",
        topicKey: "formatter",
        title: "Formatter v1",
        content: "Use biome formatting across workspace.",
        projectRoot: repoA,
        confidence: 0.8,
        evidence: [{ sessionId: "s1", projectRoot: repoA, excerptHash: "h1", observedAt: new Date(day0).toISOString() }]
      },
      { authorizedProjects: [repoA], now: day0, hybridIndex: index }
    );
    assert.equal(nOld.ok, true);
    const nNew = upsertCrossProjectNode(
      storeDir,
      {
        id: "rule-v2",
        category: "team_preference",
        topicKey: "formatter",
        title: "Formatter v2",
        content: "Use prettier formatting across workspace.",
        projectRoot: repoA,
        confidence: 0.9,
        evidence: [{ sessionId: "s2", projectRoot: repoA, excerptHash: "h2", observedAt: new Date(day0 + 1000).toISOString() }]
      },
      { authorizedProjects: [repoA], now: day0 + 1000, hybridIndex: index }
    );
    assert.equal(nNew.ok, true);
    const forgotV2 = forgetEntity(storeDir, "rule-v2", { hybridIndex: index, now: day0 + 2000 });
    assert.equal(forgotV2.ok, true);
    assert.deepEqual(forgotV2.updatedNodes, ["rule-v1"]);
    const directIdxHit = index.search("biome formatting").find((h) => h.id === "rule-v1");
    assert.ok(directIdxHit);
    assert.equal(directIdxHit.entry.status, "active", "forgetEntity must sync restored node status into hybridIndex");
    assert.equal(directIdxHit.entry.supersededBy, null);

    // 3) Supersession consistency:
    //    (a) Losing candidate must NOT supersede a later stale peer
    const supStore = path.join(root, "sup-store");
    fs.mkdirSync(supStore, { recursive: true });
    fs.writeFileSync(
      path.join(supStore, CROSS_PROJECT_GRAPH_FILE),
      JSON.stringify({
        version: 1,
        updatedAt: new Date(day0).toISOString(),
        nodes: [
          {
            id: "active-newest",
            category: "architecture_constraint",
            topicKey: "queue-policy",
            title: "Queue v3",
            content: "Use bounded priority queue.",
            projectRoot: repoA,
            tags: [],
            confidence: 0.9,
            decayedConfidence: 0.9,
            observedAt: new Date(day0 + 3 * DAY_MS).toISOString(),
            updatedAt: new Date(day0 + 3 * DAY_MS).toISOString(),
            status: "active",
            supersededBy: null,
            supersededAt: null,
            evidence: [{ sessionId: "s3", projectRoot: repoA, excerptHash: "h3", observedAt: new Date(day0 + 3 * DAY_MS).toISOString() }]
          },
          {
            id: "stale-oldest",
            category: "architecture_constraint",
            topicKey: "queue-policy",
            title: "Queue v1",
            content: "Use unbounded FIFO array.",
            projectRoot: repoA,
            tags: [],
            confidence: 0.4,
            decayedConfidence: 0.15,
            observedAt: new Date(day0).toISOString(),
            updatedAt: new Date(day0).toISOString(),
            status: "stale",
            supersededBy: null,
            supersededAt: null,
            evidence: [{ sessionId: "s1", projectRoot: repoA, excerptHash: "h1", observedAt: new Date(day0).toISOString() }]
          }
        ],
        edges: []
      }),
      "utf8"
    );
    const midRes = upsertCrossProjectNode(
      supStore,
      {
        id: "cand-mid",
        category: "architecture_constraint",
        topicKey: "queue-policy",
        title: "Queue v2",
        content: "Use fixed ring buffer.",
        projectRoot: repoA,
        confidence: 0.8,
        evidence: [{ sessionId: "s2", projectRoot: repoA, excerptHash: "h2", observedAt: new Date(day0 + DAY_MS).toISOString() }]
      },
      { authorizedProjects: [repoA], now: day0 + 4 * DAY_MS }
    );
    assert.equal(midRes.ok, true);
    const supDisk = JSON.parse(fs.readFileSync(path.join(supStore, CROSS_PROJECT_GRAPH_FILE), "utf8"));
    const candMid = supDisk.nodes.find((n) => n.id === "cand-mid");
    const staleOldest = supDisk.nodes.find((n) => n.id === "stale-oldest");
    assert.equal(candMid.status, "superseded");
    assert.equal(candMid.supersededBy, "active-newest");
    assert.notEqual(
      staleOldest.supersededBy,
      "cand-mid",
      "already-superseded candidate must never supersede another peer"
    );

    //    (b) Re-upserting a previously superseded node by its explicit ID must preserve single-active-winner invariant
    const reviveRes = upsertCrossProjectNode(
      supStore,
      {
        id: "cand-mid",
        category: "architecture_constraint",
        topicKey: "queue-policy",
        title: "Queue v2 revived",
        content: "Use fixed ring buffer with backpressure.",
        projectRoot: repoA,
        confidence: 0.95,
        evidence: [{ sessionId: "s4", projectRoot: repoA, excerptHash: "h4", observedAt: new Date(day0 + 5 * DAY_MS).toISOString() }]
      },
      { authorizedProjects: [repoA], now: day0 + 5 * DAY_MS }
    );
    assert.equal(reviveRes.ok, true);
    const supAfterRevive = JSON.parse(fs.readFileSync(path.join(supStore, CROSS_PROJECT_GRAPH_FILE), "utf8"));
    const activeNodes = supAfterRevive.nodes.filter((n) => n.topicKey === "queue-policy" && n.status === "active");
    assert.equal(activeNodes.length, 1, "at most 1 active node may exist per (category, topicKey) after byId update");
    assert.equal(activeNodes[0].id, "cand-mid");
    assert.equal(supAfterRevive.nodes.find((n) => n.id === "active-newest").status, "superseded");
    assert.equal(
      supAfterRevive.edges.some((e) => e.relation === "supersedes" && e.source === "active-newest" && e.target === "cand-mid"),
      false,
      "obsolete reverse supersedes edge must be removed when revived node becomes winner"
    );

    // 4) Multi-process concurrent upsertCrossProjectNode must not lose updates
    const concStore = path.join(root, "conc-store");
    const workerCode = [
      `import { upsertCrossProjectNode } from ${JSON.stringify(new URL("../packages/memory/cross-project-graph.mjs", import.meta.url).href)};`,
      `const storeDir = process.argv[2];`,
      `const repoA = process.argv[3];`,
      `const worker = process.argv[4];`,
      `for (let i = 0; i < 6; i += 1) {`,
      `  const res = upsertCrossProjectNode(storeDir, {`,
      `    id: "w" + worker + "-n" + i,`,
      `    category: "team_preference",`,
      `    topicKey: "topic-" + worker + "-" + i,`,
      `    title: "Title " + worker + "-" + i,`,
      `    content: "Body " + worker + "-" + i,`,
      `    projectRoot: repoA,`,
      `    evidence: [{ sessionId: "s-" + worker, projectRoot: repoA, excerptHash: "h-" + worker + "-" + i }]`,
      `  }, { authorizedProjects: [repoA] });`,
      `  if (!res.ok) throw new Error(JSON.stringify(res));`,
      `}`
    ].join("\n");
    const workerPath = path.join(root, "cp-worker.mjs");
    fs.writeFileSync(workerPath, workerCode, "utf8");
    const runWorker = (w) =>
      new Promise((resolve, reject) => {
        const child = spawnManaged(process.execPath, [workerPath, concStore, repoA, String(w)], {
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stderr = "";
        child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${w} failed (${code}): ${stderr}`))));
      });
    await Promise.all([runWorker(1), runWorker(2), runWorker(3)]);
    const concGraph = readCrossProjectGraph(concStore, { authorizedProjects: [repoA] });
    assert.equal(concGraph.ok, true);
    assert.equal(concGraph.nodes.length, 18, "all 18 concurrent cross-project writes must persist without clobbering");
  } finally {
    index.close();
  }
});

