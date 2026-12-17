import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tempDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-shell-184-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 忽略临时构建目录清理异常
  }
});

let uiBundlePromise = null;
async function loadRendererTestBundle() {
  if (!uiBundlePromise) {
    uiBundlePromise = (async () => {
      const zustandWrapperPlugin = {
        name: "zustand-ssr-184",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") {
              return { path: "zustand", external: true };
            }
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          pluginBuild.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") return (inner) => create(inner);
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

      const outfile = path.join(tempDir, "renderer-184.mjs");
      await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { SessionSidebar } from "./src/renderer/components/SessionSidebar.tsx";',
            'export { ProjectDetailTab } from "./src/renderer/components/settings/ProjectsAndSessionsTabs.tsx";',
            'export { ProjectExternalRootsSection, isValidExternalEditRootInput } from "./src/renderer/components/settings/ProjectExternalRootsSection.tsx";',
            'export { configToDraft } from "./src/renderer/components/settings/project-config-helpers.ts";',
            'export * from "./src/shared/session-naming.ts";'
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
        external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await uiBundlePromise;
}

async function loadMainTsModule(relPathFromDesktop, extraPlugins = []) {
  const outDir = fs.mkdtempSync(path.join(tempDir, "main-mod-"));
  const outfile = path.join(outDir, `${path.basename(relPathFromDesktop, path.extname(relPathFromDesktop))}.mjs`);
  await build({
    entryPoints: [path.resolve(desktopRoot, relPathFromDesktop)],
    outfile,
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    plugins: extraPlugins,
    logLevel: "silent"
  });
  return await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
}

// ============================================================================
// BUG-006: Electron 原生编辑右键菜单（window-manager + index.ts）
// ============================================================================

test("BUG-006: buildWebContentsContextMenuTemplate 与 WindowManager 在所有受管窗口支持中英原生右键菜单并避让自定义菜单", async () => {
  const {
    WindowManager,
    buildWebContentsContextMenuTemplate,
    registerWebContentsContextMenu
  } = await loadMainTsModule("src/main/window-manager.ts");

  // 1. 可编辑区域 + 选中文本（中英文切换）
  const zhEditWithSel = buildWebContentsContextMenuTemplate(
    { isEditable: true, selectionText: "hello", editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true } },
    "zh"
  );
  assert.deepEqual(
    zhEditWithSel.map((item) => item.label ?? item.type),
    ["剪切", "复制", "粘贴", "separator", "全选"]
  );
  assert.equal(zhEditWithSel[0].enabled, true);

  const enEditNoSel = buildWebContentsContextMenuTemplate(
    { isEditable: true, selectionText: "" },
    "en"
  );
  assert.deepEqual(
    enEditNoSel.map((item) => `${item.label ?? item.type}:${item.enabled ?? ""}`),
    ["Cut:false", "Copy:false", "Paste:true", "separator:", "Select All:true"]
  );

  // 2. 只读文本区域 + 选中文本 -> 仅复制
  const zhReadSel = buildWebContentsContextMenuTemplate(
    { isEditable: false, selectionText: "selected log line" },
    "zh"
  );
  assert.deepEqual(zhReadSel, [{ label: "复制", role: "copy", enabled: true }]);

  // 3. 非可编辑且无选区 -> 空模板（不干扰自定义元素或空白区域）
  assert.deepEqual(
    buildWebContentsContextMenuTemplate({ isEditable: false, selectionText: "   " }, "zh"),
    []
  );

  // 4. WindowManager 为主窗口与多开副窗口均挂载 context-menu，且遵循 defaultPrevented 并支持语言热切换
  let currentLocale = "zh";
  const builtPopups = [];
  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
    }
    isDestroyed() {
      return this.destroyed;
    }
    send() {}
  }
  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this.webContents = new FakeWebContents();
      this.destroyed = false;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return true;
    }
    isFocused() {
      return true;
    }
    isMinimized() {
      return false;
    }
    show() {}
    focus() {}
    async loadURL() {}
  }

  const userDataDir = fs.mkdtempSync(path.join(tempDir, "wm-ctx-"));
  const wm = new WindowManager({
    getUserDataDir: () => userDataDir,
    getScreenApi: () => null,
    shouldCloseToTray: () => false,
    buildWindowOptions: (b) => ({ ...b }),
    createBrowserWindow: () => new FakeWin(),
    getEntryTarget: () => ({ entryUrl: "http://127.0.0.1:4173/index.html" }),
    buildContextMenu: (template) => ({
      popup: (opts) => {
        builtPopups.push({ template, window: opts?.window });
      }
    }),
    getContextMenuLocale: () => currentLocale
  });

  const primary = await wm.createPrimaryWindow({ startHidden: true });
  await wm.openSessionWindow({ sessionId: "sess-ctx-2" });
  const windows = wm.getManagedWindows();
  assert.equal(windows.length, 2);

  // 重复注册对同一窗口保持幂等
  assert.equal(
    registerWebContentsContextMenu(primary, {
      buildMenu: () => ({ popup() {} }),
      getLocale: () => currentLocale
    }),
    false
  );

  // 触发主窗口可编辑右键菜单
  primary.webContents.emit("context-menu", { defaultPrevented: false }, { isEditable: true, selectionText: "abc" });
  assert.equal(builtPopups.length, 1);
  assert.equal(builtPopups[0].window, primary);
  assert.equal(builtPopups[0].template[0].label, "剪切");

  // 已被自定义右键菜单 preventDefault() 拦截时不得重复弹出
  primary.webContents.emit("context-menu", { defaultPrevented: true }, { isEditable: true, selectionText: "abc" });
  assert.equal(builtPopups.length, 1);

  // 切换语言后副窗口立即使用英文菜单
  currentLocale = "en";
  const secondary = windows.find((w) => w !== primary);
  secondary.webContents.emit("context-menu", { defaultPrevented: false }, { isEditable: false, selectionText: "output" });
  assert.equal(builtPopups.length, 2);
  assert.equal(builtPopups[1].window, secondary);
  assert.deepEqual(builtPopups[1].template, [{ label: "Copy", role: "copy", enabled: true }]);
  wm.dispose();
});

