import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });

const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: 清理临时构建目录失败不影响测试退出
    }
  }
});

function countLines(content) {
  if (!content) return 0;
  let newlines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) newlines += 1;
  }
  return content.endsWith("\n") ? newlines : newlines + 1;
}

let cachedBundlePromise = null;

async function loadWave2bBundle() {
  if (!cachedBundlePromise) {
    cachedBundlePromise = (async () => {
      const tempDir = fs.mkdtempSync(
        path.join(cacheBaseDir, `equaxis-split-hotspots-wave2b-${process.pid}-`)
      );
      tempDirs.push(tempDir);
      const outfile = path.join(tempDir, "bundle.mjs");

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

      await esbuild({
        stdin: {
          contents: [
            'export { RemoteNodeWorkspace } from "./src/renderer/components/pa/RemoteNodeWorkspace.tsx";',
            'export { extractBasename, formatMessageTime, toApprovalItem, isWarmPoolReadyForCwd, collectVisibleApprovals, parseRemoteModelSelectionKey, buildRemoteProjectOptions, buildRemoteModeOptions, buildRemoteModelOptions, buildRemoteThinkingOptions, resolveRemoteDiffStatusClass, resolveRemoteDiffLineClass } from "./src/renderer/components/pa/workspace/remote-workspace-helpers.ts";',
            'export { ScheduledTasksView, default as ScheduledTasksViewDefault } from "./src/renderer/components/ScheduledTasksView.tsx";',
            'export { CRON_PRESETS, PROMPT_TEMPLATES, makeScheduleId, createEmptyTaskDraft, createEditTaskDraft, validateAndBuildUpsertPayload, buildToggleEnabledPayload, filterScheduledTasks, countEnabledScheduledTasks, sourceBadgeStyle, formatUsd, runStatusBadgeStyle, taskLastStatusBadgeStyle, resolvePatchLineClass } from "./src/renderer/components/schedules/scheduled-tasks-helpers.ts";',
            'export { ScheduledTaskFormModal } from "./src/renderer/components/schedules/ScheduledTaskFormModal.tsx";',
            'export { ScheduledRunHistoryPanel, PatchPreviewBlock } from "./src/renderer/components/schedules/ScheduledRunHistoryPanel.tsx";',
            'export { isValidScheduleExpression } from "./src/shared/schedule-validation.ts";',
            'export { createTranslator } from "./src/renderer/lib/i18n.ts";',
            'export { makePaDiffKey, makePaThreadKey } from "./src/renderer/store/slices/pa-remote-runtime.ts";',
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: {
          ...getProtocolEsbuildAlias(repoRoot)
        },
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "@tanstack/react-virtual",
          "react-markdown",
          "remark-gfm",
          "shiki"
        ],
        loader: { ".css": "empty" },
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });
      return import(pathToFileURL(outfile).href);
    })();
  }
  return cachedBundlePromise;
}

test("拆分后的 2 个热点入口均 <= 500 行、全部新建子模块均 <= 700 行且公开导出 100% 完整", async () => {
  const entryFiles = [
    "desktop/src/renderer/components/pa/RemoteNodeWorkspace.tsx",
    "desktop/src/renderer/components/ScheduledTasksView.tsx"
  ];
  const subFiles = [
    "desktop/src/renderer/components/pa/workspace/remote-workspace-helpers.ts",
    "desktop/src/renderer/components/pa/workspace/useRemoteNodeController.ts",
    "desktop/src/renderer/components/pa/workspace/RemoteNodeHeaderBar.tsx",
    "desktop/src/renderer/components/pa/workspace/RemoteThreadTranscript.tsx",
    "desktop/src/renderer/components/pa/workspace/RemoteApprovalsZone.tsx",
    "desktop/src/renderer/components/pa/workspace/RemoteNodeComposer.tsx",
    "desktop/src/renderer/components/pa/workspace/RemoteSideDrawers.tsx",
    "desktop/src/renderer/components/schedules/scheduled-tasks-helpers.ts",
    "desktop/src/renderer/components/schedules/useScheduledTasksController.ts",
    "desktop/src/renderer/components/schedules/ScheduledTaskFormModal.tsx",
    "desktop/src/renderer/components/schedules/ScheduledTaskCard.tsx",
    "desktop/src/renderer/components/schedules/ScheduledRunHistoryPanel.tsx"
  ];

  for (const rel of entryFiles) {
    const abs = path.join(repoRoot, rel);
    assert.ok(fs.existsSync(abs), `缺少入口文件: ${rel}`);
    const lines = countLines(fs.readFileSync(abs, "utf8"));
    assert.ok(lines > 0 && lines <= 500, `入口文件 ${rel} 行数 (${lines}) 必须严格在 1..500 行以内`);
  }

  for (const rel of subFiles) {
    const abs = path.join(repoRoot, rel);
    assert.ok(fs.existsSync(abs), `缺少拆分子文件: ${rel}`);
    const lines = countLines(fs.readFileSync(abs, "utf8"));
    assert.ok(lines > 0 && lines <= 700, `子文件 ${rel} 行数 (${lines}) 必须严格在 1..700 行以内`);
  }

  const mod = await loadWave2bBundle();
  assert.equal(typeof mod.RemoteNodeWorkspace, "function");
  assert.equal(typeof mod.ScheduledTasksView, "function");
  assert.equal(mod.ScheduledTasksViewDefault, mod.ScheduledTasksView);
});

test("remote-workspace-helpers 路径提取、审批合并去重与防抖、热池匹配、模型键解析及 Diff 高亮行为精确", async () => {
  const {
    extractBasename,
    formatMessageTime,
    toApprovalItem,
    isWarmPoolReadyForCwd,
    collectVisibleApprovals,
    parseRemoteModelSelectionKey,
    buildRemoteProjectOptions,
    buildRemoteModeOptions,
    buildRemoteModelOptions,
    buildRemoteThinkingOptions,
    resolveRemoteDiffStatusClass,
    resolveRemoteDiffLineClass
  } = await loadWave2bBundle();

  assert.equal(extractBasename("D:\\work\\equaxis-agent\\"), "equaxis-agent");
  assert.equal(extractBasename("/home/user/repo///"), "repo");
  assert.equal(extractBasename("   "), "");

  assert.equal(formatMessageTime(0), "");
  assert.equal(formatMessageTime(Number.NaN), "");
  assert.match(formatMessageTime(Date.UTC(2026, 0, 1, 9, 5)), /^\d{2}:\d{2}$/);

  const converted = toApprovalItem({
    id: "ap-1",
    sessionId: "s-1",
    cwd: "/repo",
    toolName: "ask_user",
    risk: "low",
    summary: "Choose target",
    createdAt: "2026-12-20T00:00:00.000Z",
    interactionKind: "ask_user",
    dialogMethod: "select",
    options: ["A", "B"],
    placeholder: "Pick one",
    reason: "Clarification",
    timeoutMs: 0
  });
  assert.equal(converted.status, "pending");
  assert.equal(converted.interactionKind, "ask_user");
  assert.deepEqual(converted.options, ["A", "B"]);
  assert.equal(converted.timeoutMs, 0);

  assert.equal(isWarmPoolReadyForCwd(undefined, "/repo"), false);
  assert.equal(
    isWarmPoolReadyForCwd({ ready: true, warming: false, hits: 1, misses: 0, cwd: "D:\\Work\\Repo\\" }, "d:/work/repo"),
    true
  );
  assert.equal(
    isWarmPoolReadyForCwd({ ready: true, warming: false, hits: 1, misses: 0, cwd: "/other" }, "/repo"),
    false
  );

  const now = 100_000;
  const apSnap = {
    id: "ap-1",
    sessionId: "s-1",
    cwd: "/repo",
    toolName: "bash",
    risk: "high",
    summary: "from-snapshot",
    createdAt: "2026-12-20T00:00:00.000Z"
  };
  const apLiveDup = { ...apSnap, summary: "from-live-duplicate" };
  const apResolved = { ...apSnap, id: "ap-resolved", summary: "just-resolved" };
  const apExpiredWindow = { ...apSnap, id: "ap-old-resolved", sessionId: "s-2", summary: "other-session" };

  assert.deepEqual(
    collectVisibleApprovals({
      isOnline: false,
      pendingApprovals: [apSnap],
      liveApprovals: {},
      recentlyResolvedApprovals: {},
      activeSessionId: "s-1",
      nowMs: now
    }),
    []
  );

  const filtered = collectVisibleApprovals({
    isOnline: true,
    pendingApprovals: [apSnap, apResolved],
    liveApprovals: { "ap-1": apLiveDup, "ap-old-resolved": apExpiredWindow },
    recentlyResolvedApprovals: {
      "ap-resolved": now - 3_000,
      "ap-old-resolved": now - 7_000
    },
    activeSessionId: "s-1",
    nowMs: now
  });
  assert.deepEqual(
    filtered.map((a) => [a.id, a.summary]),
    [["ap-1", "from-snapshot"]]
  );

  // 当当前会话无匹配审批时，回退展示该节点全部未解决审批
  const fallbackAll = collectVisibleApprovals({
    isOnline: true,
    pendingApprovals: [apExpiredWindow],
    liveApprovals: {},
    recentlyResolvedApprovals: { "ap-old-resolved": now - 7_000 },
    activeSessionId: "s-other",
    nowMs: now
  });
  assert.deepEqual(fallbackAll.map((a) => a.id), ["ap-old-resolved"]);

  assert.equal(parseRemoteModelSelectionKey(""), null);
  assert.equal(parseRemoteModelSelectionKey("__default__"), null);
  assert.equal(parseRemoteModelSelectionKey("invalid-no-sep"), null);
  assert.equal(parseRemoteModelSelectionKey("::orphan"), null);
  assert.equal(parseRemoteModelSelectionKey("openai::"), null);
  assert.deepEqual(parseRemoteModelSelectionKey("anthropic::claude-sonnet::fast"), {
    provider: "anthropic",
    modelId: "claude-sonnet::fast"
  });

  assert.deepEqual(
    buildRemoteProjectOptions([{ name: "", path: "D:\\work\\demo\\" }]),
    [{ value: "D:\\work\\demo\\", label: "demo", description: "D:\\work\\demo\\" }]
  );
  assert.ok(buildRemoteModeOptions("zh").some((m) => m.value === "plan"));
  assert.equal(buildRemoteModelOptions([], "Default").length, 1);
  assert.deepEqual(
    buildRemoteThinkingOptions(undefined).map((o) => o.value),
    ["off", "minimal", "low", "medium", "high"]
  );
  assert.deepEqual(
    buildRemoteThinkingOptions(["low", "high"]).map((o) => o.value),
    ["low", "high"]
  );

  assert.match(resolveRemoteDiffStatusClass("D"), /status-danger/);
  assert.match(resolveRemoteDiffStatusClass("??"), /status-ok/);
  assert.match(resolveRemoteDiffStatusClass("M"), /status-warn/);
  assert.match(resolveRemoteDiffLineClass("+added"), /diff-add/);
  assert.match(resolveRemoteDiffLineClass("+++ b/file.ts"), /text-secondary/);
  assert.match(resolveRemoteDiffLineClass("-removed"), /diff-del/);
  assert.match(resolveRemoteDiffLineClass("--- a/file.ts"), /text-secondary/);
  assert.match(resolveRemoteDiffLineClass("@@ -1,2 +1,3 @@"), /accent-primary/);
});

test("scheduled-tasks-helpers Cron 预设、表单校验、运行元数据保留、启停构建与过滤逻辑准确", async () => {
  const {
    CRON_PRESETS,
    PROMPT_TEMPLATES,
    makeScheduleId,
    createEmptyTaskDraft,
    createEditTaskDraft,
    validateAndBuildUpsertPayload,
    buildToggleEnabledPayload,
    filterScheduledTasks,
    countEnabledScheduledTasks,
    sourceBadgeStyle,
    formatUsd,
    runStatusBadgeStyle,
    taskLastStatusBadgeStyle,
    resolvePatchLineClass,
    isValidScheduleExpression
  } = await loadWave2bBundle();

  assert.ok(CRON_PRESETS.length >= 5);
  for (const preset of CRON_PRESETS) {
    assert.equal(
      isValidScheduleExpression(preset.expr),
      true,
      `预设表达式必须合法: ${preset.expr}`
    );
  }
  assert.ok(PROMPT_TEMPLATES.length >= 3);
  assert.match(makeScheduleId(), /^sched-/);

  const emptyDraft = createEmptyTaskDraft("D:\\work\\repo");
  assert.equal(emptyDraft.editingId, null);
  assert.equal(emptyDraft.targetCwd, "D:\\work\\repo");
  assert.equal(emptyDraft.isolatedWorktree, true);
  assert.equal(emptyDraft.enforceIsolatedWorktree, false);

  const missing = validateAndBuildUpsertPayload(emptyDraft, "D:\\work\\repo");
  assert.deepEqual(missing, { ok: false, errorKey: "vm.scheduled.missingFields" });

  const invalidCron = validateAndBuildUpsertPayload(
    { ...emptyDraft, name: "Audit", schedule: "not a cron", prompt: "check" },
    "D:\\work\\repo"
  );
  assert.deepEqual(invalidCron, { ok: false, errorKey: "vm.scheduled.invalidSchedule" });

  const invalidBudget = validateAndBuildUpsertPayload(
    { ...emptyDraft, name: "Audit", schedule: "0 9 * * 1-5", prompt: "check", maxBudgetUsdInput: "-0.5" },
    "D:\\work\\repo"
  );
  assert.deepEqual(invalidBudget, { ok: false, errorKey: "vm.scheduled.invalidBudget" });

  const existingTask = {
    id: "sched-existing",
    name: "Old Name",
    schedule: "0 9 * * 1-5",
    prompt: "old prompt",
    cwd: "D:\\work\\repo",
    isolatedWorktree: false,
    enforceIsolatedWorktree: true,
    enabled: true,
    source: "desktop",
    maxBudgetUsd: 0.25,
    lastRunAt: "2026-12-19T09:00:00.000Z",
    lastStatus: "ok",
    lastError: undefined,
    nextRunAt: "2026-12-20T09:00:00.000Z",
    totalCostUsd: 1.2345,
    runCount: 4,
    lastCostUsd: 0.12,
    lastWorktreeBranch: "equaxis/sched-1"
  };

  const editDraft = createEditTaskDraft(existingTask, "D:\\fallback");
  assert.equal(editDraft.isolatedWorktree, true, "enforceIsolatedWorktree=true 应自动勾选 isolatedWorktree");
  assert.equal(editDraft.maxBudgetUsdInput, "0.25");

  const built = validateAndBuildUpsertPayload(
    {
      ...editDraft,
      name: "  New Audit  ",
      prompt: "  Run checks  ",
      isolatedWorktree: false,
      enforceIsolatedWorktree: true,
      maxBudgetUsdInput: "0.123456789"
    },
    "D:\\fallback",
    existingTask
  );
  assert.equal(built.ok, true);
  assert.equal(built.payload.id, "sched-existing");
  assert.equal(built.payload.name, "New Audit");
  assert.equal(built.payload.isolatedWorktree, true);
  assert.equal(built.payload.maxBudgetUsd, 0.123457);
  assert.equal(built.payload.totalCostUsd, 1.2345);
  assert.equal(built.payload.runCount, 4);
  assert.equal(built.payload.lastWorktreeBranch, "equaxis/sched-1");

  const toggled = buildToggleEnabledPayload({
    ...existingTask,
    maxBudgetUsd: 0,
    totalCostUsd: 0,
    runCount: 0,
    lastCostUsd: 0
  });
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.maxBudgetUsd, 0);
  assert.equal(toggled.totalCostUsd, 0);
  assert.equal(toggled.runCount, 0);
  assert.equal(toggled.lastCostUsd, 0);

  const list = [existingTask, { ...existingTask, id: "sched-2", enabled: false }];
  assert.equal(countEnabledScheduledTasks(list), 1);
  assert.deepEqual(filterScheduledTasks(list, "all").map((t) => t.id), ["sched-existing", "sched-2"]);
  assert.deepEqual(filterScheduledTasks(list, "enabled").map((t) => t.id), ["sched-existing"]);
  assert.deepEqual(filterScheduledTasks(list, "paused").map((t) => t.id), ["sched-2"]);

  assert.equal(formatUsd(undefined), "$0.0000");
  assert.equal(formatUsd(-1), "$0.0000");
  assert.equal(formatUsd(Number.NaN), "$0.0000");
  assert.equal(formatUsd(0.5), "$0.5000");

  assert.match(sourceBadgeStyle("desktop"), /accent-primary/);
  assert.match(sourceBadgeStyle("goal"), /status-warn/);
  assert.match(sourceBadgeStyle("routine"), /status-ok/);
  assert.match(runStatusBadgeStyle("ok"), /status-ok/);
  assert.match(runStatusBadgeStyle("budget_exceeded"), /status-warn/);
  assert.match(runStatusBadgeStyle("error"), /status-danger/);
  assert.match(taskLastStatusBadgeStyle("ok"), /status-ok/);
  assert.match(taskLastStatusBadgeStyle("error"), /status-danger/);
  assert.match(taskLastStatusBadgeStyle("running"), /status-warn/);
  assert.match(resolvePatchLineClass("diff --git a/x b/x"), /accent-primary/);
  assert.match(resolvePatchLineClass("+line"), /diff-add/);
  assert.match(resolvePatchLineClass("-line"), /diff-del/);
});

