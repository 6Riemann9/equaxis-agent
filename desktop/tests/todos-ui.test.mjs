import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { checkFileSizes, countFileLines } from "../../scripts/check-file-size.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

// Windows 下临时编译目录必须建在 desktop/node_modules/.cache/ 下，严禁使用 os.tmpdir()
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-todos-ui-test-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时缓存目录失败时静默忽略
  }
});

function readLinesCount(relPathFromRepo) {
  const fullPath = path.join(repoRoot, relPathFromRepo);
  return countFileLines(fs.readFileSync(fullPath, "utf8"));
}

let compiledPromise = null;
async function loadCompiledModules() {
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

      await Promise.all([
        build({
          stdin: {
            contents: [
              'export { TodoProgressDock, computeTodoProgressStats } from "./src/renderer/components/TodoProgressDock.tsx";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { createTodosSlice } from "./src/renderer/store/slices/todos-slice.ts";',
              'export { TASKS_RPC_METHODS } from "./src/shared/rpc/domains/tasks.ts";'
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
            "equaxis-event-router": path.join(desktopRoot, "src", "main", "equaxis-event-router.ts"),
            "pi-rpc-adapter": path.join(desktopRoot, "src", "main", "pi-rpc-adapter.ts")
          },
          outdir: mainOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);

      const [uiMod, routerMod, adapterMod] = await Promise.all([
        import(pathToFileURL(path.join(uiOutDir, "bundle.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "equaxis-event-router.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "pi-rpc-adapter.mjs")).href)
      ]);
      return { uiMod, routerMod, adapterMod };
    })();
  }
  return await compiledPromise;
}

function makeSampleGraph(overrides = {}) {
  return {
    schemaVersion: 1,
    sessionId: "sess-todos-1",
    objective: "重构任务图 UI 与主进程事件路由",
    focus: "实现 TodoProgressDock 折叠进度条",
    revision: 3,
    updatedAt: "2026-12-05T15:30:00.000Z",
    items: [
      {
        id: "t1",
        title: "定义 SessionTaskGraph 协议类型",
        status: "completed",
        owner: "main",
        blockedBy: [],
        evidence: "protocol/todos.ts 与 tasks.ts 类型检查通过",
        updatedAt: "2026-12-05T15:10:00.000Z"
      },
      {
        id: "t2",
        title: "实现 TodoProgressDock 组件",
        status: "in_progress",
        owner: "ui",
        blockedBy: ["t1"],
        updatedAt: "2026-12-05T15:20:00.000Z"
      },
      {
        id: "t3",
        title: "联调后端 tasksGet RPC",
        status: "blocked",
        owner: "main",
        blockedBy: ["t2"],
        updatedAt: "2026-12-05T15:25:00.000Z"
      },
      {
        id: "t4",
        title: "执行端到端回归测试",
        status: "pending",
        blockedBy: ["t2", "t3"],
        updatedAt: "2026-12-05T15:28:00.000Z"
      }
    ],
    ...overrides
  };
}

test("800 行基线棘轮与新建文件体积限制全部达标", () => {
  const protocolLines = readLinesCount("desktop/src/shared/protocol.ts");
  const adapterLines = readLinesCount("desktop/src/main/pi-rpc-adapter.ts");
  const sessionSliceLines = readLinesCount("desktop/src/renderer/store/slices/session-slice.ts");
  const chatThreadLines = readLinesCount("desktop/src/renderer/components/ChatThreadPane.tsx");

  assert.ok(protocolLines <= 1677, `protocol.ts 行数 (${protocolLines}) 必须 <= 1677`);
  assert.ok(adapterLines <= 1898, `pi-rpc-adapter.ts 行数 (${adapterLines}) 必须 <= 1898`);
  assert.ok(sessionSliceLines <= 2066, `session-slice.ts 行数 (${sessionSliceLines}) 必须 <= 2066`);
  assert.ok(chatThreadLines <= 1211, `ChatThreadPane.tsx 行数 (${chatThreadLines}) 必须 <= 1211`);

  const routerLines = readLinesCount("desktop/src/main/equaxis-event-router.ts");
  const todosSliceLines = readLinesCount("desktop/src/renderer/store/slices/todos-slice.ts");
  const dockLines = readLinesCount("desktop/src/renderer/components/TodoProgressDock.tsx");
  assert.ok(routerLines < 260, `equaxis-event-router.ts (${routerLines}) 必须 < 260`);
  assert.ok(todosSliceLines < 200, `todos-slice.ts (${todosSliceLines}) 必须 < 200`);
  assert.ok(dockLines < 280, `TodoProgressDock.tsx (${dockLines}) 必须 < 280`);

  for (const newFile of [
    "desktop/src/shared/protocol/companion.ts",
    "desktop/src/shared/protocol/todos.ts",
    "desktop/src/shared/rpc/domains/tasks.ts",
    "desktop/src/renderer/store/slices/session-cache-helpers.ts",
    "desktop/src/renderer/components/PlanConfirmationCard.tsx",
    "desktop/src/renderer/components/ChatApprovalsBar.tsx"
  ]) {
    const lines = readLinesCount(newFile);
    assert.ok(lines > 0 && lines <= 800, `${newFile} (${lines}) 必须在 1..800 行以内`);
  }

  const sizeReport = checkFileSizes({
    repoRoot,
    useBaseline: true,
    baselinePath: path.join(repoRoot, "scripts", "file-size-baseline.json")
  });
  assert.equal(
    sizeReport.ratchet.ok,
    true,
    `基线棘轮失败: ${JSON.stringify(sizeReport.ratchet.violations)}`
  );
});

test("equaxis-event-router 正确路由 todo.snapshot 并经由 PiRpcAdapter 输出 todo_updated 事件", async (t) => {
  const { routerMod, adapterMod } = await loadCompiledModules();
  const { routeEquaxisStatusEvent, EQUAXIS_EVENT_STATUS_KEY, EQUAXIS_EVENT_STATUS_PREFIX } = routerMod;
  const { PiRpcAdapter } = adapterMod;

  const sampleGraph = makeSampleGraph();
  const encodedTodo = `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({
    version: 1,
    kind: "todo.snapshot",
    graph: sampleGraph
  })}`;

  const dummyDecoder = {
    EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: EQUAXIS_EVENT_STATUS_KEY,
    parseStructuredApprovalStatus: () => null
  };

  const routedTodo = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: encodedTodo,
    sessionId: "sess-runtime-99",
    approvalDecoder: dummyDecoder
  });
  assert.equal(routedTodo.route, "agent_event");
  assert.equal(routedTodo.event.type, "todo_updated");
  assert.equal(routedTodo.event.sessionId, "sess-runtime-99");
  assert.equal(routedTodo.event.graph.items.length, 4);
  assert.equal(routedTodo.event.graph.focus, sampleGraph.focus);

  // 正式接通 swarm.update 与预留 checkpoint.* 信道
  const routedSwarm = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({
      version: 1,
      kind: "swarm.update",
      swarmId: "default",
      workers: [{ name: "coder", state: "working" }]
    })}`,
    sessionId: "sess-runtime-99",
    approvalDecoder: dummyDecoder
  });
  assert.equal(routedSwarm.route, "agent_event");
  assert.equal(routedSwarm.event.type, "swarm_updated");
  assert.equal(routedSwarm.event.overview.workers.length, 1);

  const routedSwarmInvalid = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({ version: 1, kind: "swarm.update", workers: 2 })}`,
    sessionId: "sess-runtime-99",
    approvalDecoder: dummyDecoder
  });
  assert.equal(routedSwarmInvalid.route, "invalid");

  const routedCheckpoint = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({ version: 1, kind: "checkpoint.created", id: "cp-1" })}`,
    sessionId: "sess-runtime-99",
    approvalDecoder: dummyDecoder
  });
  assert.equal(routedCheckpoint.route, "reserved");
  assert.equal(routedCheckpoint.channel, "checkpoint");

  // PiRpcAdapter 端到端转发 todo.snapshot -> todo_updated
  let listener = null;
  const fakeRpc = {
    process: { pid: 0, stdin: { writable: true, destroyed: false, write: () => {} }, once: () => {} },
    start: async () => {},
    stop: async () => {},
    onEvent: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    getStderr: () => "",
    prompt: async () => "started",
    abort: async () => {},
    compact: async () => ({}),
    setModel: async (provider, id) => ({ provider, id }),
    setThinkingLevel: async () => {},
    getState: async () => ({}),
    getAvailableModels: async () => [],
    getCommands: async () => []
  };

  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return fakeRpc; } })
  });
  const emitted = [];
  adapter.onEvent((ev) => emitted.push(ev));
  t.after(() => adapter.stop());

  await adapter.start({ sessionId: "sess-todos-rpc", cwd: repoRoot, permissionMode: "default" });
  listener?.({
    type: "extension_ui_request",
    id: "st-todo-1",
    method: "setStatus",
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: encodedTodo
  });

  const todoEvt = emitted.find((e) => e.type === "todo_updated");
  assert.ok(todoEvt, "PiRpcAdapter 收到 todo.snapshot 后应派发 todo_updated 事件");
  assert.equal(todoEvt.sessionId, "sess-todos-rpc");
  assert.equal(todoEvt.graph.items[0].id, "t1");
});

test("TodoProgressDock 覆盖空态隐藏、折叠态进度条与展开态清单（含状态胶囊、依赖与 evidence）", async () => {
  const { uiMod } = await loadCompiledModules();
  const { TodoProgressDock, computeTodoProgressStats, TASKS_RPC_METHODS } = uiMod;

  assert.deepEqual([...TASKS_RPC_METHODS], ["tasksGet", "tasksUpdate", "tasksClear"]);

  // 1. 空态或空数组严格返回空 HTML（0 占位）
  assert.equal(
    renderToStaticMarkup(React.createElement(TodoProgressDock, { graph: null, locale: "zh" })),
    ""
  );
  assert.equal(
    renderToStaticMarkup(
      React.createElement(TodoProgressDock, {
        graph: makeSampleGraph({ items: [] }),
        locale: "zh"
      })
    ),
    ""
  );

  const graph = makeSampleGraph();
  const stats = computeTodoProgressStats(graph, "zh");
  assert.equal(stats.completed, 1);
  assert.equal(stats.total, 4);
  assert.equal(stats.percent, 25);
  assert.equal(stats.hasInProgress, true);
  assert.equal(stats.hasBlocked, true);

  // 2. 折叠态（约 34px 高）：脉冲点 + focus 标题 + 1/4 进度条，且不展开清单
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(TodoProgressDock, {
      graph,
      locale: "zh",
      defaultExpanded: false
    })
  );
  assert.match(collapsedHtml, /data-testid="todo-progress-dock"/);
  assert.match(collapsedHtml, /h-\[34px\]/);
  assert.match(collapsedHtml, /data-testid="todo-progress-pulse-dot"[^>]*animate-equaxis-pulse/);
  assert.match(collapsedHtml, /实现 TodoProgressDock 折叠进度条/);
  assert.match(collapsedHtml, /data-testid="todo-progress-count"[^>]*>1\/4</);
  assert.match(collapsedHtml, /data-testid="todo-progress-bar"[^>]*style="width:25%"/);
  assert.equal(collapsedHtml.includes('data-testid="todo-progress-checklist"'), false);

  // 3. 展开态（中文）：完整清单、四种语义状态胶囊、前置依赖标签、owner 与 evidence 折叠预览
  const expandedZhHtml = renderToStaticMarkup(
    React.createElement(TodoProgressDock, {
      graph,
      locale: "zh",
      defaultExpanded: true
    })
  );
  assert.match(expandedZhHtml, /data-testid="todo-progress-checklist"/);
  assert.match(expandedZhHtml, /已完成/);
  assert.match(expandedZhHtml, /进行中/);
  assert.match(expandedZhHtml, /已阻塞/);
  assert.match(expandedZhHtml, /待开始/);
  assert.match(expandedZhHtml, /data-testid="todo-deps-t2"/);
  assert.match(expandedZhHtml, /#t1/);
  assert.match(expandedZhHtml, /@ui/);
  assert.match(expandedZhHtml, /data-testid="todo-evidence-t1"/);
  assert.match(expandedZhHtml, /完成依据/);
  assert.match(expandedZhHtml, /protocol\/todos\.ts 与 tasks\.ts 类型检查通过/);

  // 4. 展开态（英文）：验证中英文切换
  const expandedEnHtml = renderToStaticMarkup(
    React.createElement(TodoProgressDock, {
      graph,
      locale: "en",
      defaultExpanded: true
    })
  );
  assert.match(expandedEnHtml, /Tasks/);
  assert.match(expandedEnHtml, /Completed/);
  assert.match(expandedEnHtml, /In Progress/);
  assert.match(expandedEnHtml, /Blocked/);
  assert.match(expandedEnHtml, /Pending/);
  assert.match(expandedEnHtml, /Depends on:/);
  assert.match(expandedEnHtml, /Evidence/);

  // 5. 全部任务完成（或仅剩已完成/已取消）时自动隐藏，且统计摘要不再显示过时 focus
  const completedGraph = makeSampleGraph({
    focus: "第 2 步: 测状态流转与依赖解锁",
    items: [
      { id: "t1", title: "Step 1", status: "completed", blockedBy: [] },
      { id: "t2", title: "Step 2", status: "completed", blockedBy: ["t1"] }
    ]
  });
  assert.equal(computeTodoProgressStats(completedGraph, "zh").activeLabel, "全部任务已完成");
  assert.equal(computeTodoProgressStats(completedGraph, "en").activeLabel, "All tasks completed");
  assert.equal(
    renderToStaticMarkup(React.createElement(TodoProgressDock, { graph: completedGraph, locale: "zh" })),
    "",
    "全部任务完成后任务栏必须自动隐藏"
  );

  const terminalMixGraph = makeSampleGraph({
    focus: "旧焦点",
    items: [
      { id: "t1", title: "Step 1", status: "completed", blockedBy: [] },
      { id: "t2", title: "Step 2", status: "cancelled", blockedBy: [] }
    ]
  });
  assert.equal(
    renderToStaticMarkup(React.createElement(TodoProgressDock, { graph: terminalMixGraph, locale: "zh" })),
    "",
    "全部为 completed/cancelled 终态时任务栏必须自动隐藏"
  );
});

test("useDesktopStore 的 todos-slice 实时消费 todo_updated 事件并支持读取/更新/清空", async () => {
  const { uiMod } = await loadCompiledModules();
  const { useDesktopStore, TodoProgressDock } = uiMod;

  const sampleGraph = makeSampleGraph({ sessionId: "sess-live-1" });
  const prevWindow = globalThis.window;

  const rpcCalls = [];
  globalThis.window = {
    equaxis: {
      isElectron: false,
      platform: "win32",
      tasksGet: async (params) => {
        rpcCalls.push(["tasksGet", params]);
        return { ok: true, graph: sampleGraph };
      },
      tasksUpdate: async (params) => {
        rpcCalls.push(["tasksUpdate", params]);
        return {
          ok: true,
          graph: makeSampleGraph({
            sessionId: params.sessionId,
            revision: 4,
            focus: "联调后端 tasksGet RPC",
            items: sampleGraph.items.map((item) =>
              item.id === params.taskId ? { ...item, ...params.patch } : item
            )
          })
        };
      },
      tasksClear: async (params) => {
        rpcCalls.push(["tasksClear", params]);
        return { ok: true, graph: null };
      }
    }
  };

  try {
    useDesktopStore.setState({
      activeSessionId: "sess-live-1",
      sessions: [{ id: "sess-live-1", path: "/tmp/s1.jsonl", cwd: repoRoot, name: "Live 1", createdAt: "2026-12-05T15:00:00.000Z", updatedAt: "2026-12-05T15:30:00.000Z", messageCount: 1, firstMessage: "hi", isRunning: false, permissionMode: "default" }],
      cwd: repoRoot,
      locale: "zh",
      taskGraphsBySession: {}
    });

    // 1. 收到 agent.event(type="todo_updated") 时实时写入 taskGraphsBySession
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "sess-live-1",
      type: "todo_updated",
      graph: sampleGraph
    });
    assert.equal(useDesktopStore.getState().taskGraphsBySession["sess-live-1"]?.revision, 3);

    // TodoProgressDock 从 Store 消费激活会话任务图
    const liveHtml = renderToStaticMarkup(React.createElement(TodoProgressDock));
    assert.match(liveHtml, /实现 TodoProgressDock 折叠进度条/);
    assert.match(liveHtml, />1\/4</);

    // 2. 调用 updateSessionTask 与 clearSessionTasks 验证 RPC 接线与状态清理
    const updated = await useDesktopStore.getState().updateSessionTask({
      sessionId: "sess-live-1",
      taskId: "t2",
      patch: { status: "completed", evidence: "done" }
    });
    assert.equal(updated?.revision, 4);
    assert.equal(
      useDesktopStore.getState().taskGraphsBySession["sess-live-1"]?.items[1]?.status,
      "completed"
    );

    const cleared = await useDesktopStore.getState().clearSessionTasks("sess-live-1");
    assert.equal(cleared, true);
    assert.equal(useDesktopStore.getState().taskGraphsBySession["sess-live-1"], undefined);

    const loaded = await useDesktopStore.getState().loadSessionTasks("sess-live-1");
    assert.equal(loaded?.revision, 3);

    // 3. 会话已删除时，迟到的 loadSessionTasks 响应不得写回 taskGraphsBySession
    useDesktopStore.setState({ sessions: [], taskGraphsBySession: {} });
    const orphanLoaded = await useDesktopStore.getState().loadSessionTasks("sess-live-1");
    assert.equal(orphanLoaded, null);
    assert.equal(useDesktopStore.getState().taskGraphsBySession["sess-live-1"], undefined);

    assert.equal(rpcCalls.map((c) => c[0]).join(","), "tasksUpdate,tasksClear,tasksGet,tasksGet");
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

test("ChatThreadPane 已接入 TodoProgressDock 且未破坏 MCP App 安全边界", () => {
  const src = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChatThreadPane.tsx"),
    "utf8"
  );
  assert.match(src, /import\s+\{\s*TodoProgressDock\s*\}\s+from\s+"\.\/TodoProgressDock"/);
  assert.match(src, /<TodoProgressDock\b/);
  assert.match(src, /PlanConfirmationCard/);
  assert.match(src, /ChatApprovalsBar/);
});
