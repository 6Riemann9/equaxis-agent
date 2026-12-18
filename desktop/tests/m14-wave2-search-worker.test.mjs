import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m14-w2-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试进程退出后最佳努力清理临时 esbuild 编译缓存
  }
});

let compiledPromise = null;

async function loadWave2Modules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const nodeOutDir = path.join(cacheDir, "node");
      const webOutFile = path.join(cacheDir, "renderer-w2.mjs");
      fs.mkdirSync(nodeOutDir, { recursive: true });

      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") {
              return { path: "zustand", external: true };
            }
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") {
                  return (inner) => create(inner);
                }
                return realCreate((set, get, api) => {
                  api.getInitialState = () => api.getState();
                  return fn(set, get, api);
                });
              };
            `,
            loader: "js"
          }));
        }
      };

      const xtermStubPlugin = {
        name: "xterm-ssr-stub",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^@xterm\// }, (args) => ({
            path: args.path,
            namespace: "xterm-ssr-stub"
          }));
          buildApi.onLoad({ filter: /.*/, namespace: "xterm-ssr-stub" }, () => ({
            contents: "export class Terminal {} export class FitAddon {} export class WebglAddon {} export class SearchAddon {} export class WebLinksAddon {}",
            loader: "js"
          }));
        }
      };

      const [nodeRes, webRes] = await Promise.all([
        build({
          entryPoints: {
            "desktop-runtime": path.join(desktopRoot, "src", "main", "desktop-runtime.ts"),
            "session-index": path.join(desktopRoot, "src", "main", "session-index.ts"),
            "session-index-service": path.join(desktopRoot, "src", "main", "session-index-service.ts"),
            "session-index-worker": path.join(desktopRoot, "src", "main", "session-index-worker.ts")
          },
          outdir: nodeOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "@earendil-works/*", "ws", "fsevents"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { CommandPalette } from "./src/renderer/components/CommandPalette.tsx";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: webOutFile,
          bundle: true,
          splitting: false,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: [
            "react",
            "react/*",
            "react-dom",
            "react-dom/*",
            "lucide-react",
            "zustand",
            "zustand/*",
            "react-markdown",
            "remark-gfm",
            "shiki",
            "@tanstack/react-virtual"
          ],
          loader: { ".css": "empty" },
          plugins: [zustandWrapperPlugin, xtermStubPlugin],
          logLevel: "silent"
        })
      ]);

      assert.equal(nodeRes.errors.length, 0);
      assert.equal(webRes.errors.length, 0);

      const [runtimeMod, indexMod, serviceMod, webMod] = await Promise.all([
        import(pathToFileURL(path.join(nodeOutDir, "desktop-runtime.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "session-index.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "session-index-service.mjs")).href),
        import(pathToFileURL(webOutFile).href)
      ]);

      return {
        nodeOutDir,
        workerScriptPath: path.join(nodeOutDir, "session-index-worker.mjs"),
        DesktopRuntime: runtimeMod.DesktopRuntime,
        SessionIndexStore: indexMod.SessionIndexStore,
        SessionIndexService: serviceMod.SessionIndexService,
        CommandPalette: webMod.CommandPalette,
        useDesktopStore: webMod.useDesktopStore
      };
    })();
  }
  return await compiledPromise;
}

function encodePiProjectDirName(cwd) {
  return `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function writeSessionJsonl(filePath, { id, cwd, createdAt, name, messages }) {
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
  if (name) {
    lines.push(JSON.stringify({ type: "session_info", id: `${id}-info`, timestamp: createdAt, name }));
  }
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    lines.push(
      JSON.stringify({
        type: "message",
        id: `${id}-m-${i}`,
        timestamp: m.timestamp ?? createdAt,
        message: {
          role: m.role ?? "user",
          content: [{ type: "text", text: m.text }],
          timestamp: Date.parse(m.timestamp ?? createdAt) || Date.now()
        }
      })
    );
  }
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