test("RemoteNodeWorkspace 桌面态、Web 态、对话流、审批卡片与 Diff 抽屉 SSR 渲染完整", async (t) => {
  const {
    RemoteNodeWorkspace,
    makePaDiffKey,
    makePaThreadKey,
    useDesktopStore
  } = await loadWave2bBundle();

  const prevState = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(prevState, true));

  const nodeId = "node-alpha";
  const cwd = "D:\\work\\remote-app";
  const sessionId = "rsess-1";
  const threadKey = makePaThreadKey(nodeId, sessionId);
  const diffKey = makePaDiffKey(nodeId, cwd);

  // 1. 欢迎页 + 桌面态
  useDesktopStore.setState({
    locale: "zh",
    paActiveNodeId: nodeId,
    paError: null,
    paDiffOpen: false,
    paFilesOpen: false,
    paSelectedProjectByNode: { [nodeId]: cwd },
    paActiveSessionByNode: { [nodeId]: null },
    paThreadsByKey: {},
    paDiffByKey: {},
    paLiveApprovalsByNode: {},
    paResolvingApprovalIds: {},
    paRecentlyResolvedApprovals: {},
    paModelsByNode: {
      [nodeId]: {
        models: [
          { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet", reasoning: true, thinkingLevels: ["low", "high"] }
        ],
        loading: false
      }
    },
    paSelectedModelByNode: { [nodeId]: { provider: "anthropic", modelId: "claude-sonnet" } },
    paPermissionModeByNode: { [nodeId]: "plan" },
    paThinkingLevelByNode: { [nodeId]: "high" },
    paDraftByKey: {},
    paState: {
      config: {
        configured: true,
        nodeId: "local",
        nodeName: "Local",
        relayUrl: "wss://relay.example",
        hasToken: true,
        tokenMask: "****",
        projects: [],
        autoConnectNode: true,
        autoConnectClient: true
      },
      local: {
        nodeConnected: true,
        nodeConnecting: false,
        nodeLastError: null,
        clientConnected: true,
        clientConnecting: false,
        clientLastError: null,
        nodeId: "local",
        nodeName: "Local",
        relayUrl: "wss://relay.example",
        configured: true,
        runningSessionsCount: 0,
        warmPool: { ready: false, warming: false, hits: 0, misses: 0 }
      },
      fleet: {
        connected: true,
        offlineQueue: [],
        nodes: [
          {
            nodeId,
            name: "Mac Studio",
            platform: "darwin",
            online: true,
            projects: [{ name: "remote-app", path: cwd }],
            runningCount: 1,
            pendingApprovalCount: 2,
            warmPool: { ready: true, warming: false, hits: 3, misses: 0, cwd },
            sessions: [
              {
                sessionId,
                cwd,
                status: "running",
                isRunning: true,
                elapsedMs: 1200,
                pendingApprovalCount: 2
              }
            ],
            pendingApprovals: [
              {
                id: "ap-bash",
                sessionId,
                cwd,
                toolName: "bash",
                risk: "high",
                summary: "rm -rf ./tmp-build",
                createdAt: "2026-12-20T00:00:00.000Z"
              },
              {
                id: "ap-ask",
                sessionId,
                cwd,
                toolName: "ask_user",
                risk: "low",
                summary: "Deploy to staging?",
                createdAt: "2026-12-20T00:00:01.000Z",
                interactionKind: "ask_user",
                dialogMethod: "confirm"
              }
            ]
          }
        ]
      }
    }
  });

  const welcomeHtml = renderToStaticMarkup(React.createElement(RemoteNodeWorkspace));
  assert.ok(welcomeHtml.includes('data-testid="remote-node-workspace"'));
  assert.ok(welcomeHtml.includes('data-testid="remote-back-local-btn"'));
  assert.ok(welcomeHtml.includes('data-testid="remote-composer-input"'));
  assert.ok(welcomeHtml.includes('data-testid="remote-send-btn"'));
  assert.ok(welcomeHtml.includes("Mac Studio"));

  // 2. Web 模式 + 活动线程 + 内联审批 + Diff 抽屉 + 错误条
  useDesktopStore.setState({
    paError: "Transient relay warning",
    paDiffOpen: true,
    paActiveSessionByNode: { [nodeId]: { sessionId, sessionFile: "/tmp/s.jsonl", cwd } },
    paThreadsByKey: {
      [threadKey]: {
        nodeId,
        sessionId,
        sessionFile: "/tmp/s.jsonl",
        cwd,
        total: 5,
        loadedStart: 2,
        hasMore: true,
        loadingHistory: false,
        loadingOlder: false,
        loadedOnce: true,
        isRunning: true,
        streaming: true,
        permissionMode: "plan",
        model: { provider: "anthropic", id: "claude-sonnet" },
        messages: [
          { id: "m1", role: "user", text: "Inspect diff", timestamp: 1700000000000 },
          { id: "m2", role: "system", text: "Switched to plan mode", timestamp: 1700000001000 },
          {
            id: "m3",
            role: "assistant",
            text: "Checking repository state.",
            timestamp: 1700000002000,
            modelLabel: "claude-sonnet",
            planPending: true,
            streaming: true
          }
        ]
      }
    },
    paDiffByKey: {
      [diffKey]: {
        loading: false,
        selectedFile: "src/index.ts",
        overview: {
          branch: "feat/split-wave2b",
          files: [{ path: "src/index.ts", status: "M", added: 12, removed: 4 }]
        },
        patches: {
          "src/index.ts": {
            patch: "@@ -1,2 +1,3 @@\n-oldLine\n+newLine",
            truncated: true,
            totalBytes: 1024,
            loading: false
          }
        }
      }
    }
  });

  const activeWebHtml = renderToStaticMarkup(
    React.createElement(RemoteNodeWorkspace, {
      webMode: true,
      sidebarCollapsed: true,
      onOpenSidebar: () => {},
      onExpandSidebar: () => {}
    })
  );
  assert.ok(activeWebHtml.includes('data-testid="web-open-sidebar-btn"'));
  assert.ok(activeWebHtml.includes('data-testid="web-expand-sidebar-btn"'));
  assert.equal(activeWebHtml.includes('data-testid="remote-back-local-btn"'), false);
  assert.ok(activeWebHtml.includes('role="alert"'));
  assert.ok(activeWebHtml.includes("Transient relay warning"));
  assert.ok(activeWebHtml.includes('data-testid="remote-load-older-btn"'));
  assert.ok(activeWebHtml.includes('data-testid="remote-approvals-zone"'));
  assert.ok(activeWebHtml.includes("rm -rf ./tmp-build"));
  assert.ok(activeWebHtml.includes('data-testid="remote-abort-btn"'));
  assert.ok(activeWebHtml.includes('data-testid="remote-diff-drawer"'));
  assert.ok(activeWebHtml.includes("feat/split-wave2b"));
  assert.ok(activeWebHtml.includes('data-testid="remote-diff-preview-file-src/index.ts"'));
  assert.ok(activeWebHtml.includes("+newLine"));
});

