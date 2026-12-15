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
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-swarm-ui-test-${process.pid}-`));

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
              'export { SwarmOverviewPane } from "./src/renderer/components/SwarmOverviewPane.tsx";',
              'export { SwarmOverviewHeader } from "./src/renderer/components/swarm/SwarmPlanSection.tsx";',
              'export { SwarmRosterList } from "./src/renderer/components/swarm/SwarmRosterList.tsx";',
              'export { SwarmBoardFeed } from "./src/renderer/components/swarm/SwarmBoardFeed.tsx";',
              'export { SwarmWorktreeDrawer } from "./src/renderer/components/swarm/SwarmWorktreeDrawer.tsx";',
              'export { PixelBeeAvatar, getBeeVisualProfile } from "./src/renderer/components/swarm/PixelBeeAvatar.tsx";',
              'export { SwarmHiveGraph } from "./src/renderer/components/swarm/SwarmHiveGraph.tsx";',
              'export { SwarmMessageActionBanner, SwarmWorkerSessionBanner, isSwarmToolName } from "./src/renderer/components/swarm/SwarmLaunchCard.tsx";',
              'export { SessionSidebar } from "./src/renderer/components/SessionSidebar.tsx";',
              'export { SidebarSwarmBucket } from "./src/renderer/components/sidebar/SidebarSwarmBucket.tsx";',
              'export { SwarmMiniContent } from "./src/renderer/components/mini-rail/SwarmMiniContent.tsx";',
              'export { parseSwarmWorkerSession, findSessionForSwarmWorker, findReturnMainSession, resolveSessionActiveSwarm, filterSwarmsForSession, collectActiveSwarmInfoBySession } from "./src/renderer/lib/swarm-sessions.ts";',
              'export { buildSidebarProjectGroups } from "./src/renderer/lib/sidebar-projects.ts";',
              'export { computeDropTarget, getZoneLabel } from "./src/renderer/lib/pane-drop-target.ts";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { createSwarmSlice } from "./src/renderer/store/slices/swarm-slice.ts";',
              'export { SWARM_RPC_METHODS } from "./src/shared/rpc/domains/swarm.ts";'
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

function makeSampleSwarm(overrides = {}) {
  return {
    swarmId: "swarm-wave2-demo",
    cwd: repoRoot,
    title: "Wave 2 Swarm 并行攻坚",
    status: "active",
    headSeq: 4,
    totalCostUsd: 0.1425,
    budgetUsd: 2.0,
    costBrakeTriggered: false,
    updatedAt: "2026-12-06T00:20:00.000Z",
    plan: {
      title: "Equaxis Swarm 四联交互控制台",
      objective: "并行落地协议路由、Store 状态机与桌面交互工作台",
      threads: [
        { id: "th-1", title: "协议与事件路由", status: "completed", owner: "parser", summary: "swarm.update 规范化通过" },
        { id: "th-2", title: "四联交互看板 UI", status: "in_progress", owner: "ui-builder", summary: "渲染 Worker 与 Board" }
      ]
    },
    workers: [
      {
        name: "parser",
        state: "waiting",
        model: "anthropic/claude-sonnet-4-5",
        workspaceMode: "worktree",
        worktreeBranch: "swarm/parser-feat",
        dirty: true,
        changedFilesCount: 3,
        addedLines: 96,
        removedLines: 14,
        totalCostUsd: 0.0812,
        turns: 5,
        taskSummary: "完成协议解析与单测",
        parent: "coordinator",
        depth: 1
      },
      {
        name: "ui-builder",
        state: "working",
        model: "magpie/auto/glm-5.3-flash",
        workspaceMode: "inherit",
        totalCostUsd: 0.0413,
        turns: 3,
        waitingOn: ["parser"],
        taskSummary: "构建 SwarmOverviewPane 组件",
        parent: "coordinator",
        depth: 1
      },
      {
        name: "verifier",
        state: "stopped",
        model: "openai/gpt-4.1",
        workspaceMode: "inherit",
        totalCostUsd: 0.02,
        turns: 1,
        taskSummary: "待命核验构建产物"
      },
      {
        name: "legacy-helper",
        state: "killed",
        model: "openai/gpt-4.1-mini",
        workspaceMode: "inherit",
        parent: "parser",
        depth: 2,
        totalCostUsd: 0
      }
    ],
    board: [
      {
        seq: 1,
        swarmId: "swarm-wave2-demo",
        agent: "coordinator",
        text: "@parser 请先行完成协议类型定义并在完成时同步 @ui-builder",
        time: "2026-12-06T00:10:00.000Z",
        mentions: ["parser", "ui-builder"],
        msgKind: "brief"
      },
      {
        seq: 2,
        swarmId: "swarm-wave2-demo",
        agent: "parser",
        text: "@ui-builder [done] 协议类型已合入，请开始构建看板",
        time: "2026-12-06T00:15:00.000Z",
        mentions: ["ui-builder"],
        msgKind: "done"
      }
    ],
    ...overrides
  };
}

function makeSampleDiff(overrides = {}) {
  return {
    ok: true,
    swarmId: "swarm-wave2-demo",
    workerName: "parser",
    worktreeBranch: "swarm/parser-feat",
    baseBranch: "main",
    dirty: true,
    hasConflicts: false,
    conflictFiles: [],
    added: 2,
    removed: 1,
    files: [
      {
        path: "desktop/src/shared/protocol/swarm.ts",
        status: "modified",
        added: 2,
        removed: 1,
        binary: false,
        hunks: [
          {
            header: "@@ -1,3 +1,4 @@",
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 4,
            lines: [
              { type: "context", oldLine: 1, newLine: 1, content: "export type SwarmWorkerState =" },
              { type: "del", oldLine: 2, newLine: null, content: '  | "idle";' },
              { type: "add", oldLine: null, newLine: 2, content: '  | "working"' },
              { type: "add", oldLine: null, newLine: 3, content: '  | "waiting";' }
            ]
          }
        ]
      }
    ],
    ...overrides
  };
}

test("800 行基线棘轮与关键文件行数限制全部严格达标", () => {
  const codeWorkspaceLines = readLinesCount("desktop/src/renderer/components/CodeWorkspace.tsx");
  const protocolLines = readLinesCount("desktop/src/shared/protocol.ts");
  const miniRailLines = readLinesCount("desktop/src/renderer/components/MiniPaneRail.tsx");
  const sessionSliceLines = readLinesCount("desktop/src/renderer/store/slices/session-slice.ts");
  const routerLines = readLinesCount("desktop/src/main/equaxis-event-router.ts");

  assert.ok(codeWorkspaceLines <= 1668, `CodeWorkspace.tsx (${codeWorkspaceLines}) 必须 <= 1668`);
  assert.ok(protocolLines <= 1679, `protocol.ts (${protocolLines}) 必须 <= 1679`);
  assert.ok(miniRailLines <= 1493, `MiniPaneRail.tsx (${miniRailLines}) 必须 <= 1493`);
  assert.ok(sessionSliceLines <= 2063, `session-slice.ts (${sessionSliceLines}) 必须 <= 2063`);
  assert.ok(routerLines < 400, `equaxis-event-router.ts (${routerLines}) 必须 < 400`);

  const limits = [
    ["desktop/src/shared/protocol/swarm.ts", 220],
    ["desktop/src/shared/rpc/domains/swarm.ts", 120],
    ["desktop/src/renderer/store/slices/swarm-slice.ts", 240],
    ["desktop/src/renderer/lib/pane-drop-target.ts", 220],
    ["desktop/src/renderer/components/SwarmOverviewPane.tsx", 350],
    ["desktop/src/renderer/components/SessionSidebar.tsx", 800],
    ["desktop/src/renderer/components/ComposerBox.tsx", 800],
    ["desktop/src/renderer/components/swarm/PixelBeeAvatar.tsx", 800],
    ["desktop/src/renderer/components/swarm/SwarmHiveGraph.tsx", 800],
    ["desktop/src/renderer/components/swarm/SwarmLaunchCard.tsx", 800],
    ["desktop/src/renderer/components/swarm/SwarmRosterList.tsx", 800],
    ["desktop/src/renderer/components/swarm/SwarmPlanSection.tsx", 800],
    ["desktop/src/renderer/components/swarm/SwarmBoardFeed.tsx", 800],
    ["desktop/src/renderer/components/swarm/SwarmWorktreeDrawer.tsx", 800],
    ["desktop/src/renderer/components/sidebar/SidebarSwarmBucket.tsx", 800],
    ["desktop/src/renderer/components/workspace/WorkspaceRightMenu.tsx", 800],
    ["desktop/src/renderer/lib/swarm-sessions.ts", 800]
  ];
  for (const [relPath, maxLimit] of limits) {
    const lines = readLinesCount(relPath);
    assert.ok(lines > 0 && lines < maxLimit, `${relPath} (${lines}) 必须在 1..${maxLimit - 1} 行以内`);
  }

  const rightMenuSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "workspace", "WorkspaceRightMenu.tsx"),
    "utf8"
  );
  assert.equal(/<select[\s>]/i.test(rightMenuSrc), false, "WorkspaceRightMenu 严禁使用原生 <select>");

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

test("CodeWorkspace 懒加载 SwarmOverviewPane 且抽离后的 computeDropTarget 工作正常", async () => {
  const codeWorkspaceSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "CodeWorkspace.tsx"),
    "utf8"
  );
  assert.equal(
    /^\s*import\s+\{[^}]*\bSwarmOverviewPane\b/m.test(codeWorkspaceSrc),
    false,
    "CodeWorkspace.tsx 不得静态导入 SwarmOverviewPane"
  );
  assert.match(codeWorkspaceSrc, /const\s+SwarmOverviewPane\s*=\s*React\.lazy\(/);
  assert.match(codeWorkspaceSrc, /case\s+"swarm":/);
  assert.match(codeWorkspaceSrc, /workspace-swarm-toggle-btn/);

  const { uiMod } = await loadCompiledModules();
  const { computeDropTarget, getZoneLabel } = uiMod;
  const fakeContainer = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 })
  };
  const paneEls = new Map([
    ["chat", { getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 800, width: 500, height: 800 }) }]
  ]);
  const rootLeft = computeDropTarget(10, 400, "swarm", fakeContainer, paneEls);
  assert.equal(rootLeft?.zone, "root-left");
  assert.equal(getZoneLabel("center", "zh"), "交换两个面板位置");
  const centerChat = computeDropTarget(250, 400, "swarm", fakeContainer, paneEls);
  assert.equal(centerChat?.targetPane, "chat");
  assert.equal(centerChat?.zone, "center");
});

test("equaxis-event-router 正式路由 swarm.update 与 swarm.board_message 并经 PiRpcAdapter 派发", async (t) => {
  const { routerMod, adapterMod } = await loadCompiledModules();
  const { routeEquaxisStatusEvent, EQUAXIS_EVENT_STATUS_KEY, EQUAXIS_EVENT_STATUS_PREFIX } = routerMod;
  const { PiRpcAdapter } = adapterMod;

  const dummyDecoder = {
    EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: EQUAXIS_EVENT_STATUS_KEY,
    parseStructuredApprovalStatus: () => null
  };

  const sample = makeSampleSwarm();
  const encodedUpdate = `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({
    version: 1,
    kind: "swarm.update",
    swarmId: sample.swarmId,
    title: sample.title,
    status: sample.status,
    workers: sample.workers,
    plan: sample.plan,
    headSeq: sample.headSeq,
    totalCostUsd: sample.totalCostUsd
  })}`;
  const routedUpdate = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: encodedUpdate,
    sessionId: "sess-swarm-1",
    approvalDecoder: dummyDecoder
  });
  assert.equal(routedUpdate.route, "agent_event");
  assert.equal(routedUpdate.event.type, "swarm_updated");
  assert.equal(routedUpdate.event.overview.swarmId, "swarm-wave2-demo");
  assert.equal(routedUpdate.event.overview.workers.length, 4);

  const encodedMsg = `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({
    version: 1,
    kind: "swarm.board_message",
    swarmId: sample.swarmId,
    seq: 3,
    agent: "ui-builder",
    text: "@verifier UI 构建完成，请验证",
    mentions: ["verifier"],
    msgKind: "done"
  })}`;
  const routedMsg = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: encodedMsg,
    sessionId: "sess-swarm-1",
    approvalDecoder: dummyDecoder
  });
  assert.equal(routedMsg.route, "agent_event");
  assert.equal(routedMsg.event.type, "swarm_board_message");
  assert.equal(routedMsg.event.swarmId, "swarm-wave2-demo");
  assert.equal(routedMsg.event.message.seq, 3);

  // 缺 swarmId 且 workers 非数组的畸形 swarm.update 严格按 invalid 丢弃
  const invalidUpdate = routeEquaxisStatusEvent({
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: `${EQUAXIS_EVENT_STATUS_PREFIX}${JSON.stringify({ version: 1, kind: "swarm.update", workers: 2 })}`,
    sessionId: "sess-swarm-1",
    approvalDecoder: dummyDecoder
  });
  assert.equal(invalidUpdate.route, "invalid");

  // PiRpcAdapter 端到端转发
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

  await adapter.start({ sessionId: "sess-swarm-rpc", cwd: repoRoot, permissionMode: "default" });
  listener?.({
    type: "extension_ui_request",
    id: "st-swarm-1",
    method: "setStatus",
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: encodedUpdate
  });
  listener?.({
    type: "extension_ui_request",
    id: "st-swarm-2",
    method: "setStatus",
    statusKey: EQUAXIS_EVENT_STATUS_KEY,
    statusText: encodedMsg
  });

  assert.equal(emitted.some((e) => e.type === "swarm_updated"), true);
  assert.equal(emitted.some((e) => e.type === "swarm_board_message"), true);
});

test("SwarmOverviewPane SSR 验证空态、多 Worker 活跃态、消息板与 Worktree 冲突预检态", async () => {
  const { uiMod } = await loadCompiledModules();
  const { SwarmOverviewPane, SwarmWorktreeDrawer, SWARM_RPC_METHODS } = uiMod;

  assert.deepEqual(
    [...SWARM_RPC_METHODS],
    [
      "swarmList",
      "swarmOverview",
      "swarmBoardRead",
      "swarmPost",
      "swarmSwitchModel",
      "swarmKillWorker",
      "swarmWorktreeDiff",
      "swarmWorktreeMerge"
    ]
  );

  // 1. 空态验证（含多右侧分屏窄宽溢出保护）
  const emptyHtml = renderToStaticMarkup(
    React.createElement(SwarmOverviewPane, { overview: null, locale: "zh" })
  );
  assert.match(emptyHtml, /data-testid="swarm-overview-pane"/);
  assert.match(emptyHtml, /data-testid="swarm-empty-state"/);
  assert.match(emptyHtml, /data-testid="swarm-refresh-btn"/);
  assert.match(emptyHtml, /data-testid="swarm-overview-pane"[^>]*max-w-full[^>]*min-w-0/);
  assert.match(emptyHtml, /data-testid="swarm-empty-state"[^>]*overflow-hidden/);
  assert.match(emptyHtml, /data-testid="swarm-refresh-btn"[^>]*max-w-full/);
  assert.match(emptyHtml, /data-testid="swarm-refresh-btn"[^>]*aria-label=/);

  // 2. 多 Worker 活跃态 + 预算熔断 + Diff 抽屉无冲突态
  const activeHtml = renderToStaticMarkup(
    React.createElement(SwarmOverviewPane, {
      overview: makeSampleSwarm({ costBrakeTriggered: true }),
      diff: makeSampleDiff(),
      locale: "zh"
    })
  );
  for (const testId of [
    "swarm-overview-pane",
    "swarm-plan-section",
    "swarm-cost-badge",
    "swarm-cost-brake-banner",
    "swarm-roster-list",
    "swarm-worker-card-parser",
    "swarm-worker-state-parser",
    "swarm-worker-model-parser",
    "swarm-worker-branch-parser",
    "swarm-worker-cost-parser",
    "swarm-inspect-diff-parser",
    "swarm-kill-worker-parser",
    "swarm-worker-card-ui-builder",
    "swarm-worker-card-verifier",
    "swarm-killed-history-toggle",
    "swarm-board-feed",
    "swarm-board-head-seq",
    "swarm-board-msg-1",
    "swarm-board-msg-2",
    "swarm-board-input",
    "swarm-board-send-btn",
    "swarm-worktree-drawer",
    "swarm-worktree-conflict-banner",
    "swarm-merge-worktree-btn"
  ]) {
    assert.ok(activeHtml.includes(`data-testid="${testId}"`), `缺少 data-testid="${testId}"`);
  }
  assert.equal(
    activeHtml.includes('data-testid="swarm-worker-card-legacy-helper"'),
    false,
    "默认应隐藏已终止(killed)历史 Worker 卡片"
  );
  assert.match(activeHtml, /等待唤醒/);
  assert.match(activeHtml, /执行中/);
  assert.match(activeHtml, /已休眠/);
  assert.match(activeHtml, /查看已结束历史 \(1\)/);
  assert.match(activeHtml, /swarm\/parser-feat/);

  // 3. Worktree 有冲突态：列出冲突文件并禁用安全合入按钮
  const conflictHtml = renderToStaticMarkup(
    React.createElement(SwarmWorktreeDrawer, {
      diff: makeSampleDiff({ hasConflicts: true, conflictFiles: ["desktop/src/shared/protocol.ts"] }),
      locale: "zh",
      onClose: () => {},
      onRefreshDiff: () => {},
      onMergeWorktree: () => {}
    })
  );
  assert.match(conflictHtml, /desktop\/src\/shared\/protocol\.ts/);
  assert.match(conflictHtml, /data-testid="swarm-merge-worktree-btn"[^>]*disabled/);
});

test("useDesktopStore swarm-slice 实时消费 swarm_updated / swarm_board_message 与 RPC 控制动作", async () => {
  const { uiMod } = await loadCompiledModules();
  const { useDesktopStore } = uiMod;

  const sample = makeSampleSwarm();
  const sampleDiff = makeSampleDiff();
  const prevWindow = globalThis.window;
  const rpcCalls = [];

  globalThis.window = {
    equaxis: {
      isElectron: false,
      platform: "win32",
      swarmList: async () => {
        rpcCalls.push("swarmList");
        return { ok: true, swarms: [sample] };
      },
      swarmOverview: async (params) => {
        rpcCalls.push(`swarmOverview:${params.swarmId}`);
        return { ok: true, overview: sample };
      },
      swarmPost: async (params) => {
        rpcCalls.push(`swarmPost:${params.text}`);
        return {
          ok: true,
          message: {
            seq: 5,
            swarmId: params.swarmId,
            agent: "human",
            text: params.text,
            mentions: ["verifier"],
            msgKind: "human",
            time: "2026-12-06T00:25:00.000Z"
          }
        };
      },
      swarmSwitchModel: async (params) => {
        rpcCalls.push(`swarmSwitchModel:${params.workerName}:${params.model}`);
        return {
          ok: true,
          overview: makeSampleSwarm({
            workers: sample.workers.map((w) =>
              w.name === params.workerName ? { ...w, model: params.model } : w
            )
          })
        };
      },
      swarmKillWorker: async (params) => {
        rpcCalls.push(`swarmKillWorker:${params.workerName}:${Boolean(params.force)}`);
        return params.force
          ? { ok: true }
          : { ok: false, blockedByDirty: true, error: "Worktree has uncommitted changes" };
      },
      swarmWorktreeDiff: async (params) => {
        rpcCalls.push(`swarmWorktreeDiff:${params.workerName}`);
        return sampleDiff;
      },
      swarmWorktreeMerge: async (params) => {
        rpcCalls.push(`swarmWorktreeMerge:${params.workerName}`);
        return {
          ok: true,
          merged: true,
          swarmId: params.swarmId,
          workerName: params.workerName,
          commitSha: "abcdef123456"
        };
      }
    }
  };

  try {
    useDesktopStore.setState({
      cwd: repoRoot,
      locale: "zh",
      swarmsById: {},
      activeSwarmId: null,
      selectedWorkerDiff: null,
      swarmError: null
    });

    // 1. 消费流式 swarm_updated 与 swarm_board_message
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "sess-live",
      type: "swarm_updated",
      overview: sample
    });
    assert.equal(useDesktopStore.getState().activeSwarmId, "swarm-wave2-demo");

    useDesktopStore.getState().handleAgentEvent({
      sessionId: "sess-live",
      type: "swarm_board_message",
      swarmId: "swarm-wave2-demo",
      message: {
        seq: 4,
        swarmId: "swarm-wave2-demo",
        agent: "verifier",
        text: "@coordinator 校验通过",
        time: "2026-12-06T00:22:00.000Z"
      }
    });
    const boardAfterEvent = useDesktopStore.getState().swarmsById["swarm-wave2-demo"]?.board ?? [];
    assert.equal(boardAfterEvent.length, 3);
    assert.equal(boardAfterEvent[2].seq, 4);

    // 2. 人类直发介入、热切模型、Kill 脏区保护、Diff 与安全合入
    const posted = await useDesktopStore.getState().postSwarmMessage({
      swarmId: "swarm-wave2-demo",
      text: "@verifier 请重跑 build"
    });
    assert.equal(posted?.seq, 5);

    const switched = await useDesktopStore.getState().switchSwarmWorkerModel({
      swarmId: "swarm-wave2-demo",
      workerName: "ui-builder",
      model: "anthropic/claude-opus-4"
    });
    assert.equal(
      switched?.workers.find((w) => w.name === "ui-builder")?.model,
      "anthropic/claude-opus-4"
    );

    const blockedKill = await useDesktopStore.getState().killSwarmWorker({
      swarmId: "swarm-wave2-demo",
      workerName: "parser"
    });
    assert.equal(blockedKill.ok, false);
    assert.equal(blockedKill.blockedByDirty, true);

    const diffRes = await useDesktopStore.getState().loadSwarmWorktreeDiff({
      swarmId: "swarm-wave2-demo",
      workerName: "parser"
    });
    assert.equal(diffRes?.ok, true);
    assert.equal(useDesktopStore.getState().selectedWorkerDiff?.worktreeBranch, "swarm/parser-feat");

    const mergeRes = await useDesktopStore.getState().mergeSwarmWorktree({
      swarmId: "swarm-wave2-demo",
      workerName: "parser"
    });
    assert.equal(mergeRes?.merged, true);
    assert.ok(rpcCalls.includes("swarmWorktreeMerge:parser"));
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

test("PixelBeeAvatar 差异化视觉、SwarmHiveGraph 蜂巢视图、SwarmLaunchCard 与侧边栏 Swarm 子会话隔离", async () => {
  const { uiMod } = await loadCompiledModules();
  const {
    PixelBeeAvatar,
    getBeeVisualProfile,
    SwarmOverviewPane,
    SwarmMessageActionBanner,
    SwarmWorkerSessionBanner,
    isSwarmToolName,
    SidebarSwarmBucket,
    parseSwarmWorkerSession,
    findSessionForSwarmWorker,
    findReturnMainSession,
    buildSidebarProjectGroups
  } = uiMod;

  // 1. Coordinator 为皇冠蜂王，同组连号 Worker 颜色/配饰均不相同
  const queen = getBeeVisualProfile("coordinator");
  assert.equal(queen.isQueen, true);
  assert.equal(queen.accessory, "crown");
  assert.equal(queen.paletteId, "queen");

  const beeNames = ["snake-engine-1", "snake-engine-2", "snake-visual-1", "snake-audio-1", "verifier"];
  const profiles = beeNames.map((n) => getBeeVisualProfile(n));
  assert.notEqual(profiles[0].paletteId, profiles[1].paletteId);
  assert.notEqual(profiles[0].accessory, profiles[1].accessory);
  assert.ok(new Set(profiles.map((p) => `${p.paletteId}:${p.accessory}`)).size >= 4);

  const killedBeeHtml = renderToStaticMarkup(
    React.createElement(PixelBeeAvatar, { name: "verifier", state: "killed", size: 24, framed: true })
  );
  assert.match(killedBeeHtml, /data-testid="pixel-bee-verifier"/);
  assert.match(killedBeeHtml, /grayscale/);

  // 2. 蜂巢关系图与团队协调者卡片 SSR 验证
  const graphHtml = renderToStaticMarkup(
    React.createElement(SwarmOverviewPane, {
      overview: makeSampleSwarm(),
      locale: "zh",
      initialTab: "graph"
    })
  );
  assert.match(graphHtml, /data-testid="swarm-hive-graph"/);
  assert.match(graphHtml, /data-testid="swarm-graph-mode-hive"/);
  assert.match(graphHtml, /data-testid="pixel-bee-coordinator"/);
  assert.match(graphHtml, /<polygon /);

  // 3. 对话流「打开 Swarm UI」直达卡片与子会话顶部防迷路条
  assert.equal(isSwarmToolName("swarm"), true);
  assert.equal(isSwarmToolName("swarm_wait"), true);
  assert.equal(isSwarmToolName("read"), false);

  const launchHtml = renderToStaticMarkup(
    React.createElement(SwarmMessageActionBanner, {
      isZh: true,
      tools: [
        {
          id: "t-swarm-1",
          name: "swarm",
          status: "done",
          argsSummary: '{"action":"add","swarmId":"swarm-wave2-demo","name":"snake-engine-1"}'
        }
      ]
    })
  );
  assert.match(launchHtml, /data-testid="chat-swarm-launch-card"/);
  assert.match(launchHtml, /data-testid="chat-open-swarm-ui-btn"/);
  assert.match(launchHtml, /打开 Swarm UI/);

  const parsedWorker = parseSwarmWorkerSession({
    id: "sess-bee-1",
    name: 'You are "snake-visual-2" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
    firstMessage: 'You are "snake-visual-2" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).'
  });
  assert.deepEqual(parsedWorker, {
    workerName: "snake-visual-2",
    swarmId: "default",
    parent: "coordinator",
    depth: 1
  });

  const workerBannerHtml = renderToStaticMarkup(
    React.createElement(SwarmWorkerSessionBanner, {
      parsed: parsedWorker,
      returnTarget: {
        id: "main-sess-1",
        path: "/tmp/main.jsonl",
        cwd: repoRoot,
        createdAt: "2026-12-06T00:00:00Z",
        updatedAt: "2026-12-06T00:10:00Z"
      },
      isZh: true,
      onReturnMain: () => {}
    })
  );
  assert.match(workerBannerHtml, /data-testid="swarm-worker-session-banner"/);
  assert.match(workerBannerHtml, /@snake-visual-2/);
  assert.match(workerBannerHtml, /data-testid="swarm-worker-return-main-btn"/);

  // 4. 侧边栏过滤隔离 Swarm Worker 会话并收敛进 SidebarSwarmBucket
  const mixedSessions = [
    {
      id: "main-sess-1",
      path: path.join(repoRoot, ".pi/s-main.jsonl"),
      cwd: repoRoot,
      name: "帮我开swarm做一个高端的贪吃蛇",
      firstMessage: "帮我开swarm做一个高端的贪吃蛇",
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:20:00Z",
      isRunning: false
    },
    {
      id: "swarm-default-snake-visual-2",
      path: path.join(repoRoot, ".pi/s-bee1.jsonl"),
      cwd: repoRoot,
      name: 'You are "snake-visual-2" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
      firstMessage: 'You are "snake-visual-2" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
      createdAt: "2026-12-06T00:01:00Z",
      updatedAt: "2026-12-06T00:19:00Z",
      isRunning: true
    }
  ];
  const groups = buildSidebarProjectGroups({
    registeredProjects: [
      { id: "proj-1", path: repoRoot, name: "equaxis-agent", exists: true, pinned: false, lastOpenedAt: Date.now() }
    ],
    sessions: mixedSessions,
    activeCwd: repoRoot,
    sessionGroupBy: "project",
    isZh: true
  });
  assert.equal(groups[0]?.items.length, 1);
  assert.equal(groups[0]?.items[0]?.id, "main-sess-1");
  assert.equal(groups[0]?.totalCount, 1);
  assert.equal(groups[0]?.swarmItems?.length, 1);
  assert.equal(groups[0]?.swarmRunningCount, 1);
  assert.equal(
    findSessionForSwarmWorker(mixedSessions, { name: "snake-visual-2" }, "default")?.id,
    "swarm-default-snake-visual-2"
  );

  const bucketClosedHtml = renderToStaticMarkup(
    React.createElement(SidebarSwarmBucket, {
      groupKey: "proj-1",
      swarmItems: groups[0].swarmItems,
      activeSessionId: "main-sess-1",
      isZh: true,
      onSelectSession: () => {}
    })
  );
  assert.match(bucketClosedHtml, /data-testid="sidebar-swarm-bucket-proj-1"/);
  assert.equal(bucketClosedHtml.includes("sidebar-swarm-item-"), false, "默认应折叠不直接展开");

  const bucketOpenHtml = renderToStaticMarkup(
    React.createElement(SidebarSwarmBucket, {
      groupKey: "proj-1",
      swarmItems: groups[0].swarmItems,
      activeSessionId: "swarm-default-snake-visual-2",
      isZh: true,
      onSelectSession: () => {}
    })
  );
  assert.match(bucketOpenHtml, /data-testid="sidebar-swarm-item-swarm-default-snake-visual-2"/);
  assert.match(bucketOpenHtml, /@snake-visual-2/);

  // 5. 从 Worktree 蜜蜂会话返回主对话应剥离 worktree 后缀命中主项目会话
  const wtReturnTarget = findReturnMainSession(
    [
      {
        id: "other-proj-sess",
        path: "/other/s.jsonl",
        cwd: "C:\\Users\\EDY\\other-repo",
        createdAt: "2026-12-06T00:00:00Z",
        updatedAt: "2026-12-07T12:00:00Z"
      },
      {
        id: "workspace-main-sess",
        path: "/wm/s.jsonl",
        cwd: "C:\\Users\\EDY\\workspace-main",
        createdAt: "2026-12-06T00:00:00Z",
        updatedAt: "2026-12-07T08:00:00Z"
      }
    ],
    {
      id: "swarm-default-math-worker",
      cwd: "C:\\Users\\EDY\\workspace-main\\.pi\\runtime\\worktrees\\default-math-worker"
    }
  );
  assert.equal(wtReturnTarget?.id, "workspace-main-sess");
});

test("SwarmHiveGraph 独立 Worker 自动分簇且单簇不重叠，SwarmRosterList 防重叠与 SessionSidebar 不再挂载侧栏 Swarm 桶", async () => {
  const { uiMod } = await loadCompiledModules();
  const { SwarmOverviewPane, SwarmHiveGraph, SwarmRosterList } = uiMod;

  // 1. SessionSidebar 不再挂载 SidebarSwarmBucket 收纳 Swarm Worker 子对话
  const sidebarSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "SessionSidebar.tsx"),
    "utf8"
  );
  assert.equal(sidebarSrc.includes("SidebarSwarmBucket"), false, "SessionSidebar 不应再挂载 SidebarSwarmBucket 收纳 Swarm 子会话");

  // 2. <= 3 个独立命名 Worker（math-worker / greeter-worker）各自成簇，不再挤进同一「其他」六边形
  const twoWorkersSwarm = makeSampleSwarm({
    swarmId: "default",
    plan: undefined,
    workers: [
      { name: "math-worker", state: "working", workspaceMode: "worktree" },
      { name: "greeter-worker", state: "working", workspaceMode: "worktree" }
    ],
    board: []
  });
  const twoClustersHtml = renderToStaticMarkup(
    React.createElement(SwarmOverviewPane, {
      overview: twoWorkersSwarm,
      locale: "zh",
      initialTab: "graph"
    })
  );
  assert.equal(twoClustersHtml.includes(">其他<"), false, "2 个独立 Worker 不应合并进同一「其他」簇");
  assert.match(twoClustersHtml, />math-worker</);
  assert.match(twoClustersHtml, />greeter-worker</);
  const twoClusterPolygons = [...twoClustersHtml.matchAll(/<polygon points="([^"]+)" fill="var\(--bg-canvas\)"/g)].map(
    (m) => m[1]
  );
  assert.equal(twoClusterPolygons.length, 3, "应渲染 2 个 Worker 簇六边形 + 1 个 Coordinator 六边形");
  assert.equal(twoClustersHtml.includes("min-h-[290px]"), false, "蜂巢图画布不应因 min-h 造成 SVG 与 HTML 偏移");

  // 3. 单簇场景下（count === 1）顶部六边形与 Coordinator 六边形严格无垂直重叠
  const singleClusterHtml = renderToStaticMarkup(
    React.createElement(SwarmHiveGraph, {
      overview: makeSampleSwarm({
        swarmId: "default",
        plan: undefined,
        workers: [{ name: "solo-worker", state: "working" }],
        board: []
      }),
      locale: "zh"
    })
  );
  const singleHexPolygons = [...singleClusterHtml.matchAll(/<polygon points="([^"]+)" fill="var\(--bg-canvas\)"/g)].map(
    (m) =>
      m[1]
        .split(" ")
        .map((pair) => pair.split(",").map(Number))
        .map(([x, y]) => ({ x, y }))
  );
  assert.equal(singleHexPolygons.length, 2);
  const clusterMaxY = Math.max(...singleHexPolygons[0].map((p) => p.y));
  const coordMinY = Math.min(...singleHexPolygons[1].map((p) => p.y));
  assert.ok(coordMinY > clusterMaxY, `单簇底部 (${clusterMaxY}) 必须严格高于 Coordinator 顶部 (${coordMinY})`);

  // 4. SwarmRosterList 模型下拉框采用独立顶行 + 操作按钮 wrap，杜绝与「对话」按钮文字重叠
  const rosterHtml = renderToStaticMarkup(
    React.createElement(SwarmRosterList, {
      workers: [{ name: "math-worker", state: "working", workspaceMode: "worktree", totalCostUsd: 0 }],
      availableModels: [{ provider: "magpie", id: "deepseek-v4", name: "DeepSeek V4" }],
      locale: "zh",
      onSwitchModel: () => {},
      onInspectDiff: () => {},
      onKillWorker: () => {},
      onOpenWorkerSession: () => {},
      hasWorkerSession: () => true
    })
  );
  assert.match(rosterHtml, /flex flex-col gap-2 border-t/);
  assert.match(rosterHtml, /w-full min-w-0 flex-1/);
  assert.match(rosterHtml, /flex flex-wrap items-center justify-end gap-1\.5/);
  assert.match(rosterHtml, />终止</);
});

test("PR-5 Swarm UX 修复：Worktree 失败态不绿显、Tabs 横向滚动、+N 分组、本地化计数、错误可关闭与切项目清空", async () => {
  const { uiMod } = await loadCompiledModules();
  const { renderToStaticMarkup } = await import("react-dom/server");
  const React = await import("react");
  const { SwarmOverviewPane, SwarmWorktreeDrawer, SwarmHiveGraph, useDesktopStore } = uiMod;

  // 1) SwarmWorktreeDrawer 当 ok=false 且存在 error 时绝不渲染绿色 preflightPassed 横幅
  const errDrawerHtml = renderToStaticMarkup(
    React.createElement(SwarmWorktreeDrawer, {
      diff: makeSampleDiff({ ok: false, error: "git merge-tree failed", hasConflicts: false, conflictFiles: [] }),
      locale: "zh",
      onClose: () => {},
      onRefreshDiff: () => {},
      onMergeWorktree: () => {}
    })
  );
  assert.match(errDrawerHtml, /git merge-tree failed/);
  assert.doesNotMatch(errDrawerHtml, /data-testid="swarm-worktree-conflict-banner"/);

  // 2) SwarmViewTabs 带 overflow-x-auto；SwarmHiveGraph 超 6 组展示 +N 且默认过滤 killed 历史成员；swarm-error-banner 带关闭按钮
  const manyWorkers = Array.from({ length: 8 }, (_, idx) => [
    { name: `group${idx + 1}-1`, state: idx === 0 ? "stopped" : "working" },
    { name: `group${idx + 1}-2`, state: "waiting" }
  ])
    .flat()
    .concat([{ name: "dead-legacy", state: "killed" }]);
  const bigSwarm = makeSampleSwarm({
    swarmId: "swarm-big",
    plan: undefined,
    workers: manyWorkers
  });
  const hiveBigHtml = renderToStaticMarkup(React.createElement(SwarmHiveGraph, { overview: bigSwarm, locale: "zh" }));
  assert.match(hiveBigHtml, /data-testid="swarm-hive-overflow-badge"[^>]*>\+2</);
  assert.match(hiveBigHtml, /已完成 1\/16/);
  assert.equal(hiveBigHtml.includes("dead-legacy"), false, "SwarmHiveGraph 默认应过滤已终止(killed)历史成员");

  // 2b) SwarmMessageActionBanner 与 SwarmMiniContent 默认过滤 killed 成员并在全为 killed 时回退空态
  const { SwarmMessageActionBanner, SwarmMiniContent } = uiMod;
  const sampleWithKilled = makeSampleSwarm();
  useDesktopStore.setState({
    locale: "zh",
    swarmsById: { [sampleWithKilled.swarmId]: sampleWithKilled },
    activeSwarmId: sampleWithKilled.swarmId,
    activeSessionId: null
  });
  const bannerFilteredHtml = renderToStaticMarkup(
    React.createElement(SwarmMessageActionBanner, {
      locale: "zh",
      tools: [
        {
          id: "t-swarm-filter",
          name: "swarm",
          status: "done",
          argsSummary: '{"action":"status","swarmId":"swarm-wave2-demo"}'
        }
      ]
    })
  );
  assert.equal(bannerFilteredHtml.includes("legacy-helper"), false, "SwarmMessageActionBanner 不应渲染 killed 头像");
  assert.match(bannerFilteredHtml, />2\/3</);

  const miniFilteredHtml = renderToStaticMarkup(
    React.createElement(SwarmMiniContent, { locale: "zh", onRestore: () => {} })
  );
  assert.ok(miniFilteredHtml.includes("@parser"));
  assert.equal(miniFilteredHtml.includes("legacy-helper"), false, "SwarmMiniContent 不应展示 killed 成员");

  const onlyKilledSwarm = makeSampleSwarm({
    swarmId: "swarm-only-killed",
    workers: [{ name: "legacy-helper", state: "killed" }]
  });
  useDesktopStore.setState({
    swarmsById: { [onlyKilledSwarm.swarmId]: onlyKilledSwarm },
    activeSwarmId: onlyKilledSwarm.swarmId,
    activeSessionId: null
  });
  const miniEmptyHtml = renderToStaticMarkup(
    React.createElement(SwarmMiniContent, { locale: "zh", onRestore: () => {} })
  );
  assert.match(miniEmptyHtml, /暂无活跃 Swarm 编排/);
  assert.equal(miniEmptyHtml.includes("legacy-helper"), false);

  useDesktopStore.setState({
    cwd: "/ws-a",
    locale: "zh",
    swarmsById: { "swarm-big": bigSwarm },
    activeSwarmId: "swarm-big",
    swarmError: "stale swarm err",
    selectedWorkerDiff: makeSampleDiff()
  });
  const paneErrHtml = renderToStaticMarkup(React.createElement(SwarmOverviewPane, { overview: bigSwarm, locale: "zh" }));
  assert.match(paneErrHtml, /data-testid="swarm-view-tabs"[^>]*overflow-x-auto/);
  assert.match(paneErrHtml, /data-testid="swarm-error-banner"/);
  assert.match(paneErrHtml, /data-testid="swarm-error-dismiss-btn"/);

  // 3) clearSwarmError 与后继成功动作自动清除 swarmError；switchWorkspace 清空全部 Swarm 缓存
  useDesktopStore.getState().clearSwarmError();
  assert.equal(useDesktopStore.getState().swarmError, null);
  const prevWin = globalThis.window;
  globalThis.window = {
    equaxis: new Proxy(
      {
        isElectron: false,
        platform: "win32",
        swarmPost: async (params) => ({
          ok: true,
          message: {
            seq: 1,
            swarmId: params.swarmId,
            agent: "human",
            text: params.text,
            time: "2026-12-08T00:00:00.000Z"
          }
        })
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (typeof prop === "symbol") return undefined;
          return async () => ({ ok: true, sessions: [], files: [], tree: [], swarms: [], config: {} });
        }
      }
    )
  };
  try {
    useDesktopStore.setState({ swarmError: "old error" });
    await useDesktopStore.getState().postSwarmMessage({ swarmId: "swarm-big", text: "ping @w1-1" });
    assert.equal(useDesktopStore.getState().swarmError, null);

    await useDesktopStore.getState().switchWorkspace("/ws-b");
    const afterWs = useDesktopStore.getState();
    assert.deepEqual(afterWs.swarmsById, {});
    assert.equal(afterWs.activeSwarmId, null);
    assert.equal(afterWs.selectedWorkerDiff, null);
    assert.equal(afterWs.swarmError, null);
  } finally {
    globalThis.window = prevWin;
  }
});

test("Swarm 顶栏窄屏防压扁样式、新对话按会话隔离 Swarm 与 loadSwarmsList 不跨会话抢占 activeSwarmId", async () => {
  const { uiMod } = await loadCompiledModules();
  const {
    SwarmOverviewHeader,
    SwarmOverviewPane,
    SwarmMiniContent,
    resolveSessionActiveSwarm,
    filterSwarmsForSession,
    useDesktopStore
  } = uiMod;

  // 1) SwarmOverviewHeader 多 Swarm 窄屏防压扁样式：标题组 min-w-[160px]、下拉 min-w-[110px] + overflow-hidden、活跃数胶囊 whitespace-nowrap shrink-0
  const stoppedSwarmA = makeSampleSwarm({
    swarmId: "s-old-a",
    sessionId: "sess-old",
    title: "Swarm A",
    workers: [
      { name: "w1", state: "stopped" },
      { name: "w2", state: "stopped" },
      { name: "w3", state: "stopped" }
    ]
  });
  const stoppedSwarmB = makeSampleSwarm({
    swarmId: "s-old-b",
    sessionId: "sess-old",
    title: "Swarm B",
    workers: [{ name: "w4", state: "stopped" }]
  });
  const narrowHeaderHtml = renderToStaticMarkup(
    React.createElement(SwarmOverviewHeader, {
      activeSwarm: stoppedSwarmA,
      swarmList: [stoppedSwarmA, stoppedSwarmB],
      viewTab: "overview",
      locale: "zh",
      swarmLoading: false,
      onSelectSwarm: () => {},
      onChangeTab: () => {},
      onRefresh: () => {}
    })
  );
  assert.match(narrowHeaderHtml, /flex min-w-\[160px\] flex-1 items-center gap-2/);
  assert.match(narrowHeaderHtml, /min-w-\[110px\] max-w-\[220px\] flex-1/);
  assert.match(narrowHeaderHtml, /overflow-hidden/);
  assert.match(narrowHeaderHtml, /shrink-0 whitespace-nowrap[^>]*>0\/3 活跃/);

  // 2) 新建对话按会话严格隔离：存在旧会话含 3 个 stopped 小蜜蜂的 Swarm 时，新会话应视为空态，切回旧会话则恢复
  const swarmsById = {
    [stoppedSwarmA.swarmId]: stoppedSwarmA,
    [stoppedSwarmB.swarmId]: stoppedSwarmB
  };
  assert.equal(
    resolveSessionActiveSwarm({
      swarmsById,
      activeSwarmId: null,
      activeSessionId: "sess-brand-new",
      sessions: []
    }),
    null,
    "新对话没有所属 Swarm 时不得跨会话回退显示其他会话的 Swarm"
  );
  assert.deepEqual(
    filterSwarmsForSession({
      swarmsById,
      activeSessionId: "sess-brand-new",
      sessions: []
    }),
    []
  );
  const resolvedOld = resolveSessionActiveSwarm({
    swarmsById,
    activeSwarmId: null,
    activeSessionId: "sess-old",
    sessions: []
  });
  assert.equal(resolvedOld?.swarmId, "s-old-a");

  useDesktopStore.setState({
    cwd: repoRoot,
    locale: "zh",
    models: [],
    sessions: [
      { id: "sess-brand-new", path: "/tmp/new.jsonl", cwd: repoRoot, createdAt: "", updatedAt: "" },
      { id: "sess-old", path: "/tmp/old.jsonl", cwd: repoRoot, createdAt: "", updatedAt: "" }
    ],
    activeSessionId: "sess-brand-new",
    swarmsById,
    activeSwarmId: null
  });
  const newSessionPaneHtml = renderToStaticMarkup(React.createElement(SwarmOverviewPane, { locale: "zh" }));
  assert.match(newSessionPaneHtml, /data-testid="swarm-empty-state"/);
  const newSessionMiniHtml = renderToStaticMarkup(
    React.createElement(SwarmMiniContent, { locale: "zh", onRestore: () => {} })
  );
  assert.match(newSessionMiniHtml, /暂无活跃 Swarm 编排/);

  useDesktopStore.setState({ activeSessionId: "sess-old", activeSwarmId: null });
  const oldSessionPaneHtml = renderToStaticMarkup(React.createElement(SwarmOverviewPane, { locale: "zh" }));
  assert.doesNotMatch(oldSessionPaneHtml, /data-testid="swarm-empty-state"/);
  assert.match(oldSessionPaneHtml, /0\/3 活跃/);

  // 3) loadSwarmsList 拉取其他会话历史 Swarm 时不污染当前新会话的 activeSwarmId
  const prevWin = globalThis.window;
  globalThis.window = {
    equaxis: {
      isElectron: false,
      platform: "win32",
      swarmList: async () => ({ ok: true, swarms: [stoppedSwarmA, stoppedSwarmB] })
    }
  };
  try {
    useDesktopStore.setState({
      cwd: repoRoot,
      activeSessionId: "sess-brand-new",
      swarmsById: {},
      activeSwarmId: null
    });
    await useDesktopStore.getState().loadSwarmsList(repoRoot);
    const st = useDesktopStore.getState();
    assert.equal(st.activeSwarmId, null, "loadSwarmsList 不应为新对话强行选中其他会话的 Swarm");
    assert.equal(Object.keys(st.swarmsById).length, 2);
  } finally {
    globalThis.window = prevWin;
  }
});

test("collectActiveSwarmInfoBySession 精确匹配主会话 Swarm 后台活跃态且 SessionSidebar 渲染脉冲圆点与计数徽章", async () => {
  const sidebarSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "SessionSidebar.tsx"),
    "utf8"
  );
  const sidebarLines = countFileLines(sidebarSrc);
  assert.ok(sidebarLines < 800, `SessionSidebar.tsx (${sidebarLines}) 必须严格 < 800 行`);
  assert.ok(sidebarSrc.includes("collectActiveSwarmInfoBySession"));
  assert.ok(sidebarSrc.includes("session-swarm-badge-"));
  assert.ok(sidebarSrc.includes("sx.sidebar.swarmRunningTitle"));
  assert.ok(sidebarSrc.includes("sx.sidebar.swarmWorkingBadge"));

  const { uiMod } = await loadCompiledModules();
  const { collectActiveSwarmInfoBySession, SessionSidebar, useDesktopStore } = uiMod;

  const projA = path.join(repoRoot, "proj-a");
  const projB = path.join(repoRoot, "proj-b");
  const sessions = [
    {
      id: "sess-direct-owner-001",
      path: path.join(projA, "s1.jsonl"),
      cwd: projA,
      name: "Refactor auth",
      firstMessage: "Refactor auth flow",
      createdAt: "2026-12-14T09:00:00.000Z",
      updatedAt: "2026-12-14T10:00:00.000Z",
      messageCount: 4,
      isRunning: false,
      permissionMode: "default"
    },
    {
      id: "abcdef123456-suffix",
      path: path.join(projA, "s2.jsonl"),
      cwd: projA,
      name: "Build parser",
      firstMessage: "Build parser",
      createdAt: "2026-12-14T08:00:00.000Z",
      updatedAt: "2026-12-14T09:30:00.000Z",
      messageCount: 2,
      isRunning: false,
      permissionMode: "default"
    },
    {
      id: "sess-worker-001",
      path: path.join(projB, "w1.jsonl"),
      cwd: projB,
      name: 'You are "worker-1" in Equaxis Swarm "default"',
      firstMessage: 'You are "worker-1" in Equaxis Swarm "default"',
      createdAt: "2026-12-14T11:00:00.000Z",
      updatedAt: "2026-12-14T11:30:00.000Z",
      messageCount: 1,
      isRunning: true,
      permissionMode: "default"
    },
    {
      id: "sess-temp-new",
      path: path.join(projB, "temp.jsonl"),
      cwd: projB,
      name: "Session sess-tem",
      firstMessage: "",
      createdAt: "2026-12-14T12:00:00.000Z",
      updatedAt: "2026-12-14T12:00:00.000Z",
      messageCount: 0,
      isRunning: false,
      permissionMode: "default"
    },
    {
      id: "sess-projb-main",
      path: path.join(projB, "main.jsonl"),
      cwd: projB,
      name: "Implement billing API",
      firstMessage: "Implement billing API",
      createdAt: "2026-12-14T09:00:00.000Z",
      updatedAt: "2026-12-14T10:30:00.000Z",
      messageCount: 6,
      isRunning: false,
      permissionMode: "default"
    }
  ];

  const swarmsById = {
    "swarm-explicit": makeSampleSwarm({
      swarmId: "swarm-explicit",
      cwd: projA,
      sessionId: "sess-direct-owner-001",
      workers: [
        { name: "w1", state: "working" },
        { name: "w2", state: "working" },
        { name: "w3", state: "waiting" },
        { name: "old", state: "killed" }
      ]
    }),
    "s-abcdef123456": makeSampleSwarm({
      swarmId: "s-abcdef123456",
      cwd: projA,
      sessionId: undefined,
      workers: [{ name: "w4", state: "working" }]
    }),
    "s-idle-only": makeSampleSwarm({
      swarmId: "s-idle-only",
      cwd: projA,
      sessionId: "sess-unused",
      workers: [{ name: "w5", state: "waiting" }]
    }),
    default: makeSampleSwarm({
      swarmId: "default",
      cwd: projB,
      sessionId: undefined,
      workers: [{ name: "worker-1", state: "working" }]
    })
  };

  const activeMap = collectActiveSwarmInfoBySession(swarmsById, sessions);
  assert.deepEqual(activeMap.get("sess-direct-owner-001"), {
    swarmId: "swarm-explicit",
    workingCount: 2,
    totalWorkers: 3
  });
  assert.deepEqual(activeMap.get("abcdef123456-suffix"), {
    swarmId: "s-abcdef123456",
    workingCount: 1,
    totalWorkers: 1
  });
  // projB 仅有一个 default Swarm：跳过 worker 与临时标题会话，保守归属普通非临时会话
  assert.deepEqual(activeMap.get("sess-projb-main"), {
    swarmId: "default",
    workingCount: 1,
    totalWorkers: 1
  });
  assert.equal(activeMap.has("sess-worker-001"), false);
  assert.equal(activeMap.has("sess-temp-new"), false);

  // 若 projB 存在多于一个 Swarm，则停止对 default 做保守猜测
  const multiSwarmProjB = {
    ...swarmsById,
    "s-another-b": makeSampleSwarm({
      swarmId: "s-another-b",
      cwd: projB,
      sessionId: "other-session-id",
      workers: [{ name: "w-stopped", state: "stopped" }]
    })
  };
  const conservativeMap = collectActiveSwarmInfoBySession(multiSwarmProjB, sessions);
  assert.equal(conservativeMap.has("sess-projb-main"), false);

  // SessionSidebar SSR：当主会话 !session.isRunning 但后台存在 working worker 时保持脉冲灯 + Swarm · 2 徽章
  const realDir = fs.mkdtempSync(path.join(cacheDir, "sidebar-proj-"));
  const activeSession = {
    id: "sess-sidebar-live",
    path: path.join(realDir, "main.jsonl"),
    cwd: realDir,
    name: "Sidebar Swarm Keepalive",
    firstMessage: "Run swarm",
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: new Date().toISOString(),
    messageCount: 3,
    isRunning: false,
    permissionMode: "default"
  };
  useDesktopStore.setState({
    locale: "zh",
    cwd: realDir,
    topMode: "code",
    sidebarView: "sessions",
    sessionFilter: "active",
    sessionGroupBy: "project",
    registeredProjects: [{ id: "p-live", path: realDir, name: "LiveProj", exists: true, pinned: false, lastOpenedAt: Date.now() }],
    sessions: [activeSession],
    activeSessionId: activeSession.id,
    splitSessionId: null,
    sessionMeta: {},
    approvals: [],
    backgroundTasks: null,
    paActiveNodeId: "local",
    paState: null,
    swarmsById: {
      "swarm-live": makeSampleSwarm({
        swarmId: "swarm-live",
        cwd: realDir,
        sessionId: activeSession.id,
        workers: [
          { name: "w1", state: "working" },
          { name: "w2", state: "working" },
          { name: "w3", state: "waiting" }
        ]
      })
    }
  });

  const liveSidebarHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.match(liveSidebarHtml, /data-testid="session-running-dot-sess-sidebar-live"[^>]*title="Swarm 后台运行中（2 工作中）"/);
  assert.match(liveSidebarHtml, /animate-pulse rounded-full/);
  assert.match(liveSidebarHtml, /data-testid="session-swarm-badge-sess-sidebar-live"[^>]*>Swarm · 2</);

  // 当所有 worker 转入 waiting（workingCount === 0）且 !session.isRunning 时，不再显示脉冲灯与 Swarm 徽章
  useDesktopStore.setState({
    swarmsById: {
      "swarm-live": makeSampleSwarm({
        swarmId: "swarm-live",
        cwd: realDir,
        sessionId: activeSession.id,
        workers: [{ name: "w1", state: "waiting" }]
      })
    }
  });
  const idleSidebarHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.doesNotMatch(idleSidebarHtml, /data-testid="session-running-dot-sess-sidebar-live"/);
  assert.doesNotMatch(idleSidebarHtml, /data-testid="session-swarm-badge-sess-sidebar-live"/);
});
