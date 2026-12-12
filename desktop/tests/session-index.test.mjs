import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-session-index-build-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译目录失败时忽略
  }
});

async function compileModulesForTest() {
  await build({
    entryPoints: [
      path.join(desktopRoot, "src", "main", "session-index.ts"),
      path.join(desktopRoot, "src", "main", "projects-service.ts")
    ],
    outdir: tmpBuildDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });

  const sessionIndexMod = await import(
    pathToFileURL(path.join(tmpBuildDir, "session-index.mjs")).href
  );
  const projectsServiceMod = await import(
    pathToFileURL(path.join(tmpBuildDir, "projects-service.mjs")).href
  );
  return { sessionIndexMod, projectsServiceMod };
}

const { sessionIndexMod, projectsServiceMod } = await compileModulesForTest();
const { SessionIndexStore, loadNodeSqliteModule } = sessionIndexMod;
const {
  buildGlobalSessionEntries,
  deleteSessionFileSafe,
  enrichRegisteredProjectsFromIndex,
  getPiEncodedSessionDir,
  listGlobalSessionsFromIndex,
  queryIndexedGlobalSessions,
  reassignSessionFileSafe
} = projectsServiceMod;

function createTempFixture(t) {
  const tmpBase = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmpBase, "equaxis-sess-idx-"));
  const homeDir = path.join(root, "home");
  const sessionsRoot = path.join(homeDir, ".equaxis", "agent", "sessions");
  const projectA = path.join(root, "project-alpha");
  const projectB = path.join(root, "project-beta");
  const scratchDir = path.join(homeDir, ".equaxis", "scratch-sessions");
  const trackedStores = [];

  fs.mkdirSync(sessionsRoot, { recursive: true });
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });

  t.after(() => {
    for (let i = trackedStores.length - 1; i >= 0; i -= 1) {
      try {
        trackedStores[i].close();
      } catch {
        // 忽略关闭异常
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function track(store) {
    trackedStores.push(store);
    return store;
  }

  return { root, homeDir, sessionsRoot, projectA, projectB, scratchDir, track };
}

function writePiSessionJsonl(
  filePath,
  {
    id,
    cwd,
    createdAt = "2026-12-01T10:00:00.000Z",
    name,
    messages = [],
    compactions = [],
    bom = false,
    extraRawLines = []
  }
) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: createdAt,
      cwd
    })
  ];
  if (name !== undefined) {
    lines.push(
      JSON.stringify({
        type: "session_info",
        id: `${id}-info`,
        parentId: null,
        timestamp: createdAt,
        name
      })
    );
  }
  messages.forEach((msg, idx) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `${id}-m${idx}`,
        parentId: null,
        timestamp: msg.isoTimestamp ?? createdAt,
        message: {
          role: msg.role,
          content:
            typeof msg.content === "string"
              ? [{ type: "text", text: msg.content }]
              : msg.content,
          timestamp: msg.timestamp ?? Date.parse(createdAt) + (idx + 1) * 1000
        }
      })
    );
  });
  compactions.forEach((summary, idx) => {
    lines.push(
      JSON.stringify({
        type: "compaction",
        id: `${id}-c${idx}`,
        parentId: null,
        timestamp: createdAt,
        summary,
        firstKeptEntryId: `${id}-m0`,
        tokensBefore: 1200
      })
    );
  });
  for (const raw of extraRawLines) {
    lines.push(raw);
  }

  const body = `${lines.join("\n")}\n`;
  fs.writeFileSync(filePath, bom ? `\uFEFF${body}` : body, "utf8");
}

function stripMtime(record) {
  const { mtimeMs: _mtimeMs, ...rest } = record;
  return rest;
}

