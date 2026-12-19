import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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

let cachedBundlePromise = null;

async function loadHotspotBundle() {
  if (!cachedBundlePromise) {
    cachedBundlePromise = (async () => {
      const tempDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-split-hotspots-${process.pid}-`));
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
      const xtermStubPlugin = {
        name: "xterm-ssr-stub",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^@xterm\// }, (args) => ({
            path: args.path,
            namespace: "xterm-ssr-stub"
          }));
          buildApi.onLoad({ filter: /.*/, namespace: "xterm-ssr-stub" }, () => ({
            contents:
              "export class Terminal {} export class FitAddon {} export class WebglAddon {} export class SearchAddon {} export class WebLinksAddon {}",
            loader: "js"
          }));
        }
      };
      await esbuild({
        stdin: {
          contents: [
            'export { ProjectDetailTab, SessionsGovernanceTab, canRestoreProjectForSession } from "./src/renderer/components/settings/ProjectsAndSessionsTabs.tsx";',
            'export { countGovernanceEntries, filterGovernanceEntries, formatShortTime, resolveDefaultReassignTarget } from "./src/renderer/components/settings/projects/sessions-governance-helpers.ts";',
            'export { ChatModeView, ChatMessageItem, default as ChatModeViewDefault } from "./src/renderer/components/ChatModeView.tsx";',
            'export { ChatModePlanBanner, resolveSplitCompareGeometry } from "./src/renderer/components/chat/ChatModeChrome.tsx";',
            'export { TerminalPane, readTerminalClipboardText, writeTerminalClipboardText } from "./src/renderer/components/TerminalPane.tsx";',
            'export { computeEffectiveTerminalFontSize } from "./src/renderer/components/terminal/useTerminalSurfaceSync.ts";',
            'export { computeTerminalMoreMenuPosition } from "./src/renderer/components/terminal/useTerminalPaneController.ts";',
            'export { CodeWorkspace } from "./src/renderer/components/CodeWorkspace.tsx";',
            'export { computeDockDialogPosition, getPaneMeta, resolveValidMaximizedPane, summarizeWorkspaceSwarm } from "./src/renderer/components/workspace/workspace-pane-helpers.tsx";',
            'export { createTranslator } from "./src/renderer/lib/i18n.ts";',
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
        plugins: [zustandWrapperPlugin, xtermStubPlugin],
        logLevel: "silent"
      });
      return import(pathToFileURL(outfile).href);
    })();
  }
  return cachedBundlePromise;
}

test("拆分后的 4 个热点入口与全部新建子模块均严格 <= 800 行且公开导出完整", async () => {
  const checkedFiles = [
    "desktop/src/renderer/components/settings/ProjectsAndSessionsTabs.tsx",
    "desktop/src/renderer/components/settings/projects/sessions-governance-helpers.ts",
    "desktop/src/renderer/components/settings/projects/useProjectDetailController.ts",
    "desktop/src/renderer/components/settings/projects/ProjectDetailHeader.tsx",
    "desktop/src/renderer/components/settings/projects/useSessionsGovernanceController.ts",
    "desktop/src/renderer/components/settings/projects/SessionsBatchToolbar.tsx",
    "desktop/src/renderer/components/ChatModeView.tsx",
    "desktop/src/renderer/components/chat/ChatModeAssistantRow.tsx",
    "desktop/src/renderer/components/chat/ChatModeUserAndSystemRow.tsx",
    "desktop/src/renderer/components/chat/ChatModeChrome.tsx",
    "desktop/src/renderer/components/chat/useChatModeMessageActions.ts",
    "desktop/src/renderer/components/chat/useChatModeVirtualScroll.ts",
    "desktop/src/renderer/components/TerminalPane.tsx",
    "desktop/src/renderer/components/terminal/terminal-surface-types.ts",
    "desktop/src/renderer/components/terminal/terminal-pty-bridge.ts",
    "desktop/src/renderer/components/terminal/useTerminalSurfaceSync.ts",
    "desktop/src/renderer/components/terminal/useTerminalPaneController.ts",
    "desktop/src/renderer/components/terminal/TerminalPaneOverlays.tsx",
    "desktop/src/renderer/components/CodeWorkspace.tsx",
    "desktop/src/renderer/components/workspace/workspace-pane-helpers.tsx",
    "desktop/src/renderer/components/workspace/useWorkspaceDragAndResize.ts",
    "desktop/src/renderer/components/workspace/WorkspaceSplitChatCompare.tsx",
    "desktop/src/renderer/components/workspace/WorkspaceStackedTabsBar.tsx",
    "desktop/src/renderer/components/workspace/WorkspaceSplitNode.tsx",
    "desktop/src/renderer/components/workspace/WorkspaceDragOverlays.tsx",
    "desktop/src/renderer/components/workspace/WorkspaceDockMenuContent.tsx",
    "desktop/src/renderer/components/workspace/WorkspaceHeaderBar.tsx"
  ];

  for (const rel of checkedFiles) {
    const abs = path.join(repoRoot, rel);
    assert.ok(fs.existsSync(abs), `缺少拆分子文件: ${rel}`);
    const content = fs.readFileSync(abs, "utf8");
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines > 0 && lines <= 800, `${rel} 行数 (${lines}) 必须严格在 1..800 行以内`);
  }

  const mod = await loadHotspotBundle();
  assert.equal(typeof mod.ProjectDetailTab, "function");
  assert.equal(typeof mod.SessionsGovernanceTab, "function");
  assert.equal(typeof mod.canRestoreProjectForSession, "function");
  assert.equal(typeof mod.ChatModeView, "function");
  assert.equal(mod.ChatModeViewDefault, mod.ChatModeView);
  assert.equal(typeof mod.ChatMessageItem, "object");
  assert.equal(typeof mod.TerminalPane, "function");
  assert.equal(typeof mod.readTerminalClipboardText, "function");
  assert.equal(typeof mod.writeTerminalClipboardText, "function");
  assert.equal(typeof mod.CodeWorkspace, "function");
});

test("sessions-governance-helpers 精确计数、过滤、时间格式化与迁移目标回退", async () => {
  const {
    canRestoreProjectForSession,
    countGovernanceEntries,
    filterGovernanceEntries,
    formatShortTime,
    resolveDefaultReassignTarget,
    createTranslator
  } = await loadHotspotBundle();

  const entries = [
    {
      id: "s-1",
      path: "/tmp/s-1.jsonl",
      cwd: "D:\\work\\alpha",
      cwdExists: true,
      isScratchSession: false,
      isUnassigned: true,
      archived: false,
      name: "Alpha Task",
      firstMessage: "Refactor workspace layout",
      messageCount: 5,
      fileSizeBytes: 1024,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z"
    },
    {
      id: "s-2",
      path: "/tmp/s-2.jsonl",
      cwd: "D:\\work\\beta",
      cwdExists: true,
      isScratchSession: false,
      isUnassigned: false,
      archived: true,
      registeredProjectName: "Beta",
      customName: "Custom Beta Name",
      name: "Beta Task",
      firstMessage: "Fix terminal conpty",
      messageCount: 3,
      fileSizeBytes: 2048,
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z"
    }
  ];

  assert.deepEqual(countGovernanceEntries(entries), { all: 2, unassigned: 1, archived: 1 });
  assert.deepEqual(
    filterGovernanceEntries(entries, "unassigned", "").map((e) => e.id),
    ["s-1"]
  );
  assert.deepEqual(
    filterGovernanceEntries(entries, "archived", "custom beta").map((e) => e.id),
    ["s-2"]
  );
  assert.deepEqual(
    filterGovernanceEntries(entries, "all", "conpty").map((e) => e.id),
    ["s-2"]
  );
  assert.equal(
    canRestoreProjectForSession(entries[0], [{ path: "d:/work/alpha/" }]),
    false
  );
  assert.equal(
    canRestoreProjectForSession(entries[0], [{ path: "D:\\work\\other" }]),
    true
  );

  const targets = [{ path: "D:\\work\\alpha" }, { path: "D:\\work\\beta" }];
  assert.equal(resolveDefaultReassignTarget(targets, "d:/work/alpha/"), "D:\\work\\beta");
  assert.equal(resolveDefaultReassignTarget([{ path: "D:\\work\\alpha" }], "D:\\work\\alpha"), "D:\\work\\alpha");
  assert.equal(resolveDefaultReassignTarget([], "D:\\work\\alpha"), "");

  const t = createTranslator("en");
  assert.equal(formatShortTime("", t), "");
  assert.equal(formatShortTime("not-a-date", t), "");
  assert.equal(formatShortTime("2020-01-15T00:00:00.000Z", t), "2020-01-15");
});

test("ChatModeChrome、Terminal 与 Workspace 纯辅助函数在边界参数下行为稳定", async () => {
  const {
    resolveSplitCompareGeometry,
    ChatModePlanBanner,
    computeEffectiveTerminalFontSize,
    computeTerminalMoreMenuPosition,
    computeDockDialogPosition,
    resolveValidMaximizedPane,
    summarizeWorkspaceSwarm,
    getPaneMeta
  } = await loadHotspotBundle();

  assert.deepEqual(resolveSplitCompareGeometry("left"), {
    isVerticalSplit: false,
    compareFirst: true,
    splitBorderClass: "border-r"
  });
  assert.deepEqual(resolveSplitCompareGeometry("right"), {
    isVerticalSplit: false,
    compareFirst: false,
    splitBorderClass: "border-l"
  });
  assert.deepEqual(resolveSplitCompareGeometry("top"), {
    isVerticalSplit: true,
    compareFirst: true,
    splitBorderClass: "border-b"
  });
  assert.deepEqual(resolveSplitCompareGeometry("bottom"), {
    isVerticalSplit: true,
    compareFirst: false,
    splitBorderClass: "border-t"
  });

  const planBannerHtml = renderToStaticMarkup(
    React.createElement(ChatModePlanBanner, { permissionMode: "plan", locale: "zh", onExitPlan: () => {} })
  );
  assert.ok(planBannerHtml.includes('data-testid="chat-mode-plan-banner"'));
  const defaultBannerHtml = renderToStaticMarkup(
    React.createElement(ChatModePlanBanner, { permissionMode: "default", locale: "zh", onExitPlan: () => {} })
  );
  assert.equal(defaultBannerHtml, "");

  assert.equal(computeEffectiveTerminalFontSize(undefined, false), 13);
  assert.equal(computeEffectiveTerminalFontSize(8, false), 11);
  assert.equal(computeEffectiveTerminalFontSize(24, false), 18);
  assert.equal(computeEffectiveTerminalFontSize(13, true), 11);
  assert.equal(computeEffectiveTerminalFontSize(20, true), 13);
  assert.equal(computeEffectiveTerminalFontSize(9, true), 10);

  assert.deepEqual(
    computeTerminalMoreMenuPosition({ bottom: 700, right: 100 }, { width: 800, height: 600 }),
    { top: 380, left: 8 }
  );
  assert.deepEqual(
    computeTerminalMoreMenuPosition({ bottom: 40, right: 900 }, { width: 800, height: 600 }),
    { top: 46, left: 568 }
  );

  // Near bottom: dock dialog flips above trigger rect
  const flipped = computeDockDialogPosition({ top: 520, bottom: 550, right: 400 }, { width: 800, height: 600 });
  assert.equal(flipped.top, 250);
  assert.equal(flipped.left, 184);

  // Near top: dock dialog renders below trigger rect
  const below = computeDockDialogPosition({ top: 10, bottom: 36, right: 100 }, { width: 800, height: 600 });
  assert.equal(below.top, 42);
  assert.equal(below.left, 8);

  const sessions = [
    {
      id: "sess-live",
      path: "s1.jsonl",
      cwd: "/repo",
      name: "Live Session",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      messageCount: 1,
      firstMessage: "hi",
      isRunning: false,
      permissionMode: "default"
    },
    {
      id: "sess-arch",
      path: "s2.jsonl",
      cwd: "/repo",
      name: "Archived Session",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      messageCount: 1,
      firstMessage: "old",
      isRunning: false,
      permissionMode: "default"
    }
  ];
  const sessionMeta = { "sess-arch": { archived: true } };
  assert.equal(resolveValidMaximizedPane("terminal", ["chat", "terminal"], sessions, sessionMeta), "terminal");
  assert.equal(resolveValidMaximizedPane("diff", ["chat", "terminal"], sessions, sessionMeta), null);
  assert.equal(resolveValidMaximizedPane("session:sess-live", ["chat", "session:sess-live"], sessions, sessionMeta), "session:sess-live");
  assert.equal(resolveValidMaximizedPane("session:sess-arch", ["chat", "session:sess-arch"], sessions, sessionMeta), null);

  const swarmSummary = summarizeWorkspaceSwarm({
    swarmsById: {
      "sw-1": {
        id: "sw-1",
        sessionId: "sess-live",
        title: "Split",
        workers: [
          { name: "w1", state: "working" },
          { name: "w2", state: "waiting" },
          { name: "w3", state: "killed" }
        ]
      }
    },
    activeSwarmId: "sw-1",
    activeSessionId: "sess-live",
    sessions
  });
  assert.deepEqual(swarmSummary, { swarmTotalCount: 2, swarmWorkingCount: 1 });

  const tileMeta = getPaneMeta("session:sess-live", "en", sessions, {}, "sess-live");
  assert.equal(tileMeta.title, "Live Session");
  const diffMeta = getPaneMeta("diff", "en", sessions, {}, "sess-live");
  assert.ok(diffMeta.title.length > 0);
});

test("4 个拆分后的顶层组件 SSR 渲染完整无报错", async (t) => {
  const {
    ProjectDetailTab,
    SessionsGovernanceTab,
    ChatModeView,
    TerminalPane,
    CodeWorkspace,
    useDesktopStore
  } = await loadHotspotBundle();
  const prevState = useDesktopStore.getState();
  t.after(() => useDesktopStore.setState(prevState, true));

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\work\\demo",
    registeredProjects: [
      {
        id: "p1",
        name: "DemoProj",
        path: "D:\\work\\demo",
        exists: true,
        pinned: false,
        lastOpenedAt: 1,
        addedAt: 1,
        hasEquaxisConfig: true,
        hasPiSettings: true,
        sessionCount: 1
      }
    ],
    settingsSelectedProject: "D:\\work\\demo",
    activeSessionId: "s-ssr-1",
    sessions: [
      {
        id: "s-ssr-1",
        path: "s-ssr-1.jsonl",
        cwd: "D:\\work\\demo",
        name: "SSR Demo",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        messageCount: 1,
        firstMessage: "hello",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    messagesBySession: { "s-ssr-1": [] },
    openPanes: ["chat"],
    minimizedPanes: [],
    terminalTabs: []
  });

  const projectHtml = renderToStaticMarkup(React.createElement(ProjectDetailTab));
  assert.ok(projectHtml.includes('data-testid="project-detail-panel"'));

  const govHtml = renderToStaticMarkup(React.createElement(SessionsGovernanceTab));
  assert.ok(govHtml.includes('data-testid="sessions-governance-panel"'));

  const chatHtml = renderToStaticMarkup(React.createElement(ChatModeView));
  assert.ok(chatHtml.includes('data-testid="welcome-brand-logo"'));

  const termHtml = renderToStaticMarkup(React.createElement(TerminalPane));
  assert.ok(termHtml.includes('data-testid="terminal-shell-select"'));

  const wsHtml = renderToStaticMarkup(React.createElement(CodeWorkspace));
  assert.ok(wsHtml.includes('data-workspace-drop-root="true"'));
});