test("M14-1 DesktopRuntime reuses single DatabaseSync across 20 sessionsListAll calls and searches >4KB body via sessionsSearch RPC", async (t) => {
  const { DesktopRuntime } = await loadWave2Modules();
  const realSqlite = require("node:sqlite");

  const tmpBase = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmpBase, "equaxis-m14-w2-rpc-"));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(homeDir, ".pi", "agent");
  const projectA = path.join(root, "proj-a");
  const projectB = path.join(root, "proj-b");
  const equaxisDir = path.join(homeDir, ".equaxis");
  fs.mkdirSync(path.join(agentDir, "sessions"), { recursive: true });
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  fs.mkdirSync(equaxisDir, { recursive: true });

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  let sqliteConstructCount = 0;
  class CountingDatabaseSync extends realSqlite.DatabaseSync {
    constructor(...args) {
      sqliteConstructCount += 1;
      super(...args);
    }
  }

  const deepAnchorBody = `${"常规初始化日志背景噪声说明。".repeat(450)} 这里位于超过5KB处：量子容错检查点核心实现与 quantum_rewind_anchor_token 验证通过。`;
  assert.ok(deepAnchorBody.length > 5200, "确保锚点落在旧 4096 字符截断边界之后");

  const sessAPath = path.join(
    agentDir,
    "sessions",
    encodePiProjectDirName(projectA),
    "2026-12-03T10-00-00Z_sess-deep-a.jsonl"
  );
  const sessBPath = path.join(
    agentDir,
    "sessions",
    encodePiProjectDirName(projectB),
    "2026-11-20T10-00-00Z_sess-other-b.jsonl"
  );

  writeSessionJsonl(sessAPath, {
    id: "sess-deep-a",
    cwd: projectA,
    createdAt: "2026-12-03T10:00:00.000Z",
    name: "深层全文检索测试会话",
    messages: [
      { role: "user", text: "开启长对话历史上下文排查", timestamp: "2026-12-03T10:00:01.000Z" },
      { role: "assistant", text: deepAnchorBody, timestamp: "2026-12-03T10:05:00.000Z" }
    ]
  });
  writeSessionJsonl(sessBPath, {
    id: "sess-other-b",
    cwd: projectB,
    createdAt: "2026-11-20T10:00:00.000Z",
    name: "早期基线会话",
    messages: [{ role: "user", text: "普通会话内容不包含目标锚点", timestamp: "2026-11-20T10:00:05.000Z" }]
  });

  const rt = new DesktopRuntime({
    repoRoot,
    defaultCwd: projectA,
    piAgentHomeDir: homeDir,
    projectsFile: path.join(equaxisDir, "desktop-projects.json"),
    scratchSessionsDir: path.join(equaxisDir, "scratch-sessions"),
    uiStateFile: path.join(equaxisDir, "ui-state.json"),
    settingsFile: path.join(equaxisDir, "desktop-settings.json"),
    schedulesFile: path.join(equaxisDir, "schedules.json"),
    sshConfigFile: path.join(homeDir, ".ssh", "config"),
    connectorPoliciesFile: path.join(equaxisDir, "connector-policies.json"),
    mcpServersFile: path.join(homeDir, ".mcp.json"),
    userSkillsDir: path.join(homeDir, ".agents", "skills"),
    sessionIndexDbPath: path.join(equaxisDir, "session-index.sqlite"),
    sessionIndexSqliteLoader: () => ({ DatabaseSync: CountingDatabaseSync }),
    autoStartScheduleRunner: false
  });

  t.after(async () => {
    await rt.dispose().catch(() => {
      // catch-ok: 测试结束前兜底释放 Runtime 与 SQLite 连接
    });
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await rt.invokeRpc("projectsAdd", { path: projectA, name: "Alpha 工程" });
  await rt.invokeRpc("projectsAdd", { path: projectB, name: "Beta 工程" });

  // 1. 连续调用 sessionsListAll 20 次，DatabaseSync 构造次数严格为 1
  for (let i = 0; i < 20; i += 1) {
    const rows = await rt.invokeRpc("sessionsListAll", {});
    assert.ok(rows.length >= 2);
  }
  assert.equal(sqliteConstructCount, 1, `DatabaseSync 必须全局单例复用 (实测=${sqliteConstructCount})`);

  // 2. 通过 sessionsSearch RPC 精准检索超过 4KB 处的深层正文段落与英文 token
  const zhRes = await rt.invokeRpc("sessionsSearch", { query: "量子容错检查点" });
  assert.equal(zhRes.backend, "sqlite");
  assert.equal(zhRes.ftsEnabled, true);
  assert.equal(zhRes.hits.length, 1);
  assert.equal(zhRes.hits[0].session.id, "sess-deep-a");
  assert.equal(zhRes.hits[0].session.registeredProjectName, "Alpha 工程");
  assert.ok(zhRes.hits[0].snippet.includes("量子容错检查点"));

  const enRes = await rt.invokeRpc("sessionsSearch", { query: "quantum_rewind_anchor_token" });
  assert.equal(enRes.hits.length, 1);
  assert.equal(enRes.hits[0].session.id, "sess-deep-a");

  // 3. 验证 projectPath 与 fromMs/toMs 时间区间过滤
  const filteredOutByProject = await rt.invokeRpc("sessionsSearch", {
    query: "量子容错检查点",
    projectPath: projectB
  });
  assert.equal(filteredOutByProject.hits.length, 0);

  const filteredByTime = await rt.invokeRpc("sessionsSearch", {
    query: "量子容错检查点",
    fromMs: Date.parse("2026-12-01T00:00:00.000Z"),
    toMs: Date.parse("2026-12-05T00:00:00.000Z")
  });
  assert.equal(filteredByTime.hits.length, 1);

  const outOfTimeRange = await rt.invokeRpc("sessionsSearch", {
    query: "量子容错检查点",
    toMs: Date.parse("2026-11-30T00:00:00.000Z")
  });
  assert.equal(outOfTimeRange.hits.length, 0);

  // 4. dispose 后单例索引彻底释放
  await rt.dispose();
  assert.equal(rt.sessionIndexService.isDisposed(), true);
});