test("node:sqlite 与强制 JSON 降级后端结果完全一致，并支持持久化恢复与异常降级", (t) => {
  const sqliteMod = loadNodeSqliteModule();
  assert.ok(sqliteMod && typeof sqliteMod.DatabaseSync === "function");

  const fx = createTempFixture(t);
  const dirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  const dirB = getPiEncodedSessionDir(fx.projectB, fx.homeDir);

  const fileA = path.join(dirA, "sess-alpha.jsonl");
  const fileB = path.join(dirB, "sess-beta.jsonl");

  writePiSessionJsonl(fileA, {
    id: "sess-alpha-01",
    cwd: fx.projectA,
    createdAt: "2026-12-01T08:00:00.000Z",
    name: "Alpha Architecture",
    messages: [
      { role: "user", content: "Design the SQLite cache layer", timestamp: 1_764_576_010_000 },
      {
        role: "assistant",
        content: "We will use WAL mode and atomic JSON fallback.",
        timestamp: 1_764_576_020_000
      }
    ]
  });

  writePiSessionJsonl(fileB, {
    id: "sess-beta-02",
    cwd: fx.projectB,
    createdAt: "2026-12-02T09:00:00.000Z",
    messages: [
      { role: "user", content: "Inspect shadow git checkpoint performance", timestamp: 1_764_662_410_000 }
    ]
  });

  const sqliteDbPath = path.join(fx.root, "idx-sqlite.sqlite");
  const jsonPath = path.join(fx.root, "idx-fallback.json");

  const sqliteStore = fx.track(
    new SessionIndexStore({
      dbPath: sqliteDbPath,
      sessionsRootDir: fx.sessionsRoot
    })
  );

  const jsonStore = fx.track(
    new SessionIndexStore({
      dbPath: path.join(fx.root, "unused.sqlite"),
      jsonFallbackPath: jsonPath,
      sessionsRootDir: fx.sessionsRoot,
      forceJsonFallback: true
    })
  );

  assert.equal(sqliteStore.backend, "sqlite");
  assert.equal(jsonStore.backend, "json");

  const sqliteSync = sqliteStore.syncAllSessions();
  const jsonSync = jsonStore.syncAllSessions();
  assert.equal(sqliteSync.parsed, 2);
  assert.equal(jsonSync.parsed, 2);
  assert.equal(fs.existsSync(sqliteDbPath), true);
  assert.equal(fs.existsSync(jsonPath), true);

  const sqliteList = sqliteStore.listIndexedSessions();
  const jsonList = jsonStore.listIndexedSessions();
  assert.deepEqual(sqliteList.map(stripMtime), jsonList.map(stripMtime));
  assert.equal(sqliteList[0].id, "sess-beta-02");
  assert.equal(sqliteList[1].id, "sess-alpha-01");
  assert.equal(sqliteList[1].messageCount, 2);
  assert.equal(sqliteList[1].name, "Alpha Architecture");
  assert.equal(sqliteList[0].name, "Inspect shadow git checkpoint performance");

  const sqliteSearch = sqliteStore.searchIndexedSessions({ query: "fallback wal" });
  const jsonSearch = jsonStore.searchIndexedSessions({ query: "fallback wal" });
  assert.deepEqual(sqliteSearch.map(stripMtime), jsonSearch.map(stripMtime));
  assert.equal(sqliteSearch.length, 1);
  assert.equal(sqliteSearch[0].id, "sess-alpha-01");

  // 关闭后重新打开，验证 SQLite 与 JSON 均无需重扫即可直接读取持久化索引
  sqliteStore.close();
  jsonStore.close();

  const sqliteReopened = fx.track(
    new SessionIndexStore({
      dbPath: sqliteDbPath,
      sessionsRootDir: fx.sessionsRoot
    })
  );
  const jsonReopened = fx.track(
    new SessionIndexStore({
      jsonFallbackPath: jsonPath,
      sessionsRootDir: fx.sessionsRoot,
      forceJsonFallback: true
    })
  );

  assert.equal(sqliteReopened.count(), 2);
  assert.equal(jsonReopened.count(), 2);
  assert.deepEqual(
    sqliteReopened.listIndexedSessions().map(stripMtime),
    jsonReopened.listIndexedSessions().map(stripMtime)
  );

  // 模拟无 node:sqlite 环境（sqliteLoader 返回 null）
  const unavailableStore = fx.track(
    new SessionIndexStore({
      jsonFallbackPath: path.join(fx.root, "unavailable.json"),
      sessionsRootDir: fx.sessionsRoot,
      sqliteLoader: () => null
    })
  );
  assert.equal(unavailableStore.backend, "json");
  assert.equal(unavailableStore.syncAllSessions().parsed, 2);

  // 模拟磁盘 SQLite 文件损坏 -> 自动无感降级到 JSON，绝不崩溃
  const corruptDbPath = path.join(fx.root, "corrupt.sqlite");
  fs.writeFileSync(corruptDbPath, "not-a-valid-sqlite-header", "utf8");
  const corruptFallbackStore = fx.track(
    new SessionIndexStore({
      dbPath: corruptDbPath,
      jsonFallbackPath: path.join(fx.root, "corrupt-fallback.json"),
      sessionsRootDir: fx.sessionsRoot
    })
  );
  assert.equal(corruptFallbackStore.backend, "json");
  assert.equal(corruptFallbackStore.syncAllSessions().parsed, 2);
});