// ============================================================================
// BUG-022 & BUG-018: 占位符判定、标签剥离、自动命名与 Store/Sidebar 刷新
// ============================================================================

test("BUG-022: 占位名识别、控制块剥离与 session-index / projects-service / session-helpers 一致性", async (t) => {
  const {
    isPlaceholderSessionName,
    stripEquaxisControlBlocks,
    deriveSessionTitleFromMessage,
    resolveSessionDisplayTitle
  } = await loadRendererTestBundle();

  assert.equal(isPlaceholderSessionName("", "12345678-aaaa"), true);
  assert.equal(isPlaceholderSessionName("(no messages)", "12345678-aaaa"), true);
  assert.equal(isPlaceholderSessionName("Session 12345678", "12345678-aaaa"), true);
  assert.equal(isPlaceholderSessionName("Session (main)", "12345678-aaaa"), true);
  assert.equal(isPlaceholderSessionName("Session (feat/issue-184)", "12345678-aaaa"), true);
  assert.equal(isPlaceholderSessionName("Session 1", "12345678-aaaa"), false);
  assert.equal(isPlaceholderSessionName("重构登录流程", "12345678-aaaa"), false);

  const polluted = [
    "<equaxis_plan_mode>",
    "You are currently in **Plan Mode**.",
    "</equaxis_plan_mode>",
    "",
    "User request:",
    "<equaxis_user_preferences>",
    "User instructions:",
    "Use Chinese",
    "</equaxis_user_preferences>",
    "",
    "请帮我检查 `math.mjs` 的导出函数"
  ].join("\n");
  assert.equal(stripEquaxisControlBlocks(polluted), "请帮我检查 `math.mjs` 的导出函数");
  assert.equal(stripEquaxisControlBlocks("(no messages)"), "");
  assert.equal(deriveSessionTitleFromMessage(polluted), "请帮我检查 `math.mjs` 的导出函数");

  // 验证 SessionIndexStore 忽略 Session (main) 占位 session_info 并剥离 <equaxis_*> 后推导标题
  const { parsePiSessionFile } = await loadMainTsModule("src/main/session-index.ts");
  const { buildGlobalSessionEntries, isPlaceholderSessionName: svcIsPlaceholder } =
    await loadMainModule("projects-service");

  assert.equal(svcIsPlaceholder("Session (main)", "abc-1234"), true);

  const fxDir = fs.mkdtempSync(path.join(tempDir, "idx-naming-"));
  const jsonlPath = path.join(fxDir, "s-main-placeholder.jsonl");
  fs.writeFileSync(
    jsonlPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "s-main-1234", timestamp: "2026-12-07T01:00:00.000Z", cwd: fxDir }),
      JSON.stringify({ type: "session_info", id: "info-1", parentId: null, timestamp: "2026-12-07T01:00:01.000Z", name: "Session (main)" }),
      JSON.stringify({
        type: "message",
        id: "m-1",
        parentId: null,
        timestamp: "2026-12-07T01:00:02.000Z",
        message: { role: "user", content: [{ type: "text", text: polluted }], timestamp: 1765070000000 }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const parsed = parsePiSessionFile(jsonlPath);
  assert.ok(parsed);
  assert.equal(parsed.firstMessage, "请帮我检查 `math.mjs` 的导出函数");
  assert.equal(parsed.name, "请帮我检查 `math.mjs` 的导出函数");
  assert.equal(parsed.searchText.includes("equaxis_plan_mode"), false);

  // buildGlobalSessionEntries 不应让 Session (main) 覆盖索引推导标题
  const globalEntries = buildGlobalSessionEntries({
    sessions: [
      {
        id: "s-main-1234",
        path: jsonlPath,
        cwd: fxDir,
        name: "Session (main)",
        createdAt: "2026-12-07T01:00:00.000Z",
        updatedAt: "2026-12-07T01:00:02.000Z",
        messageCount: 1,
        firstMessage: polluted,
        isRunning: false,
        permissionMode: "default"
      }
    ],
    registeredProjects: [{ id: "p1", name: "Demo", path: fxDir, pinned: false, lastOpenedAt: 1, addedAt: 1 }],
    sessionMeta: {},
    scratchSessionsDir: path.join(fxDir, "scratch"),
    indexDbPath: path.join(fxDir, "idx.sqlite")
  });
  assert.equal(globalEntries.length, 1);
  assert.equal(globalEntries[0].name, "请帮我检查 `math.mjs` 的导出函数");
  assert.equal(globalEntries[0].firstMessage, "请帮我检查 `math.mjs` 的导出函数");

  // resolveSessionDisplayTitle 对 Session (main) 自动回退到 firstMessage
  assert.equal(
    resolveSessionDisplayTitle({ id: "s-main-1234", name: "Session (main)", firstMessage: "排查端口冲突" }),
    "排查端口冲突"
  );
  assert.equal(
    resolveSessionDisplayTitle({ id: "s-main-1234", name: "Session (main)", firstMessage: "" }),
    "Session (main)"
  );

  // 验证 composeAgentPromptMessage 对 pi/hub 不再内联 <equaxis_plan_mode>，对 acp/未指定保持内联
  const { composeAgentPromptMessage, sessionsListOperation } = await loadMainTsModule(
    "src/main/agent-bridge/session-helpers.ts"
  );
  const basePromptParams = {
    nativeClient: {},
    cwd: fxDir,
    message: "分析目录结构",
    permissionMode: "plan",
    desktopSettings: {
      profile: { globalInstructions: "" },
      cowork: { globalInstructions: "" },
      code: { outputStyle: "default", summaryAndNextSteps: true }
    },
    projectOverrides: { instructions: "", env: {}, envSignature: "" }
  };
  const piPrompt = await composeAgentPromptMessage({ ...basePromptParams, backendKind: "pi" });
  const hubPrompt = await composeAgentPromptMessage({ ...basePromptParams, backendKind: "hub" });
  const acpPrompt = await composeAgentPromptMessage({ ...basePromptParams, backendKind: "acp" });
  assert.equal(piPrompt.includes("<equaxis_plan_mode>"), false);
  assert.equal(hubPrompt.includes("<equaxis_plan_mode>"), false);
  assert.equal(acpPrompt.includes("<equaxis_plan_mode>"), true);

  // sessionsListOperation 剥离 Pi 返回的 <equaxis_*> 与 "(no messages)"
  const listRes = await sessionsListOperation(
    {
      loadPiModule: async () => ({
        SessionManager: {
          listAll: async () => [
            {
              id: "s-list-1",
              path: jsonlPath,
              cwd: fxDir,
              name: "Session (main)",
              created: new Date("2026-12-07T01:00:00.000Z"),
              modified: new Date("2026-12-07T01:00:02.000Z"),
              messageCount: 1,
              firstMessage: polluted
            },
            {
              id: "s-empty-2",
              path: path.join(fxDir, "empty.jsonl"),
              cwd: fxDir,
              name: undefined,
              created: new Date("2026-12-07T01:00:00.000Z"),
              modified: new Date("2026-12-07T01:00:00.000Z"),
              messageCount: 0,
              firstMessage: "(no messages)"
            }
          ]
        }
      }),
      nativeClient: { gitStatus: async () => null },
      runtimes: new Map(),
      inMemorySessions: new Map([
        [
          "s-empty-2",
          {
            id: "s-empty-2",
            path: path.join(fxDir, "empty.jsonl"),
            cwd: fxDir,
            name: "Session (main)",
            branch: "main",
            createdAt: "2026-12-07T01:00:00.000Z",
            updatedAt: "2026-12-07T01:00:00.000Z",
            permissionMode: "default"
          }
        ]
      ]),
      authorizedSessionPaths: new Set(),
      getSessionPermissionMode: () => "default",
      resolveManagedHubConfig: () => ({ enabled: false, detachOnQuit: true }),
      hasHubClient: () => false,
      getOrCreateHubClient: () => {
        throw new Error("unexpected");
      }
    },
    { includeBranch: false, includeHub: false }
  );
  const item1 = listRes.find((s) => s.id === "s-list-1");
  const item2 = listRes.find((s) => s.id === "s-empty-2");
  assert.equal(item1?.name, "请帮我检查 `math.mjs` 的导出函数");
  assert.equal(item1?.firstMessage, "请帮我检查 `math.mjs` 的导出函数");
  assert.equal(item2?.firstMessage, "");
  assert.equal(item2?.name, "Session (main)");
  t.diagnostic("BUG-022/018 main session naming checks passed");
});

test("BUG-022: useDesktopStore 发送首条消息与 agent_end 即时更新 Session (main) 并在 SessionSidebar 渲染真实标题", async (t) => {
  const { useDesktopStore, SessionSidebar } = await loadRendererTestBundle();
  const prevWindow = globalThis.window;
  let refreshCount = 0;
  let nextServerName = "Session (main)";

  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      agentSend: async () => ({ accepted: true, disposition: "started" }),
      sessionsList: async () => {
        refreshCount += 1;
        return [
          {
            id: "sess-branch-main",
            path: "D:\\proj\\sess-branch-main.jsonl",
            cwd: "D:\\proj",
            name: nextServerName,
            branch: "main",
            createdAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T00:01:00.000Z",
            messageCount: 2,
            firstMessage: "实现原生右键菜单并自动命名会话",
            isRunning: false,
            permissionMode: "default"
          }
        ];
      },
      approvalsList: async () => [],
      backgroundTasksSnapshot: async () => null,
      gitStatus: async () => null,
      fsTree: async () => [],
      harnessSnapshot: async () => null,
      memoryStats: async () => null,
      memoryGraph: async () => null,
      companionOverview: async () => null
    }
  };
  const prevState = useDesktopStore.getState();
  t.after(() => {
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      cwd: prevState.cwd,
      sessions: prevState.sessions,
      registeredProjects: prevState.registeredProjects,
      activeSessionId: prevState.activeSessionId,
      activeSessionPath: prevState.activeSessionPath,
      activeSessionCwd: prevState.activeSessionCwd,
      messagesBySession: prevState.messagesBySession,
      streamingSessionIds: prevState.streamingSessionIds
    });
  });

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\proj",
    activeSessionId: "sess-branch-main",
    activeSessionPath: "D:\\proj\\sess-branch-main.jsonl",
    activeSessionCwd: "D:\\proj",
    registeredProjects: [
      { id: "p-demo", name: "proj", path: "D:\\proj", pinned: false, lastOpenedAt: 1, addedAt: 1, exists: true, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 1 }
    ],
    sessions: [
      {
        id: "sess-branch-main",
        path: "D:\\proj\\sess-branch-main.jsonl",
        cwd: "D:\\proj",
        name: "Session (main)",
        branch: "main",
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        messageCount: 0,
        firstMessage: "",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    messagesBySession: {},
    streamingSessionIds: []
  });

  const ok = await useDesktopStore.getState().sendPrompt("实现原生右键菜单并自动命名会话");
  assert.equal(ok, true);
  assert.equal(useDesktopStore.getState().sessions[0].name, "实现原生右键菜单并自动命名会话");

  const sidebarHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(sidebarHtml.includes("实现原生右键菜单并自动命名会话"));
  assert.equal(sidebarHtml.includes("Session (main)"), false);

  // Turn 结束后若服务端尚未改名，本地派生标题也不应被 Session (main) 退化覆盖
  useDesktopStore.getState().handleAgentEvent({ sessionId: "sess-branch-main", type: "agent_end" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(refreshCount >= 1, true);
  assert.equal(useDesktopStore.getState().sessions[0].name, "实现原生右键菜单并自动命名会话");
});