test("M14-2 upgrades legacy v0 SQLite schema losslessly to FTS5 v1 and searches 10,000 sessions with p95 < 30ms", async (t) => {
  const { SessionIndexStore } = await loadWave2Modules();
  const realSqlite = require("node:sqlite");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m14-w2-fts-"));
  const v0DbPath = path.join(root, "legacy-v0.sqlite");
  const benchDbPath = path.join(root, "bench-10k.sqlite");

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 构造 v0 旧版本表（无 FTS5 虚表、PRAGMA user_version = 0）并灌入历史数据
  {
    const legacyDb = new realSqlite.DatabaseSync(v0DbPath);
    legacyDb.exec(`
      CREATE TABLE session_index (
        path_key TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        path TEXT NOT NULL,
        cwd TEXT NOT NULL,
        cwd_key TEXT NOT NULL,
        name TEXT NOT NULL,
        first_message TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        modified_at TEXT NOT NULL,
        modified_ms REAL NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        search_text TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      PRAGMA user_version = 0;
    `);
    const ins = legacyDb.prepare(
      `INSERT INTO session_index VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    ins.run(
      "c:/legacy/s1.jsonl",
      "leg-1",
      "C:/legacy/s1.jsonl",
      "C:/legacy",
      "c:/legacy",
      "微服务网关架构讨论",
      "请梳理限流降级方案",
      12,
      "2026-11-01T00:00:00.000Z",
      "2026-11-02T00:00:00.000Z",
      Date.parse("2026-11-02T00:00:00.000Z"),
      1024,
      1000,
      "微服务网关架构讨论 基于令牌桶与 EquaxisTelemetrySpan 追踪检索链路",
      1000
    );
    ins.run(
      "c:/legacy/s2.jsonl",
      "leg-2",
      "C:/legacy/s2.jsonl",
      "C:/legacy",
      "c:/legacy",
      "CSS 样式美化",
      "调优响应式按钮阴影",
      4,
      "2026-11-03T00:00:00.000Z",
      "2026-11-03T01:00:00.000Z",
      Date.parse("2026-11-03T01:00:00.000Z"),
      512,
      1000,
      "CSS 样式美化 调优响应式按钮阴影",
      1000
    );
    legacyDb.close();
  }

  // 打开升级后库文件：应自动迁移 user_version -> 1、建 trigram FTS5 虚表并完整保留且可查历史行
  const migratedStore = new SessionIndexStore({ dbPath: v0DbPath });
  try {
    assert.equal(migratedStore.schemaVersion, 1);
    assert.equal(migratedStore.ftsEnabled, true);
    assert.equal(migratedStore.count(), 2);

    const zhFtsHits = migratedStore.searchIndexedSessionsWithSnippets({ query: "微服务网关" });
    assert.equal(zhFtsHits.length, 1);
    assert.equal(zhFtsHits[0].record.id, "leg-1");

    const enFtsHits = migratedStore.searchIndexedSessionsWithSnippets({ query: "EquaxisTelemetry" });
    assert.equal(enFtsHits.length, 1);
    assert.equal(enFtsHits[0].record.id, "leg-1");

    // 验证 <3 字符短词在 trigram 下平滑降级子串查询仍可精确命中
    const shortZhHits = migratedStore.searchIndexedSessions({ query: "检索" });
    assert.equal(shortZhHits.length, 1);
    assert.equal(shortZhHits[0].id, "leg-1");
  } finally {
    migratedStore.close();
  }

  // 2. 10,000 条仿真会话记录基准压测（要求 p95 < 30ms）
  const benchStore = new SessionIndexStore({ dbPath: benchDbPath });
  try {
    assert.equal(benchStore.ftsEnabled, true);
    const totalRows = 10_000;
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    const batch = [];
    for (let i = 0; i < totalRows; i += 1) {
      const modIso = new Date(baseMs + i * 60_000).toISOString();
      const modIdx = i % 200;
      batch.push({
        id: `sim-sess-${i}`,
        path: path.join(root, "sim", `proj-${i % 10}`, `sim-${i}.jsonl`),
        cwd: path.join(root, "proj", `repo-${i % 10}`),
        name: `自动化巡检任务 #${i} 模块_${modIdx}`,
        firstMessage: `分析模块_${modIdx} 与流水线构建异常排查`,
        messageCount: 16,
        createdAt: modIso,
        modifiedAt: modIso,
        fileSizeBytes: 4096,
        mtimeMs: baseMs + i,
        searchText: `模块_${modIdx} 流水线诊断 signature_token_${i % 250} 索引性能优化第 ${i} 轮分析报告内容`
      });
    }
    benchStore.upsertRecordsBatch(batch);
    assert.equal(benchStore.count(), totalRows);

    // 预热 3 次后执行 30 轮中英文混合查询计时
    for (let w = 0; w < 3; w += 1) {
      benchStore.searchIndexedSessionsWithSnippets({ query: "signature_token_42", limit: 20 });
    }
    const queries = [
      "signature_token_17",
      "模块_88",
      "索引性能优化",
      "signature_token_199",
      "流水线诊断",
      "自动化巡检任务"
    ];
    const latenciesMs = [];
    for (let run = 0; run < 30; run += 1) {
      const q = queries[run % queries.length];
      const t0 = performance.now();
      const hits = benchStore.searchIndexedSessionsWithSnippets({ query: q, limit: 20 });
      const elapsed = performance.now() - t0;
      assert.ok(hits.length > 0, `查询 "${q}" 应命中仿真会话`);
      latenciesMs.push(elapsed);
    }
    latenciesMs.sort((a, b) => a - b);
    const p95Ms = latenciesMs[Math.min(latenciesMs.length - 1, Math.ceil(latenciesMs.length * 0.95) - 1)];
    console.log(`[M14-2 Benchmark] 10,000 rows FTS5 search p95 = ${p95Ms.toFixed(2)} ms`);
    assert.ok(p95Ms < 30, `10,000 条记录 FTS5 查询 p95 (${p95Ms.toFixed(2)}ms) 必须 < 30ms`);
  } finally {
    benchStore.close();
  }
});