test("增量同步命中缓存跳过解析、变更重解析、并自动剔除已删除文件", (t) => {
  for (const forceJsonFallback of [false, true]) {
    const fx = createTempFixture(t);
    const dirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
    const dirB = getPiEncodedSessionDir(fx.projectB, fx.homeDir);

    const file1 = path.join(dirA, "s1.jsonl");
    const file2 = path.join(dirA, "s2.jsonl");
    const file3 = path.join(dirB, "s3.jsonl");

    writePiSessionJsonl(file1, {
      id: "s1",
      cwd: fx.projectA,
      createdAt: "2026-12-01T01:00:00.000Z",
      messages: [{ role: "user", content: "Initial prompt one", timestamp: 1_764_550_001_000 }]
    });
    writePiSessionJsonl(file2, {
      id: "s2",
      cwd: fx.projectA,
      createdAt: "2026-12-01T02:00:00.000Z",
      messages: [{ role: "user", content: "Initial prompt two", timestamp: 1_764_550_002_000 }]
    });
    writePiSessionJsonl(file3, {
      id: "s3",
      cwd: fx.projectB,
      createdAt: "2026-12-01T03:00:00.000Z",
      messages: [{ role: "user", content: "Project B prompt", timestamp: 1_764_550_003_000 }]
    });

    const store = fx.track(
      new SessionIndexStore({
        dbPath: path.join(fx.root, `inc-${forceJsonFallback ? "json" : "sqlite"}.sqlite`),
        jsonFallbackPath: path.join(fx.root, "inc-fallback.json"),
        sessionsRootDir: fx.sessionsRoot,
        forceJsonFallback
      })
    );

    // 首次同步 dirA：应解析 s1 和 s2
    const syncDir1 = store.syncSessionDirectory(dirA);
    assert.equal(syncDir1.scanned, 2);
    assert.equal(syncDir1.parsed, 2);
    assert.equal(syncDir1.cachedHits, 0);
    assert.equal(syncDir1.removed, 0);

    // 同步全量：s1/s2 命中缓存，仅解析 s3
    const syncAll1 = store.syncAllSessions();
    assert.equal(syncAll1.scanned, 3);
    assert.equal(syncAll1.parsed, 1);
    assert.equal(syncAll1.cachedHits, 2);

    // 再次同步全量：全部命中缓存，零解析
    const syncAll2 = store.syncAllSessions();
    assert.equal(syncAll2.scanned, 3);
    assert.equal(syncAll2.parsed, 0);
    assert.equal(syncAll2.cachedHits, 3);
    assert.equal(syncAll2.removed, 0);

    // 修改 file1（新增消息 + session_info 改名），验证仅 file1 重新解析
    fs.appendFileSync(
      file1,
      `${JSON.stringify({
        type: "message",
        id: "s1-m1",
        parentId: null,
        timestamp: "2026-12-01T04:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Followup keyword telemetry" }],
          timestamp: 1_764_560_000_000
        }
      })}\n${JSON.stringify({
        type: "session_info",
        id: "s1-rename",
        parentId: null,
        timestamp: "2026-12-01T04:01:00.000Z",
        name: "Renamed S1"
      })}\n`,
      "utf8"
    );

    const syncDir2 = store.syncSessionDirectory(dirA);
    assert.equal(syncDir2.scanned, 2);
    assert.equal(syncDir2.parsed, 1);
    assert.equal(syncDir2.cachedHits, 1);
    assert.equal(syncDir2.removed, 0);

    const updatedS1 = store.getByPath(file1);
    assert.ok(updatedS1);
    assert.equal(updatedS1.name, "Renamed S1");
    assert.equal(updatedS1.messageCount, 2);
    assert.match(updatedS1.searchText, /telemetry/);

    // 删除 dirA 下的 file2，syncSessionDirectory(dirA) 应只清理 file2，保留 dirB 的 file3
    fs.unlinkSync(file2);
    const syncDir3 = store.syncSessionDirectory(dirA);
    assert.equal(syncDir3.scanned, 1);
    assert.equal(syncDir3.cachedHits, 1);
    assert.equal(syncDir3.removed, 1);
    assert.equal(store.getByPath(file2), undefined);
    assert.ok(store.getByPath(file3));
    assert.equal(store.count(), 2);

    // 删除 file3 后执行 syncAllSessions，应清理 file3
    fs.unlinkSync(file3);
    const syncAll3 = store.syncAllSessions();
    assert.equal(syncAll3.removed, 1);
    assert.equal(store.count(), 1);
  }
});

