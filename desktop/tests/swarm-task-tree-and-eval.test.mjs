import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { countFileLines } from "../../scripts/check-file-size.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

// Windows 下临时编译目录必须建在 desktop/node_modules/.cache/ 下
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m17-swarm-eval-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时缓存清理失败不影响断言结果
  }
});

let compiledPromise = null;
async function loadModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const uiOutDir = path.join(cacheDir, "ui");
      const mainOutDir = path.join(cacheDir, "main");
      fs.mkdirSync(uiOutDir, { recursive: true });
      fs.mkdirSync(mainOutDir, { recursive: true });

      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") return { path: "zustand", external: true };
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => typeof fn !== "function"
                ? (inner) => create(inner)
                : realCreate((set, get, api) => { api.getInitialState = () => api.getState(); return fn(set, get, api); });
            `,
            loader: "js"
          }));
        }
      };

      await Promise.all([
        build({
          stdin: {
            contents: [
              'export { buildUnifiedTaskTree, formatDurationMs, resolveWorkerForTreeNode } from "./src/renderer/lib/task-tree-model.ts";',
              'export { SwarmTaskTreeView } from "./src/renderer/components/swarm/SwarmTaskTreeView.tsx";',
              'export { SwarmOverviewPane } from "./src/renderer/components/SwarmOverviewPane.tsx";',
              'export { ModelEvalWorkbench } from "./src/renderer/components/models/ModelEvalWorkbench.tsx";',
              'export { NEW_PROVIDER_PRESETS, API_PROTOCOLS } from "./src/renderer/components/settings/model-presets.ts";',
              'export { MODELS_RPC_METHODS } from "./src/shared/rpc/domains/models.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: path.join(uiOutDir, "bundle.mjs"),
          bundle: true,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          logLevel: "silent"
        }),
        build({
          entryPoints: {
            "model-eval-service": path.join(desktopRoot, "src", "main", "model-eval-service.ts"),
            "desktop-runtime": path.join(desktopRoot, "src", "main", "desktop-runtime.ts")
          },
          outdir: mainOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);

      const [uiMod, evalMod, runtimeMod] = await Promise.all([
        import(pathToFileURL(path.join(uiOutDir, "bundle.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "model-eval-service.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "desktop-runtime.mjs")).href)
      ]);
      return { uiMod, evalMod, runtimeMod };
    })();
  }
  return await compiledPromise;
}

function makeSampleSwarm() {
  return {
    swarmId: "swarm-m17-eval",
    cwd: repoRoot,
    title: "M17 并行冲刺",
    status: "active",
    sessionId: "sess-main-1",
    headSeq: 2,
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:02:00.000Z",
    plan: {
      title: "统一任务树与评测工作台",
      objective: "构建融合 Swarm + Todos 任务树与并发模型对比",
      threads: [
        { id: "th-parser", title: "协议层搭建", status: "completed", owner: "parser", updatedAt: "2026-12-06T10:01:00.000Z" },
        { id: "th-ui", title: "可视化视图", status: "in_progress", owner: "ui-bee", updatedAt: "2026-12-06T10:02:00.000Z" }
      ]
    },
    workers: [
      { name: "parser", state: "waiting", sessionId: "sess-worker-parser", taskSummary: "解析协议", updatedAt: "2026-12-06T10:01:00.000Z" },
      { name: "ui-bee", state: "working", sessionId: "sess-worker-ui", waitingOn: ["parser"], taskSummary: "实现树与时间线", updatedAt: "2026-12-06T10:02:00.000Z" },
      { name: "sub-helper", state: "stopped", parent: "ui-bee", depth: 2, taskSummary: "样式细节", updatedAt: "2026-12-06T10:01:45.000Z" }
    ],
    board: [
      { seq: 1, agent: "coordinator", text: "@parser 先落地协议", createdAt: "2026-12-06T10:00:00.000Z", mentions: ["parser"] },
      { seq: 2, agent: "parser", text: "@ui-bee 已完成", createdAt: "2026-12-06T10:01:00.000Z", mentions: ["ui-bee"] }
    ]
  };
}

function makeSampleTodos() {
  return {
    schemaVersion: 1,
    sessionId: "sess-main-1",
    objective: "M17 验收任务图",
    revision: 2,
    updatedAt: "2026-12-06T10:02:00.000Z",
    items: [
      {
        id: "t1",
        title: "定义任务树数据结构",
        status: "completed",
        owner: "parser",
        blockedBy: [],
        blocks: ["t2"],
        createdAt: "2026-12-06T10:00:00.000Z",
        updatedAt: "2026-12-06T10:00:40.000Z"
      },
      {
        id: "t2",
        title: "渲染任务树与时间线",
        status: "in_progress",
        owner: "ui-bee",
        blockedBy: [],
        dependsOn: ["t1"],
        createdAt: "2026-12-06T10:00:40.000Z",
        updatedAt: "2026-12-06T10:02:00.000Z"
      }
    ]
  };
}

test("门禁守卫：各新建/改动文件行数、SettingsModal 懒加载与 preset 抽离严格达标", () => {
  const maxLimits = [
    ["desktop/src/renderer/lib/task-tree-model.ts", 280],
    ["desktop/src/renderer/components/swarm/SwarmTaskTreeView.tsx", 380],
    ["desktop/src/main/model-eval-service.ts", 420],
    ["desktop/src/renderer/components/models/ModelEvalWorkbench.tsx", 450],
    ["desktop/src/renderer/components/settings/ModelsTab.tsx", 1433],
    ["desktop/src/main/desktop-runtime.ts", 854],
    ["desktop/src/renderer/components/SwarmOverviewPane.tsx", 349]
  ];
  for (const [rel, max] of maxLimits) {
    const lines = countFileLines(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
    assert.ok(lines > 0 && lines <= max, `${rel} (${lines}) 必须 <= ${max} 行`);
  }

  const modelsTabSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "settings", "ModelsTab.tsx"),
    "utf8"
  );
  assert.match(modelsTabSrc, /React\.lazy\(\(\)\s*=>\s*import\(["']\.\.\/models\/ModelEvalWorkbench["']\)/);
  assert.match(modelsTabSrc, /<Suspense\b/);
  assert.match(modelsTabSrc, /from\s+["']\.\/model-presets["']/);
  assert.equal(modelsTabSrc.includes("const NEW_PROVIDER_PRESETS"), false);
});

test("buildUnifiedTaskTree: 父子层级、依赖阻塞、耗时占比及关联 Worker/Session 解析准确", async () => {
  const { uiMod } = await loadModules();
  const { buildUnifiedTaskTree, formatDurationMs } = uiMod;

  const empty = buildUnifiedTaskTree(null, null);
  assert.equal(empty.root, null);
  assert.equal(empty.timeline.length, 0);

  const tree = buildUnifiedTaskTree(makeSampleSwarm(), makeSampleTodos());
  assert.ok(tree.root);
  assert.equal(tree.totalDurationMs, 120_000);
  assert.equal(formatDurationMs(120_000), "2m");
  assert.equal(tree.todoCount, 2);
  assert.equal(tree.workerCount, 3);

  const t1 = tree.nodesById["todo:t1"];
  const t2 = tree.nodesById["todo:t2"];
  const subHelper = tree.nodesById["worker:sub-helper"];
  assert.equal(t1.parentId, "worker:parser");
  assert.equal(t1.workerName, "parser");
  assert.equal(t1.sessionId, "sess-worker-parser");
  assert.equal(t1.durationMs, 40_000);
  assert.equal(t1.durationSharePct, 33.3);
  assert.deepEqual(t1.blocks, ["t2"]);

  assert.equal(t2.parentId, "worker:ui-bee");
  assert.equal(t2.workerName, "ui-bee");
  assert.equal(t2.sessionId, "sess-worker-ui");
  assert.equal(t2.startMs, 40_000);
  assert.equal(t2.durationMs, 80_000);
  assert.equal(t2.durationSharePct, 66.7);
  assert.ok(t2.blockedBy.includes("t1"));
  assert.equal(subHelper.parentId, "worker:ui-bee");

  assert.ok(tree.edges.some((e) => e.fromId === "todo:t1" && e.toId === "todo:t2"));
  assert.ok(tree.edges.some((e) => e.fromId === "worker:parser" && e.toId === "worker:ui-bee" && e.kind === "waitingOn"));
});

test("SwarmTaskTreeView 与 SwarmOverviewPane: SSR 渲染树形/时间线模式及触发 onJumpToWorker", async () => {
  const { uiMod } = await loadModules();
  const { SwarmTaskTreeView, SwarmOverviewPane, buildUnifiedTaskTree, resolveWorkerForTreeNode } = uiMod;
  const overview = makeSampleSwarm();
  const taskGraph = makeSampleTodos();

  const treeHtml = renderToStaticMarkup(
    React.createElement(SwarmTaskTreeView, {
      overview,
      taskGraph,
      locale: "zh",
      defaultMode: "tree",
      onJumpToWorker: () => {}
    })
  );
  assert.match(treeHtml, /data-testid="swarm-task-tree-view"/);
  assert.match(treeHtml, /data-testid="swarm-tree-node-todo:t1"/);
  assert.match(treeHtml, /data-testid="swarm-jump-worker-todo:t1"/);
  assert.match(treeHtml, /flex max-w-full flex-wrap items-center gap-1\.5/);
  assert.match(treeHtml, /33\.3%/);

  const timelineHtml = renderToStaticMarkup(
    React.createElement(SwarmTaskTreeView, {
      overview,
      taskGraph,
      locale: "en",
      defaultMode: "timeline",
      onJumpToWorker: () => {}
    })
  );
  assert.match(timelineHtml, /data-testid="swarm-timeline-row-todo:t2"/);
  assert.match(timelineHtml, /data-testid="swarm-dependency-edges"/);
  assert.match(timelineHtml, /66\.7%/);

  const paneHtml = renderToStaticMarkup(
    React.createElement(SwarmOverviewPane, { overview, taskGraph, locale: "zh", initialTab: "timeline" })
  );
  assert.match(paneHtml, /data-testid="swarm-tab-timeline"/);
  assert.match(paneHtml, /data-testid="swarm-task-tree-view"/);

  const tree = buildUnifiedTaskTree(overview, taskGraph);
  const resolved = resolveWorkerForTreeNode(overview, tree.nodesById["todo:t2"]);
  assert.equal(resolved?.name, "ui-bee");
  assert.equal(resolved?.sessionId, "sess-worker-ui");
});

test("runMultiModelCompare: 校验模型数量、真并发、单模型容错、TTFT/tok/s/USD 与 Diff 计算", async () => {
  const { evalMod } = await loadModules();
  const { runMultiModelCompare } = evalMod;

  await assert.rejects(() => runMultiModelCompare({ cwd: repoRoot, prompt: "", targets: [{ provider: "a", model: "1" }, { provider: "b", model: "2" }] }), /non-empty/i);
  await assert.rejects(() => runMultiModelCompare({ cwd: repoRoot, prompt: "hi", targets: [{ provider: "a", model: "1" }] }), /between 2 and 4/i);
  await assert.rejects(
    () =>
      runMultiModelCompare({
        cwd: repoRoot,
        prompt: "hi",
        targets: [
          { provider: "a", model: "1" },
          { provider: "a", model: "2" },
          { provider: "a", model: "3" },
          { provider: "a", model: "4" },
          { provider: "a", model: "5" }
        ]
      }),
    /between 2 and 4/i
  );

  let activeInFlight = 0;
  let maxConcurrent = 0;
  const result = await runMultiModelCompare(
    {
      cwd: repoRoot,
      prompt: "Explain sandboxing in two lines",
      targets: [
        { provider: "anthropic", model: "claude-sonnet-4-5" },
        { provider: "openai", model: "gpt-4o-mini" },
        { provider: "broken", model: "bad-model" }
      ]
    },
    {
      repoRoot,
      modelRunner: async ({ target, onChunk }) => {
        activeInFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, activeInFlight);
        await new Promise((r) => setTimeout(r, 25));
        onChunk?.("first");
        await new Promise((r) => setTimeout(r, 15));
        activeInFlight -= 1;
        if (target.provider === "broken") {
          throw new Error("Upstream HTTP 503");
        }
        return {
          output:
            target.provider === "anthropic"
              ? "Line one: process isolation.\nLine two: least privilege."
              : "Line one: process isolation.\nLine two: capability drop.",
          outputTokens: target.provider === "anthropic" ? 40 : 60
        };
      }
    }
  );

  assert.equal(maxConcurrent, 3, "3 个目标模型必须真实并发执行");
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 3);
  const [m1, m2, m3] = result.results;
  assert.equal(m1.ok, true);
  assert.ok(m1.ttftMs !== null && m1.ttftMs > 0 && m1.ttftMs <= m1.totalMs);
  assert.ok(m1.tokensPerSec > 0 && m1.estimatedUsd > 0);
  assert.equal(m2.ok, true);
  assert.equal(m3.ok, false);
  assert.match(m3.error, /Upstream HTTP 503/);
  assert.equal(result.diffSummary.baselineKey, "anthropic/claude-sonnet-4-5");
  assert.equal(result.diffSummary.allIdentical, false);
  assert.match(result.diffSummary.firstDiffSnippet, /L2:/);
  assert.equal(result.diffMatrix.length, 3);
});

test("readEvalBenchSnapshot 与 DesktopRuntime RPC: 读取 eval-baseline.json 与实测接口完备", async (t) => {
  const { evalMod, runtimeMod, uiMod } = await loadModules();
  const { readEvalBenchSnapshot } = evalMod;
  const { DesktopRuntime } = runtimeMod;
  assert.ok(uiMod.MODELS_RPC_METHODS.includes("modelsCompare"));
  assert.ok(uiMod.MODELS_RPC_METHODS.includes("evalBenchSnapshot"));

  const snap = await readEvalBenchSnapshot({ repoRoot });
  assert.equal(snap.ok, true);
  assert.equal(snap.summary.totalSuites, 8);
  assert.equal(snap.summary.passedSuites, 8);
  assert.equal(snap.summary.score, 1);
  assert.equal(snap.suites.length, 8);
  assert.ok(snap.suites.some((s) => s.suite === "policy-allowlist" && s.precision === 1 && s.recall === 1));

  const tempState = fs.mkdtempSync(path.join(cacheDir, "rt-state-"));
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(tempState, "ui.json"),
    schedulesFile: path.join(tempState, "sched.json"),
    connectorPoliciesFile: path.join(tempState, "conn.json"),
    settingsFile: path.join(tempState, "settings.json"),
    mcpServersFile: path.join(tempState, "mcp.json"),
    userSkillsDir: path.join(tempState, "skills"),
    projectsFile: path.join(tempState, "proj.json"),
    scratchSessionsDir: path.join(tempState, "scratch"),
    autoStartScheduleRunner: false,
    modelCompareRunner: async ({ target }) => ({ output: `echo:${target.model}`, ttftMs: 12, totalMs: 30, outputTokens: 15, estimatedUsd: 0.0001 }),
    evalBenchLiveRunner: async () => ({
      ok: true,
      generatedAt: "2026-12-06T20:00:00.000Z",
      durationMs: 123,
      summary: snap.summary,
      suites: snap.suites
    })
  });
  t.after(async () => await runtime.dispose());

  const rpcCompare = await runtime.invokeRpc("modelsCompare", {
    cwd: repoRoot,
    prompt: "hello",
    targets: [
      { provider: "openai", model: "gpt-4o" },
      { provider: "deepseek", model: "deepseek-chat" }
    ]
  });
  assert.equal(rpcCompare.ok, true);
  assert.equal(rpcCompare.results[0].output, "echo:gpt-4o");

  const rpcBench = await runtime.invokeRpc("evalBenchSnapshot", { cwd: repoRoot, runLive: true });
  assert.equal(rpcBench.ok, true);
  assert.equal(rpcBench.liveReport?.durationMs, 123);

  // 真实受控子进程执行 node scripts/eval-benchmark.mjs --json
  const liveSnap = await readEvalBenchSnapshot({ repoRoot, runLive: true, timeoutMs: 60_000 });
  assert.equal(liveSnap.ok, true);
  assert.equal(liveSnap.liveReport?.ok, true);
  assert.equal(liveSnap.liveReport?.summary?.totalSuites, 8);
  assert.equal(liveSnap.liveReport?.suites?.length, 8);

  const workbenchHtml = renderToStaticMarkup(
    React.createElement(uiMod.ModelEvalWorkbench, {
      cwd: repoRoot,
      locale: "zh",
      availableModels: [
        { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
        { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" }
      ],
      initialCompareResult: rpcCompare,
      initialBenchSnapshot: rpcBench
    })
  );
  assert.match(workbenchHtml, /data-testid="model-eval-workbench"/);
  assert.match(workbenchHtml, /data-testid="compare-results-grid"/);
  assert.match(workbenchHtml, /data-testid="eval-bench-suites-table"/);
  assert.match(workbenchHtml, /policy-allowlist/);

  // PR-2 P0-04: 全部或部分模型失败时绝不报告 allIdentical/100%，自动剥离 ANSI 且 UI 缺失 metrics 安全降级
  const { runMultiModelCompare, computeStructuredOutputDiff } = evalMod;
  const bothFailed = await runMultiModelCompare(
    {
      cwd: repoRoot,
      prompt: "test fail diff",
      targets: [
        { provider: "magpie", model: "a" },
        { provider: "openai-inprior", model: "b" }
      ]
    },
    {
      repoRoot,
      modelRunner: async () => ({
        ok: false,
        output: "",
        error: "\x1b[31mError: unauthorized\x1b[0m"
      })
    }
  );
  assert.equal(bothFailed.ok, false);
  assert.equal(bothFailed.diffSummary.allIdentical, false);
  assert.equal(bothFailed.diffSummary.baselineKey, null);
  assert.equal(bothFailed.diffSummary.avgWordOverlapPct, 0);
  assert.equal(bothFailed.results[0].error, "Error: unauthorized");

  const oneOkOneFail = computeStructuredOutputDiff([
    {
      provider: "p1", model: "m1", targetKey: "p1/m1", ok: true, ttftMs: 10, totalMs: 20,
      outputTokens: 5, tokensPerSec: 10, estimatedUsd: 0.001, output: "hello"
    },
    {
      provider: "p2", model: "m2", targetKey: "p2/m2", ok: false, ttftMs: null, totalMs: 20,
      outputTokens: 0, tokensPerSec: 0, estimatedUsd: 0, output: "", error: "\x1b[33mbad\x1b[0m"
    }
  ]);
  assert.equal(oneOkOneFail.diffSummary.allIdentical, false);
  assert.equal(oneOkOneFail.diffSummary.avgWordOverlapPct, 0);

  // ModelEvalWorkbench SSR 在缺失 estimatedUsd 且后端脏数据伪造 allIdentical=true 时仍安全渲染并不显示「输出完全一致」
  const partialCompare = {
    ok: true,
    prompt: "p",
    startedAt: "2026-12-08T00:00:00.000Z",
    totalDurationMs: 100,
    results: [
      { provider: "a", model: "1", targetKey: "a/1", ok: true, ttftMs: 10, totalMs: 10, outputTokens: 2, tokensPerSec: 20, estimatedUsd: undefined, output: "ok" },
      { provider: "b", model: "2", targetKey: "b/2", ok: false, ttftMs: null, totalMs: 10, outputTokens: 0, tokensPerSec: 0, estimatedUsd: undefined, output: "", error: "\x1b[31m401 Denied\x1b[0m" }
    ],
    diffSummary: { baselineKey: "a/1", allIdentical: true, avgWordOverlapPct: 100, avgLineOverlapPct: 100, firstDiffSnippet: null, pairs: [] },
    diffMatrix: []
  };
  const safeHtml = renderToStaticMarkup(
    React.createElement(uiMod.ModelEvalWorkbench, {
      cwd: repoRoot,
      locale: "zh",
      availableModels: Array.from({ length: 30 }, (_, idx) => ({ provider: "p", id: `m-${idx}`, name: `M${idx}` })),
      initialCompareResult: partialCompare,
      initialBenchSnapshot: rpcBench
    })
  );
  assert.equal(safeHtml.includes("输出完全一致"), false);
  assert.equal(safeHtml.includes("401 Denied"), true);
  assert.equal(safeHtml.includes("\x1b["), false);
});