// ============================================================================
// BUG-020: 项目 externalEditPolicy / externalEditRoots 配置读写校验与 UI
// ============================================================================

test("BUG-020: projects-service 读写校验 externalEditPolicy/externalEditRoots，且设置页渲染附加路径与非空添加项目入口", async (t) => {
  const { getProjectConfig, updateProjectConfig } = await loadMainModule("projects-service");
  const {
    useDesktopStore,
    ProjectDetailTab,
    ProjectExternalRootsSection,
    configToDraft,
    isValidExternalEditRootInput
  } = await loadRendererTestBundle();

  const projDir = fs.mkdtempSync(path.join(tempDir, "proj-multiroot-"));
  const extraRootA = path.join(tempDir, "shared-lib-a");
  const extraRootB = path.join(tempDir, "shared-lib-b");
  fs.mkdirSync(extraRootA, { recursive: true });
  fs.mkdirSync(extraRootB, { recursive: true });

  // 1. 默认配置读取（空项目按分层配置继承仓内 bundled `.pi/equaxis.json` 默认值，并支持显式覆盖为 prompt + []）
  const initialCfg = await getProjectConfig({ projectPath: projDir, repoRoot, availableModels: [] });
  assert.equal(["prompt", "auto", "deny"].includes(initialCfg.externalEditPolicy), true);
  assert.equal(Array.isArray(initialCfg.externalEditRoots), true);

  const promptCfg = await updateProjectConfig({
    projectPath: projDir,
    patch: { externalEditPolicy: "prompt", externalEditRoots: [] },
    repoRoot,
    availableModels: []
  });
  assert.equal(promptCfg.externalEditPolicy, "prompt");
  assert.deepEqual(promptCfg.externalEditRoots, []);

  // 2. policy="auto" 且 roots 为空时拒绝保存
  await assert.rejects(
    () =>
      updateProjectConfig({
        projectPath: projDir,
        patch: { externalEditPolicy: "auto", externalEditRoots: [] },
        repoRoot,
        availableModels: []
      }),
    /must not be empty when externalEditPolicy is auto/i
  );

  // 3. 拒绝相对路径
  await assert.rejects(
    () =>
      updateProjectConfig({
        projectPath: projDir,
        patch: { externalEditRoots: ["../relative-escape"] },
        repoRoot,
        availableModels: []
      }),
    /absolute path/i
  );

  // 4. 合法写入与去重并持久化到 .equaxis/equaxis.json
  const savedCfg = await updateProjectConfig({
    projectPath: projDir,
    patch: {
      externalEditPolicy: "auto",
      externalEditRoots: [extraRootA, extraRootA, extraRootB]
    },
    repoRoot,
    availableModels: []
  });
  assert.equal(savedCfg.externalEditPolicy, "auto");
  assert.deepEqual(savedCfg.externalEditRoots, [extraRootA, extraRootB]);

  const diskEquaxis = JSON.parse(fs.readFileSync(path.join(projDir, ".equaxis", "equaxis.json"), "utf8"));
  assert.equal(diskEquaxis.reliability?.approval?.externalEditPolicy, "auto");
  assert.deepEqual(diskEquaxis.reliability?.approval?.externalEditRoots, [extraRootA, extraRootB]);

  const draft = configToDraft(savedCfg);
  assert.equal(draft.externalEditPolicy, "auto");
  assert.deepEqual(draft.externalEditRoots, [extraRootA, extraRootB]);

  // 5. 路径格式校验辅助函数
  assert.equal(isValidExternalEditRootInput("D:\\workspace\\shared"), true);
  assert.equal(isValidExternalEditRootInput("/Users/dev/shared"), true);
  assert.equal(isValidExternalEditRootInput("<workspace>"), true);
  assert.equal(isValidExternalEditRootInput("relative/dir"), false);

  // 6. SSR 验证：ProjectExternalRootsSection 在 auto + 空 roots 时展示警告，且 ProjectDetailTab 非空态包含添加项目按钮
  const rootsAutoWarnHtml = renderToStaticMarkup(
    React.createElement(ProjectExternalRootsSection, {
      locale: "zh",
      projectPath: projDir,
      externalEditPolicy: "auto",
      externalEditRoots: [],
      onChangePolicy: () => {},
      onChangeRoots: () => {}
    })
  );
  assert.ok(rootsAutoWarnHtml.includes('data-testid="project-external-roots-auto-warning"'));
  assert.ok(rootsAutoWarnHtml.includes('data-testid="project-external-root-pick-btn"'));
  assert.ok(rootsAutoWarnHtml.includes('data-testid="project-external-root-input"'));

  const rootsWithListHtml = renderToStaticMarkup(
    React.createElement(ProjectExternalRootsSection, {
      locale: "en",
      projectPath: projDir,
      externalEditPolicy: "auto",
      externalEditRoots: [extraRootA],
      onChangePolicy: () => {},
      onChangeRoots: () => {}
    })
  );
  assert.ok(rootsWithListHtml.includes('data-testid="project-external-root-item-0"'));
  assert.ok(rootsWithListHtml.includes('data-testid="project-external-root-remove-0"'));
  assert.equal(rootsWithListHtml.includes('data-testid="project-external-roots-auto-warning"'), false);

  const prevWindow = globalThis.window;
  const prevState = useDesktopStore.getState();
  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      projectConfigGet: async () => savedCfg,
      pickDirectory: async () => extraRootB
    }
  };
  t.after(() => {
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      cwd: prevState.cwd,
      registeredProjects: prevState.registeredProjects,
      settingsSelectedProject: prevState.settingsSelectedProject
    });
  });

  useDesktopStore.setState({
    locale: "zh",
    cwd: projDir,
    settingsSelectedProject: projDir,
    registeredProjects: [
      {
        id: "proj-mr",
        name: "MultiRootDemo",
        path: projDir,
        pinned: false,
        lastOpenedAt: 1000,
        addedAt: 1000,
        exists: true,
        hasEquaxisConfig: true,
        hasPiSettings: false,
        sessionCount: 0
      }
    ]
  });
  const detailHtml = renderToStaticMarkup(React.createElement(ProjectDetailTab));
  assert.ok(detailHtml.includes('data-testid="project-add-btn"'));
  assert.ok(detailHtml.includes("添加项目"));
});