test("跨会话摘要检索支持 cwd/limit/多关键词与 searchText 长度上限裁剪", (t) => {
  const fx = createTempFixture(t);
  const dirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  const dirB = getPiEncodedSessionDir(fx.projectB, fx.homeDir);

  const longBody = Array.from({ length: 80 }, (_, idx) => `chunk-${idx}-overflow-text`).join(" ");
  writePiSessionJsonl(path.join(dirA, "big.jsonl"), {
    id: "big-sess",
    cwd: fx.projectA,
    createdAt: "2026-12-01T10:00:00.000Z",
    name: "Big Transcript",
    messages: [
      { role: "user", content: "Analyze memory leak in store", timestamp: 1_764_600_001_000 },
      { role: "assistant", content: longBody, timestamp: 1_764_600_002_000 }
    ],
    compactions: ["Compacted summary mentions eviction policy"]
  });

  writePiSessionJsonl(path.join(dirA, "small-a.jsonl"), {
    id: "small-a",
    cwd: fx.projectA,
    createdAt: "2026-12-02T10:00:00.000Z",
    messages: [
      { role: "user", content: "Fix RPC schema registry", timestamp: 1_764_700_001_000 },
      { role: "assistant", content: "Updated protocol and preload bindings.", timestamp: 1_764_700_002_000 }
    ]
  });

  writePiSessionJsonl(path.join(dirB, "small-b.jsonl"), {
    id: "small-b",
    cwd: fx.projectB,
    createdAt: "2026-12-03T10:00:00.000Z",
    messages: [
      { role: "user", content: "Configure RPC retry and timeout", timestamp: 1_764_800_001_000 }
    ]
  });

  const store = fx.track(
    new SessionIndexStore({
      dbPath: path.join(fx.root, "search.sqlite"),
      sessionsRootDir: fx.sessionsRoot,
      maxSearchTextLength: 512,
      maxFirstMessageLength: 120
    })
  );

  store.syncAllSessions();
  const bigRecord = store.getByPath(path.join(dirA, "big.jsonl"));
  assert.ok(bigRecord);
  assert.ok(bigRecord.searchText.length <= 512);
  assert.equal(bigRecord.messageCount, 2);

  // 全局搜索多关键词
  const rpcAll = store.searchIndexedSessions({ query: "RPC" });
  assert.equal(rpcAll.length, 2);
  assert.equal(rpcAll[0].id, "small-b");

  // 验证 SQL LIKE 特殊字符 (% 与 _) 转义及中文多关键词在 sqlite / json 双后端一致
  writePiSessionJsonl(path.join(dirA, "special-chars.jsonl"), {
    id: "special-chars",
    cwd: fx.projectA,
    createdAt: "2026-12-04T10:00:00.000Z",
    messages: [
      {
        role: "user",
        content: "排查 100% 匹配与 foo_bar_idx 变量问题",
        timestamp: 1_764_900_001_000
      }
    ]
  });
  store.syncAllSessions();
  const specialHits = store.searchIndexedSessions({ query: "100% foo_bar_idx" });
  assert.equal(specialHits.length, 1);
  assert.equal(specialHits[0].id, "special-chars");
  const missSpecial = store.searchIndexedSessions({ query: "100x fooZbar_idx" });
  assert.equal(missSpecial.length, 0);

  // 按 cwd + query 过滤
  const rpcProjectA = store.searchIndexedSessions({
    query: "preload bindings",
    cwd: fx.projectA
  });
  assert.equal(rpcProjectA.length, 1);
  assert.equal(rpcProjectA[0].id, "small-a");

  // limit 截断生效
  const limited = store.listIndexedSessions({ limit: 2 });
  assert.equal(limited.length, 2);
  assert.equal(limited[0].id, "special-chars");
  assert.equal(limited[1].id, "small-b");
});