test("M14-3 SessionIndexService offloads 5,000 JSONL scans to worker_threads (event-loop p99 < 50ms) and debounces live fs.watch updates", async (t) => {
  const { SessionIndexService, workerScriptPath } = await loadWave2Modules();
  assert.equal(fs.existsSync(workerScriptPath), true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m14-w2-worker-"));
  const sessionsRoot = path.join(root, "sessions");
  const dbPath = path.join(root, "worker-index.sqlite");

  // 创建 5,000 个 JSONL 文件（分 10 个子目录）
  const dirCount = 10;
  const perDir = 500;
  const lineTemplate = JSON.stringify({
    type: "message",
    id: "m1",
    timestamp: "2026-12-01T12:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "Worker 后台扫描验证对话条目" }], timestamp: 1796126400000 }
  });
  for (let d = 0; d < dirCount; d += 1) {
    const subDir = path.join(sessionsRoot, `proj-${d}`);
    fs.mkdirSync(subDir, { recursive: true });
    for (let f = 0; f < perDir; f += 1) {
      const idx = d * perDir + f;
      const hdr = JSON.stringify({
        type: "session",
        version: 3,
        id: `w-sess-${idx}`,
        timestamp: "2026-12-01T12:00:00.000Z",
        cwd: `/workspace/proj-${d}`
      });
      fs.writeFileSync(path.join(subDir, `sess-${idx}.jsonl`), `${hdr}\n${lineTemplate}\n`, "utf8");
    }
  }

  const service = new SessionIndexService({
    dbPath,
    sessionsRootDir: sessionsRoot,
    workerScriptPath,
    watchDebounceMs: 120
  });

  t.after(async () => {
    await service.dispose().catch(() => {
      // catch-ok: 测试结束确保终止后台 Worker 并释放 WAL 句柄
    });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 监控主线程事件循环延迟，同时异步驱动 Worker 全量同步 5,000 个 JSONL 文件
  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  loopMonitor.enable();
  const syncStats = await service.syncAllInWorker({ sessionsRootDir: sessionsRoot });
  loopMonitor.disable();

  const p99Ms = loopMonitor.percentile(99) / 1e6;
  console.log(`[M14-3 Benchmark] 5,000 JSONL worker scan event-loop p99 = ${p99Ms.toFixed(2)} ms`);

  assert.equal(service.getWorkerMode(), "worker");
  assert.equal(syncStats.scanned, 5000);
  assert.equal(syncStats.parsed, 5000);
  assert.equal(service.getStore().count(), 5000);
  assert.ok(p99Ms < 50, `主线程事件循环阻塞 p99 (${p99Ms.toFixed(2)}ms) 必须 < 50ms`);

  // 2. 启动后台 fs.watch 并新增一个 .jsonl 文件，验证防抖后自动增量入库且主线程立刻可查
  let syncedNotified = false;
  const unsub = service.onSynced((st) => {
    if (st.parsed >= 1) syncedNotified = true;
  });
  await service.startBackgroundWatch();

  const liveFile = path.join(sessionsRoot, "proj-0", "live-watched-session.jsonl");
  writeSessionJsonl(liveFile, {
    id: "sess-live-watch-1",
    cwd: "/workspace/proj-0",
    createdAt: "2026-12-06T12:00:00.000Z",
    name: "实时增量监听会话",
    messages: [{ role: "user", text: "验证 watch_debounce_anchor_999 自动触发增量索引" }]
  });

  const deadline = Date.now() + 5000;
  let found = [];
  while (Date.now() < deadline) {
    found = service.getStore().searchIndexedSessions({ query: "watch_debounce_anchor_999" });
    if (found.length > 0 && syncedNotified) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  unsub();

  assert.equal(found.length, 1, "fs.watch 防抖同期后主线程应立即检索到新增会话");
  assert.equal(found[0].id, "sess-live-watch-1");

  await service.dispose();
  assert.equal(service.getWorkerMode(), "closed");
});

test("M14-1 CommandPalette renders full-text session search mode and wires sessionsSearch & selectSession", async () => {
  const { CommandPalette, useDesktopStore } = await loadWave2Modules();
  useDesktopStore.setState({ commandPaletteOpen: true, locale: "zh" });

  const html = renderToStaticMarkup(React.createElement(CommandPalette));
  assert.ok(html.includes('data-testid="palette-mode-files"'));
  assert.ok(html.includes('data-testid="palette-mode-sessions"'));

  const src = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "CommandPalette.tsx"),
    "utf8"
  );
  assert.ok(src.includes("sessionsSearch"));
  assert.ok(src.includes("selectSession"));
  assert.ok(src.includes('"search-sessions"'));
});