// ============================================================================
// BUG-005: SessionSidebar 与 TopNavBar 打开 ProjectCreateModal 默认模式为 "open"
// ============================================================================

test("BUG-005: SessionSidebar 与 TopNavBar 默认以 initialMode=\"open\" 打开项目弹窗", () => {
  const sidebarSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "SessionSidebar.tsx"),
    "utf8"
  );
  const topNavSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "TopNavBar.tsx"),
    "utf8"
  );

  assert.match(sidebarSrc, /data-testid="sidebar-new-project-btn"[^]*?setProjectModalOpen\(true\)/);
  assert.match(sidebarSrc, /useDesktopStore\(\(s\) => s\.setProjectModalOpen\)/);
  assert.doesNotMatch(sidebarSrc, /<ProjectCreateModal\b/);
  assert.match(topNavSrc, /useDesktopStore\(\(s\) => s\.projectModalOpen\)/);

  assert.match(topNavSrc, /<ProjectCreateModal\b[\s\S]*?\binitialMode="open"/);
  assert.equal(/<ProjectCreateModal\b[\s\S]*?\binitialMode="create"/.test(topNavSrc), false);
});

test("M20: SessionsGovernanceTab 为已移出但磁盘存在的历史项目会话展示重新加入侧栏按钮", async (t) => {
  const sharedOut = path.join(tempDir, "sessions-gov-with-store.mjs");
  await build({
    stdin: {
      contents: [
        'export { SessionsGovernanceTab, canRestoreProjectForSession } from "./src/renderer/components/settings/ProjectsAndSessionsTabs.tsx";',
        'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
      ].join("\n"),
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile: sharedOut,
    bundle: true,
    splitting: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
    logLevel: "silent"
  });
  const { SessionsGovernanceTab, canRestoreProjectForSession, useDesktopStore: sharedStore } =
    await import(pathToFileURL(sharedOut).href);
  const prevState = sharedStore.getState();
  t.after(() => sharedStore.setState(prevState, true));
  const registered = [
    { id: "p-reg", name: "RegProj", path: "D:\\work\\reg", exists: true, pinned: false, lastOpenedAt: 1, addedAt: 1, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 1 }
  ];
  sharedStore.setState({ locale: "zh", registeredProjects: registered });

  const tabsSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "settings", "ProjectsAndSessionsTabs.tsx"),
    "utf8"
  );
  assert.ok(tabsSrc.includes("sessionsGov.restoreProject"));
  assert.ok(tabsSrc.includes("gov-restore-project-"));

  // 仅未关联注册项目、非临时会话且磁盘目录仍存在时允许「重新加入侧栏」
  assert.equal(
    canRestoreProjectForSession(
      { isScratchSession: false, cwdExists: true, cwd: "D:\\work\\removed-exists" },
      registered
    ),
    true
  );
  assert.equal(
    canRestoreProjectForSession(
      { isScratchSession: true, cwdExists: true, cwd: "C:\\Users\\demo\\.equaxis\\scratch-sessions" },
      registered
    ),
    false
  );
  assert.equal(
    canRestoreProjectForSession(
      { isScratchSession: false, cwdExists: false, cwd: "D:\\work\\gone" },
      registered
    ),
    false
  );
  assert.equal(
    canRestoreProjectForSession(
      { isScratchSession: false, cwdExists: true, cwd: "d:/work/reg/", registeredProjectName: "RegProj" },
      registered
    ),
    false
  );
  // 即使 entry 缓存尚未刷新但 store.registeredProjects 已加入该项目，也不重复显示加入按钮
  assert.equal(
    canRestoreProjectForSession(
      { isScratchSession: false, cwdExists: true, cwd: "d:/work/reg/" },
      registered
    ),
    false
  );

  const html = renderToStaticMarkup(React.createElement(SessionsGovernanceTab));
  assert.ok(html.includes('data-testid="sessions-governance-panel"'));
});