test("ScheduledTasksView、表单面板与运行历史 Patch 审计面板 SSR 渲染完整", async (t) => {
  const {
    ScheduledTasksView,
    ScheduledTaskFormModal,
    ScheduledRunHistoryPanel,
    createEmptyTaskDraft,
    createTranslator,
    useDesktopStore
  } = await loadWave2bBundle();

  const prevState = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(prevState, true));

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\work\\demo",
    recentWorkspaces: ["D:\\work\\demo", "D:\\work\\other"],
    scheduledTasks: [
      {
        id: "sched-1",
        name: "Nightly Security Sweep",
        schedule: "0 2 * * *",
        prompt: "Run security audit",
        cwd: "D:\\work\\demo",
        isolatedWorktree: true,
        enforceIsolatedWorktree: true,
        enabled: true,
        source: "desktop",
        maxBudgetUsd: 0.5,
        maxTotalBudgetUsd: 5.0,
        pauseReason: "manual",
        lastStatus: "error",
        lastError: "Assertion failed",
        lastRunAt: "2026-12-19T02:00:00.000Z",
        nextRunAt: "2026-12-20T02:00:00.000Z",
        runCount: 3,
        totalCostUsd: 0.42,
        lastWorktreeBranch: "equaxis/sched-nightly"
      }
    ]
  });

  const viewHtml = renderToStaticMarkup(React.createElement(ScheduledTasksView));
  assert.ok(viewHtml.includes("Nightly Security Sweep"));
  assert.ok(viewHtml.includes("0 2 * * *"));
  assert.ok(viewHtml.includes("Assertion failed"));
  assert.ok(viewHtml.includes("equaxis/sched-nightly"));
  assert.ok(viewHtml.includes('role="switch"'));
  assert.ok(viewHtml.includes('aria-expanded="false"'));

  const translator = createTranslator("en");
  const invalidFormHtml = renderToStaticMarkup(
    React.createElement(ScheduledTaskFormModal, {
      locale: "en",
      t: translator,
      cwd: "D:\\work\\demo",
      recentWorkspaces: ["D:\\work\\demo", "D:\\work\\other"],
      draft: {
        ...createEmptyTaskDraft("D:\\work\\demo"),
        name: "Broken Cron",
        schedule: "bad-cron"
      },
      saving: false,
      onUpdateDraft: () => {},
      onPickDirectory: () => {},
      onClose: () => {},
      onSubmit: () => {}
    })
  );
  assert.ok(invalidFormHtml.includes('aria-invalid="true"'));
  assert.ok(invalidFormHtml.includes('id="scheduled-max-budget-usd"'));
  assert.ok(invalidFormHtml.includes("D:\\work\\other"));

  const historyHtml = renderToStaticMarkup(
    React.createElement(ScheduledRunHistoryPanel, {
      t: translator,
      historyLoading: false,
      historyData: {
        totalRuns: 1,
        totalCostUsd: 0.0812,
        runs: [
          {
            runId: "run-42",
            taskId: "sched-1",
            taskName: "Nightly Security Sweep",
            cwd: "D:\\work\\demo",
            startedAt: "2026-12-19T02:00:00.000Z",
            finishedAt: "2026-12-19T02:01:00.000Z",
            durationMs: 60000,
            status: "budget_exceeded",
            isolatedWorktree: true,
            worktreeBranch: "equaxis/run-42",
            costUsd: 0.0812,
            budgetUsdLimit: 0.08,
            inputTokens: 1200,
            outputTokens: 350,
            changedFilesCount: 2,
            diffStat: "src/app.ts | 4 ++--",
            patchPreview: "diff --git a/src/app.ts b/src/app.ts\n-old\n+new",
            error: "Budget exceeded"
          }
        ]
      },
      expandedPatchRunIds: { "run-42": true },
      onReload: () => {},
      onTogglePatch: () => {}
    })
  );
  assert.ok(historyHtml.includes("$0.0812"));
  assert.ok(historyHtml.includes("equaxis/run-42"));
  assert.ok(historyHtml.includes("Budget exceeded"));
  assert.ok(historyHtml.includes("diff --git a/src/app.ts b/src/app.ts"));
  assert.ok(historyHtml.includes("+new"));
});