test("损坏 JSONL 行、空行、BOM、非法时间戳、非会话文件与损坏 JSON 索引均容错不崩溃", (t) => {
  const fx = createTempFixture(t);
  const dirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  fs.mkdirSync(dirA, { recursive: true });

  // 1. 合法 header + BOM + 空行 + 损坏 JSON + 非法巨大时间戳 + 合法消息
  const tolerantFile = path.join(dirA, "tolerant.jsonl");
  writePiSessionJsonl(tolerantFile, {
    id: "tolerant-id",
    cwd: fx.projectA,
    createdAt: "not-a-valid-date",
    bom: true,
    messages: [
      {
        role: "user",
        content: "Valid message surviving corruption",
        timestamp: 1e20
      }
    ],
    extraRawLines: [
      "",
      "   ",
      "{corrupted json line without closing brace",
      "12345",
      "null",
      "[1, 2, 3]",
      JSON.stringify({
        type: "message",
        id: "ok-after-bad",
        parentId: null,
        timestamp: "2026-12-03T12:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Recovered assistant reply" }],
          timestamp: 1_764_763_200_000
        }
      })
    ]
  });

  // 2. 空文件 & 非 session 文件
  fs.writeFileSync(path.join(dirA, "empty.jsonl"), "", "utf8");
  fs.writeFileSync(
    path.join(dirA, "not-session.jsonl"),
    `${JSON.stringify({ type: "other", id: "bad" })}\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(dirA, "all-garbage.jsonl"), "{{bad\n[[bad\n", "utf8");

  // 3. symlink 会话文件应被安全跳过（无权限创建 symlink 时优雅跳过）
  const outsideFile = path.join(fx.root, "outside-secret.jsonl");
  writePiSessionJsonl(outsideFile, {
    id: "outside-secret",
    cwd: fx.projectA,
    messages: [{ role: "user", content: "secret outside", timestamp: 1_764_763_300_000 }]
  });
  const symFile = path.join(dirA, "symlinked.jsonl");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, symFile);
    symlinkCreated = true;
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") {
      throw err;
    }
  }

  // 4. 损坏的持久化 JSON 索引文件
  const brokenJsonIdxPath = path.join(fx.root, "broken-index.json");
  fs.writeFileSync(brokenJsonIdxPath, "{ broken json", "utf8");

  const store = fx.track(
    new SessionIndexStore({
      jsonFallbackPath: brokenJsonIdxPath,
      sessionsRootDir: fx.sessionsRoot,
      forceJsonFallback: true
    })
  );

  const syncRes = store.syncAllSessions();
  assert.equal(syncRes.parsed, 1);
  assert.equal(syncRes.skipped, 3);
  if (symlinkCreated) {
    assert.equal(store.getByPath(symFile), undefined);
  }

  const list = store.listIndexedSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "tolerant-id");
  assert.equal(list[0].firstMessage, "Valid message surviving corruption");
  assert.equal(list[0].messageCount, 2);
  assert.match(list[0].searchText, /Recovered assistant reply/);
});

test("resolveCachedGitBranch 支持并发单飞去重、15s TTL 过期刷新及真实 Git 仓库探测", async (t) => {
  const fx = createTempFixture(t);
  let nowMs = 1_000_000;
  let callCount = 0;
  let currentBranch = "feat/session-sqlite-index";

  const store = fx.track(
    new SessionIndexStore({
      dbPath: ":memory:",
      gitBranchTtlMs: 15_000,
      now: () => nowMs,
      gitBranchResolver: async (cwd) => {
        callCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (cwd.includes("non-git")) return undefined;
        return currentBranch;
      }
    })
  );

  // 并发 8 次请求同一目录（含末尾斜杠差异），应只触发 1 次 resolver
  const concurrent = await Promise.all([
    store.resolveCachedGitBranch(fx.projectA),
    store.resolveCachedGitBranch(`${fx.projectA}${path.sep}`),
    store.resolveCachedGitBranch(fx.projectA),
    store.resolveCachedGitBranch(fx.projectA),
    store.resolveCachedGitBranch(fx.projectA),
    store.resolveCachedGitBranch(fx.projectA),
    store.resolveCachedGitBranch(fx.projectA),
    store.resolveCachedGitBranch(fx.projectA)
  ]);
  assert.equal(callCount, 1);
  assert.ok(concurrent.every((b) => b === "feat/session-sqlite-index"));

  // TTL 内再次读取命中缓存，不触发 resolver
  nowMs += 14_999;
  currentBranch = "main";
  const cachedHit = await store.resolveCachedGitBranch(fx.projectA);
  assert.equal(cachedHit, "feat/session-sqlite-index");
  assert.equal(callCount, 1);

  // 超过 15s TTL 后刷新分支
  nowMs += 1;
  const refreshed = await store.resolveCachedGitBranch(fx.projectA);
  assert.equal(refreshed, "main");
  assert.equal(callCount, 2);

  // 非 Git 目录返回的 undefined 也应被 TTL 缓存
  const nonGitDir = path.join(fx.root, "non-git");
  assert.equal(await store.resolveCachedGitBranch(nonGitDir), undefined);
  assert.equal(await store.resolveCachedGitBranch(nonGitDir), undefined);
  assert.equal(callCount, 3);

  // 真实临时 Git 仓库分支探测与 detached HEAD 边界测试（避免依赖外部 CI checkout 状态）
  const tempGitRepo = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-git-branch-probe-"));
  t.after(() => {
    fs.rmSync(tempGitRepo, { recursive: true, force: true });
  });
  execFileSync("git", ["init"], { cwd: tempGitRepo, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@equaxis.local"], {
    cwd: tempGitRepo,
    windowsHide: true,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], {
    cwd: tempGitRepo,
    windowsHide: true,
    stdio: "ignore"
  });
  execFileSync("git", ["checkout", "-b", "main"], {
    cwd: tempGitRepo,
    windowsHide: true,
    stdio: "ignore"
  });
  fs.writeFileSync(path.join(tempGitRepo, "README.md"), "# temp repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], {
    cwd: tempGitRepo,
    windowsHide: true,
    stdio: "ignore"
  });
  execFileSync("git", ["commit", "-m", "chore: init"], {
    cwd: tempGitRepo,
    windowsHide: true,
    stdio: "ignore"
  });

  const realStore = fx.track(new SessionIndexStore({ dbPath: ":memory:" }));
  const detectedBranch = await realStore.resolveCachedGitBranch(tempGitRepo);
  assert.equal(detectedBranch, "main");

  // 切到 detached HEAD 并清缓存，验证安全返回 undefined 而非 "HEAD"
  execFileSync("git", ["checkout", "--detach", "HEAD"], {
    cwd: tempGitRepo,
    windowsHide: true,
    stdio: "ignore"
  });
  realStore.clearGitBranchCache(tempGitRepo);
  const detachedBranch = await realStore.resolveCachedGitBranch(tempGitRepo);
  assert.equal(detachedBranch, undefined);
});

test("projects-service 集成：buildGlobalSessionEntries、queryIndexedGlobalSessions 与文件生命周期同步", async (t) => {
  const fx = createTempFixture(t);
  const dirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  const dirScratch = getPiEncodedSessionDir(fx.scratchDir, fx.homeDir);
  const goneProject = path.join(fx.root, "gone-project");
  const dirGone = getPiEncodedSessionDir(goneProject, fx.homeDir);

  const fileA = path.join(dirA, "proj-a.jsonl");
  const fileScratch = path.join(dirScratch, "scratch.jsonl");
  const fileGone = path.join(dirGone, "gone.jsonl");

  writePiSessionJsonl(fileA, {
    id: "sess-a",
    cwd: fx.projectA,
    createdAt: "2026-12-01T10:00:00.000Z",
    messages: [
      { role: "user", content: "Refactor store slices", timestamp: 1_764_600_001_000 },
      {
        role: "assistant",
        content: "Implemented retention policy with LRU eviction token deepcheck-needle.",
        timestamp: 1_764_600_002_000
      }
    ]
  });

  writePiSessionJsonl(fileScratch, {
    id: "sess-scratch",
    cwd: fx.scratchDir,
    createdAt: "2026-12-02T10:00:00.000Z",
    messages: [
      { role: "user", content: "Quick scratch note", timestamp: 1_764_700_001_000 }
    ]
  });

  writePiSessionJsonl(fileGone, {
    id: "sess-gone",
    cwd: goneProject,
    createdAt: "2026-12-03T10:00:00.000Z",
    messages: [
      { role: "user", content: "Orphaned workspace session", timestamp: 1_764_800_001_000 }
    ]
  });

  const store = fx.track(
    new SessionIndexStore({
      dbPath: path.join(fx.root, "proj-integration.sqlite"),
      sessionsRootDir: fx.sessionsRoot,
      gitBranchResolver: async () => "feat/session-sqlite-index"
    })
  );

  const registeredProjects = [
    {
      id: "proj-alpha-id",
      name: "Alpha Core",
      path: fx.projectA,
      pinned: true,
      lastOpenedAt: 100,
      addedAt: 50
    }
  ];

  const sessionMeta = {
    "sess-a": { pinned: true, customName: "Sprint Memory Fix" },
    "sess-scratch": { archived: true }
  };

  // 1. 直接通过 queryIndexedGlobalSessions 进行全文检索（命中正文 deepcheck-needle）
  const deepHits = queryIndexedGlobalSessions({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    query: "deepcheck-needle",
    sessionsRootDir: fx.sessionsRoot
  });
  assert.equal(deepHits.length, 1);
  assert.equal(deepHits[0].id, "sess-a");
  assert.equal(deepHits[0].name, "Sprint Memory Fix");
  assert.equal(deepHits[0].registeredProjectName, "Alpha Core");
  assert.equal(deepHits[0].isUnassigned, false);
  assert.ok(deepHits[0].fileSizeBytes > 0);

  // 2. 跨字段搜索（项目名 + 正文关键词）
  const crossHits = queryIndexedGlobalSessions({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    query: "Alpha LRU",
    sync: false
  });
  assert.equal(crossHits.length, 1);
  assert.equal(crossHits[0].id, "sess-a");

  // 3. filter = unassigned / archived 验证
  const unassigned = queryIndexedGlobalSessions({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    filter: "unassigned",
    sync: false
  });
  assert.deepEqual(
    unassigned.map((s) => s.id).sort(),
    ["sess-gone", "sess-scratch"]
  );

  const archived = queryIndexedGlobalSessions({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    filter: "archived",
    sync: false
  });
  assert.deepEqual(archived.map((s) => s.id), ["sess-scratch"]);

  // 4. listGlobalSessionsFromIndex 解析并缓存 Git 分支
  const withBranches = await listGlobalSessionsFromIndex({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    sync: false
  });
  const entryA = withBranches.find((e) => e.id === "sess-a");
  assert.ok(entryA);
  assert.equal(entryA.branch, "feat/session-sqlite-index");

  // 5. enrichRegisteredProjectsFromIndex 统计会话数
  const enrichedProjects = enrichRegisteredProjectsFromIndex(registeredProjects, store, {
    sync: false
  });
  assert.equal(enrichedProjects[0].sessionCount, 1);

  // 6. buildGlobalSessionEntries 兼容旧调用并支持索引富化占位名称与 query
  const built = buildGlobalSessionEntries({
    sessions: [
      {
        id: "sess-a",
        path: fileA,
        cwd: fx.projectA,
        name: "Session sess-a",
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:02.000Z",
        messageCount: 0,
        firstMessage: "",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    registeredProjects,
    sessionMeta: {},
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    query: "eviction"
  });
  assert.equal(built.length, 1);
  assert.equal(built[0].name, "Refactor store slices");
  assert.equal(built[0].firstMessage, "Refactor store slices");
  assert.equal(built[0].messageCount, 2);

  // 7. sync=false 不重读磁盘；sync=true 增量感知追加内容
  fs.appendFileSync(
    fileA,
    `${JSON.stringify({
      type: "message",
      id: "sess-a-m3",
      parentId: null,
      timestamp: "2026-12-04T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Freshly appended token late-sync-marker" }],
        timestamp: 1_764_950_000_000
      }
    })}\n`,
    "utf8"
  );
  const beforeSyncHits = queryIndexedGlobalSessions({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    query: "late-sync-marker",
    sync: false
  });
  assert.equal(beforeSyncHits.length, 0);

  const afterSyncHits = queryIndexedGlobalSessions({
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: fx.scratchDir,
    sessionIndex: store,
    query: "late-sync-marker",
    sessionsRootDir: fx.sessionsRoot,
    sync: true
  });
  assert.equal(afterSyncHits.length, 1);

  // 8. 不传 sessionIndex 时，buildGlobalSessionEntries 自动打开临时索引并在返回前关闭句柄（不锁 Windows 目录）
  const autoBuilt = buildGlobalSessionEntries({
    sessions: [
      {
        id: "sess-a",
        path: fileA,
        cwd: fx.projectA,
        name: "Session sess-a",
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:02.000Z",
        messageCount: 0,
        firstMessage: "",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    registeredProjects,
    sessionMeta: {},
    scratchSessionsDir: fx.scratchDir,
    query: "late-sync-marker"
  });
  assert.equal(autoBuilt.length, 1);
  assert.equal(autoBuilt[0].messageCount, 3);

  // 9. reassignSessionFileSafe 与 deleteSessionFileSafe 联动更新索引
  const reassigned = reassignSessionFileSafe({
    sessionPath: fileScratch,
    targetCwd: fx.projectB,
    piAgentHomeDir: fx.homeDir,
    sessionIndex: store
  });
  assert.equal(store.getByPath(fileScratch), undefined);
  assert.equal(store.getByPath(reassigned.newPath)?.cwd, fx.projectB);

  deleteSessionFileSafe(fileGone, fx.homeDir, store);
  assert.equal(store.getByPath(fileGone), undefined);
});

test("FTS5 检索对 NUL 控制符、畸形语法安全降级不崩溃，且按相关性排序不被 rowid DESC 提前截断", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-fts-safety-"));
  const store = new SessionIndexStore({ dbPath: path.join(root, "fts-safety.sqlite") });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
  });

  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  const rows = [];
  // 先写入一条标题精确匹配的早期 rowid 记录，再写入 220 条仅在正文末端包含目标词的新 rowid 记录
  rows.push({
    id: "sess-title-match",
    path: path.join(root, "p", "sess-title.jsonl"),
    cwd: path.join(root, "p"),
    name: "magpie_target_token 标题直接命中",
    firstMessage: "排查 magpie_target_token 排序",
    messageCount: 2,
    createdAt: new Date(baseMs).toISOString(),
    modifiedAt: new Date(baseMs + 500_000).toISOString(),
    fileSizeBytes: 512,
    mtimeMs: baseMs + 500_000,
    searchText: "magpie_target_token 标题直接命中"
  });
  for (let i = 0; i < 220; i += 1) {
    const ts = new Date(baseMs + i * 1000).toISOString();
    rows.push({
      id: `sess-noise-${i}`,
      path: path.join(root, "p", `noise-${i}.jsonl`),
      cwd: path.join(root, "p"),
      name: `普通任务 ${i}`,
      firstMessage: `日常巡检 ${i}`,
      messageCount: 1,
      createdAt: ts,
      modifiedAt: ts,
      fileSizeBytes: 256,
      mtimeMs: baseMs + i * 1000,
      searchText: `正文填充词 magpie_target_token 编号 ${i}`
    });
  }
  store.upsertRecordsBatch(rows);

  const ranked = store.searchIndexedSessions({ query: "magpie_target_token", limit: 10 });
  assert.ok(ranked.length > 0);
  assert.equal(ranked[0].id, "sess-title-match");

  assert.deepEqual(store.searchIndexedSessions({ query: "hello\u0000world" }), []);
  assert.deepEqual(store.searchIndexedSessions({ query: 'unmatched"quote\u0000' }), []);
  assert.deepEqual(store.searchIndexedSessions({ query: "NEAR(a b" }), []);
});
