import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sidebar-projects-test-"));
const uiCacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
let uiCacheDir = null;

let libCompiledPromise = null;
let menusCompiledPromise = null;

/**
 * 使用 esbuild 编译侧边栏纯逻辑模块与 i18n 词典（零 React/DOM 依赖，可在 os.tmpdir() 独立执行）。
 */
async function loadLibModules() {
  if (!libCompiledPromise) {
    libCompiledPromise = (async () => {
      const libOutDir = path.join(tmpOutDir, "lib");
      fs.mkdirSync(libOutDir, { recursive: true });

      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "renderer", "lib", "sidebar-projects.ts"),
          path.join(desktopRoot, "src", "renderer", "lib", "i18n.ts")
        ],
        outdir: libOutDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });

      const [sidebarProjects, i18n] = await Promise.all([
        import(pathToFileURL(path.join(libOutDir, "sidebar-projects.mjs")).href),
        import(pathToFileURL(path.join(libOutDir, "i18n.mjs")).href)
      ]);

      return { sidebarProjects, i18n };
    })();
  }
  return await libCompiledPromise;
}

/**
 * 使用 esbuild 编译侧边栏菜单 TSX 组件并在 Node SSR 下验证渲染输出。
 */
async function loadMenuModules() {
  if (!menusCompiledPromise) {
    menusCompiledPromise = (async () => {
      fs.mkdirSync(uiCacheBaseDir, { recursive: true });
      uiCacheDir = fs.mkdtempSync(path.join(uiCacheBaseDir, `equaxis-sidebar-ui-${process.pid}-`));
      const uiOutFile = path.join(uiCacheDir, "menus.mjs");

      // 为 SSR 渲染测试将 createPortal 直通返回节点，避免引入重型 DOM 模拟依赖
      const portalPassthroughPlugin = {
        name: "portal-passthrough",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^react-dom$/ }, () => ({
            path: "react-dom",
            namespace: "portal-passthrough"
          }));
          buildApi.onLoad({ filter: /.*/, namespace: "portal-passthrough" }, () => ({
            contents: "export function createPortal(node) { return node; }",
            loader: "js"
          }));
        }
      };

      const uiResult = await build({
        stdin: {
          contents: [
            'export * from "./src/renderer/components/sidebar/ProjectGroupMenu.tsx";',
            'export * from "./src/renderer/components/sidebar/SessionRowMenus.tsx";',
            'export { COWORK_ENABLED } from "@shared/protocol";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: uiOutFile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*", "lucide-react"],
        plugins: [portalPassthroughPlugin],
        logLevel: "silent"
      });

      assert.equal(uiResult.errors.length, 0, "侧边栏菜单组件应编译无报错");
      return await import(pathToFileURL(uiOutFile).href);
    })();
  }
  return await menusCompiledPromise;
}

after(() => {
  try {
    fs.rmSync(tmpOutDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时构建目录失败时静默忽略
  }
  if (uiCacheDir) {
    try {
      fs.rmSync(uiCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // 清理临时构建目录失败时静默忽略
    }
  }
});

function makeProject(overrides = {}) {
  return {
    id: overrides.id ?? "proj-id",
    name: overrides.name ?? "Project",
    path: overrides.path ?? "D:\\test\\project",
    pinned: overrides.pinned ?? false,
    lastOpenedAt: overrides.lastOpenedAt ?? 1000,
    addedAt: overrides.addedAt ?? 1000,
    exists: overrides.exists ?? true,
    hasEquaxisConfig: overrides.hasEquaxisConfig ?? false,
    hasPiSettings: overrides.hasPiSettings ?? false,
    sessionCount: overrides.sessionCount ?? 0,
    ...(overrides.canonicalPath ? { canonicalPath: overrides.canonicalPath } : {})
  };
}

function makeSession(overrides = {}) {
  return {
    id: overrides.id ?? "sess-1",
    path: overrides.path ?? "C:\\sessions\\sess-1.jsonl",
    cwd: overrides.cwd ?? "D:\\test\\project",
    name: overrides.name ?? "Session 1",
    branch: overrides.branch ?? "main",
    createdAt: overrides.createdAt ?? "2026-12-05T08:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-05T09:00:00.000Z",
    messageCount: overrides.messageCount ?? 2,
    firstMessage: overrides.firstMessage ?? "hello",
    isRunning: overrides.isRunning ?? false,
    permissionMode: overrides.permissionMode ?? "default"
  };
}

test("normalizeProjectPathKey 跨平台规范化 Windows 盘符大小写、反斜杠与 POSIX 尾部斜杠", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { normalizeProjectPathKey } = sidebarProjects;

  assert.equal(
    normalizeProjectPathKey("  D:\\Test\\Equaxis-Agent\\  "),
    "d:/test/equaxis-agent"
  );
  assert.equal(normalizeProjectPathKey("d:/test/equaxis-agent"), "d:/test/equaxis-agent");
  assert.equal(normalizeProjectPathKey("D:\\"), "d:/");
  assert.equal(normalizeProjectPathKey("d:/"), "d:/");
  assert.equal(normalizeProjectPathKey("/srv/equaxis/app///"), "/srv/equaxis/app");
  assert.equal(normalizeProjectPathKey("/"), "/");
  assert.equal(normalizeProjectPathKey("   "), "");
  assert.equal(normalizeProjectPathKey("D:\\bad\0path"), "");
});

test("buildSidebarProjectGroups 展示 0 会话空白新项目、过滤失效项目、归并 Worktree 与未归属会话", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { buildSidebarProjectGroups } = sidebarProjects;

  const registeredProjects = [
    makeProject({
      id: "proj-equaxis",
      name: "equaxis-agent",
      path: "D:\\test\\equaxis-agent",
      pinned: false,
      lastOpenedAt: 2000
    }),
    makeProject({
      id: "proj-blank",
      name: "blank-new-app",
      path: "D:\\test\\blank-new-app",
      pinned: false,
      lastOpenedAt: 3000
    }),
    makeProject({
      id: "proj-sibling",
      name: "equaxis-agent-docs",
      path: "D:\\test\\equaxis-agent-docs",
      pinned: false,
      lastOpenedAt: 1500
    }),
    makeProject({
      id: "proj-missing",
      name: "deleted-repo",
      path: "D:\\test\\deleted-repo",
      exists: false,
      lastOpenedAt: 9999
    })
  ];

  const sessions = [
    makeSession({
      id: "s-main",
      cwd: "d:/test/equaxis-agent/",
      name: "主项目对话",
      isRunning: true
    }),
    makeSession({
      id: "s-wt",
      cwd: "D:\\test\\equaxis-agent\\.worktrees\\feat-1",
      name: "Worktree 隔离开发",
      isRunning: false
    }),
    makeSession({
      id: "s-sibling",
      cwd: "D:\\test\\equaxis-agent-docs",
      name: "兄弟仓库文档"
    }),
    makeSession({
      id: "s-scratch",
      cwd: "C:\\Users\\demo\\.equaxis\\scratch-sessions",
      name: "临时调试"
    })
  ];

  const groups = buildSidebarProjectGroups({
    registeredProjects,
    sessions,
    activeCwd: "D:\\test\\equaxis-agent",
    sessionGroupBy: "project",
    isZh: true
  });

  // 失效项目 deleted-repo 已被过滤，共 3 个真实项目 + 1 个底部未归属分组
  assert.equal(groups.length, 4);
  assert.equal(
    groups.some((g) => g.label === "deleted-repo"),
    false
  );

  // 0 会话空白新项目 blank-new-app 正常出现且 lastOpenedAt=3000 排第一
  assert.equal(groups[0].label, "blank-new-app");
  assert.equal(groups[0].totalCount, 0);
  assert.deepEqual(groups[0].items, []);

  // equaxis-agent 同时吸纳精确匹配会话与 .worktrees/feat-1 子目录会话，且不误吸 equaxis-agent-docs
  const equaxisGroup = groups.find((g) => g.key === "proj-equaxis");
  assert.ok(equaxisGroup);
  assert.equal(equaxisGroup.isActiveProject, true);
  assert.equal(equaxisGroup.totalCount, 2);
  assert.equal(equaxisGroup.runningCount, 1);
  assert.deepEqual(
    equaxisGroup.items.map((s) => s.id),
    ["s-main", "s-wt"]
  );

  const siblingGroup = groups.find((g) => g.key === "proj-sibling");
  assert.ok(siblingGroup);
  assert.deepEqual(
    siblingGroup.items.map((s) => s.id),
    ["s-sibling"]
  );

  // 未命中前缀的会话归入底部 __unassigned__
  const lastGroup = groups[groups.length - 1];
  assert.equal(lastGroup.key, "__unassigned__");
  assert.equal(lastGroup.kind, "unassigned");
  assert.equal(lastGroup.label, "临时会话");
  assert.deepEqual(
    lastGroup.items.map((s) => s.id),
    ["s-scratch"]
  );
});

test("buildSidebarProjectGroups 排序规则（pinned -> lastOpenedAt -> label -> __unassigned__）、最长前缀与 recent 模式", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { buildSidebarProjectGroups } = sidebarProjects;

  const projects = [
    makeProject({ id: "p-z", name: "Zeta", path: "D:\\work\\zeta", pinned: false, lastOpenedAt: 5000 }),
    makeProject({ id: "p-b", name: "Beta", path: "D:\\work\\beta", pinned: false, lastOpenedAt: 5000 }),
    makeProject({ id: "p-a", name: "Alpha", path: "D:\\work\\alpha", pinned: true, lastOpenedAt: 1000 }),
    makeProject({ id: "p-p", name: "PinnedTop", path: "D:\\work\\pinned", pinned: true, lastOpenedAt: 8000 }),
    makeProject({ id: "p-parent", name: "MonoRepo", path: "D:\\mono", pinned: false, lastOpenedAt: 2000 }),
    makeProject({ id: "p-child", name: "SubApp", path: "D:\\mono\\apps\\sub", pinned: false, lastOpenedAt: 2000 })
  ];

  const sessions = [
    makeSession({ id: "s-sub-wt", cwd: "D:\\mono\\apps\\sub\\.worktrees\\fix-1", name: "子项目 Worktree" }),
    makeSession({ id: "s-orphan", cwd: "D:\\unregistered-temp", name: "未注册会话" })
  ];

  const groups = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions,
    activeCwd: "D:\\work\\unlisted-active",
    sessionGroupBy: "project",
    isZh: false
  });

  // An active directory that is absent from the registry must stay removed.
  assert.deepEqual(groups.slice(0,4).map(g => g.label), ["PinnedTop","Alpha","Beta","Zeta"]);
  assert.ok(!groups.some(group => group.label === "unlisted-active"));

  // 最长前缀匹配：D:\mono\apps\sub\.worktrees\fix-1 必须归入 SubApp 而非 MonoRepo
  const subGroup = groups.find((g) => g.key === "p-child");
  const monoGroup = groups.find((g) => g.key === "p-parent");
  assert.deepEqual(subGroup?.items.map((s) => s.id), ["s-sub-wt"]);
  assert.deepEqual(monoGroup?.items, []);

  // recent 模式返回单一 __all__ 组
  const recentGroups = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions,
    activeCwd: "D:\\work\\alpha",
    sessionGroupBy: "recent",
    isZh: true
  });
  assert.equal(recentGroups.length, 1);
  assert.equal(recentGroups[0].key, "__all__");
  assert.equal(recentGroups[0].kind, "all");
  assert.equal(recentGroups[0].label, "全部会话");
  assert.equal(recentGroups[0].totalCount, 2);
});

test("buildSidebarProjectGroups 搜索过滤精准匹配项目名与会话名", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { buildSidebarProjectGroups } = sidebarProjects;

  const projects = [
    makeProject({ id: "p-core", name: "Equaxis Core", path: "D:\\code\\equaxis-core", lastOpenedAt: 3000 }),
    makeProject({ id: "p-docs", name: "Empty Docs", path: "D:\\code\\empty-docs", lastOpenedAt: 2000 }),
    makeProject({ id: "p-web", name: "Web Portal", path: "D:\\code\\web-portal", lastOpenedAt: 1000 })
  ];
  const sessions = [
    makeSession({ id: "s1", cwd: "D:\\code\\equaxis-core", name: "Fix RPC timeout" }),
    makeSession({ id: "s2", cwd: "D:\\code\\web-portal", name: "Refactor sidebar auth" }),
    makeSession({ id: "s3", cwd: "D:\\code\\web-portal", name: "Update CSS colors" }),
    makeSession({ id: "s4", cwd: "D:\\scratch", name: "Auth scratchpad" })
  ];

  // 按项目名搜索空项目名
  const byProjectName = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions,
    activeCwd: "D:\\code\\equaxis-core",
    sessionGroupBy: "project",
    isZh: true,
    searchQuery: "empty docs"
  });
  assert.deepEqual(
    byProjectName.map((g) => g.key),
    ["p-docs"]
  );

  // 按会话名搜索：仅保留命中的项目与命中的会话，__unassigned__ 也同步过滤
  const bySessionTitle = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions,
    activeCwd: "D:\\code\\equaxis-core",
    sessionGroupBy: "project",
    isZh: true,
    searchQuery: "auth"
  });
  assert.deepEqual(
    bySessionTitle.map((g) => g.key),
    ["p-web", "__unassigned__"]
  );
  assert.deepEqual(
    bySessionTitle[0].items.map((s) => s.id),
    ["s2"]
  );
  assert.deepEqual(
    bySessionTitle[1].items.map((s) => s.id),
    ["s4"]
  );
});

test("resolveGroupVisibleItems 在多项目未展开时默认截断 6 条并对第 8 条活跃会话保底可见", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { SIDEBAR_DEFAULT_VISIBLE_SESSIONS, resolveGroupVisibleItems } = sidebarProjects;

  assert.equal(SIDEBAR_DEFAULT_VISIBLE_SESSIONS, 6);

  const tenSessions = Array.from({ length: 10 }, (_, idx) =>
    makeSession({ id: `s-${idx + 1}`, name: `Session ${idx + 1}` })
  );
  const group = {
    key: "proj-1",
    kind: "project",
    label: "Proj 1",
    path: "D:\\proj-1",
    exists: true,
    isActiveProject: true,
    pinned: false,
    lastOpenedAt: 1000,
    totalCount: tenSessions.length,
    runningCount: 0,
    items: tenSessions
  };

  // 未展开且活跃会话在前 6 条内 -> 仅展示 6 条，隐藏 4 条
  const defaultSlice = resolveGroupVisibleItems(group, false, false, 3, "s-2");
  assert.equal(defaultSlice.visibleItems.length, 6);
  assert.equal(defaultSlice.hiddenCount, 4);

  // 活跃会话位于第 8 条（索引 7） -> 保底包含 s-8，共 7 条可见，隐藏 3 条
  const withActive8 = resolveGroupVisibleItems(group, false, false, 3, "s-8");
  assert.equal(withActive8.visibleItems.length, 7);
  assert.equal(withActive8.hiddenCount, 3);
  assert.equal(
    withActive8.visibleItems.some((s) => s.id === "s-8"),
    true
  );

  // 展开、搜索中、或仅单个项目时 -> 全量展示，hiddenCount 为 0
  assert.equal(resolveGroupVisibleItems(group, true, false, 3, "s-8").hiddenCount, 0);
  assert.equal(resolveGroupVisibleItems(group, false, true, 3, "s-8").hiddenCount, 0);
  assert.equal(resolveGroupVisibleItems(group, false, false, 1, "s-8").hiddenCount, 0);
});

test("readCollapsedGroups / writeCollapsedGroups 在 Node SSR 与 localStorage 下均安全稳定", async () => {
  const { sidebarProjects } = await loadLibModules();
  const {
    SIDEBAR_COLLAPSED_STORAGE_KEY,
    readCollapsedGroups,
    writeCollapsedGroups
  } = sidebarProjects;

  assert.equal(SIDEBAR_COLLAPSED_STORAGE_KEY, "equaxis.sidebar.collapsedGroups.v1");

  const prevStorage = globalThis.localStorage;
  try {
    // 无 localStorage 时安全返回空对象且写入不抛错
    delete globalThis.localStorage;
    assert.deepEqual(readCollapsedGroups(), {});
    assert.doesNotThrow(() => writeCollapsedGroups({ p1: true }));

    // 模拟可用 localStorage
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, String(v));
      }
    };
    writeCollapsedGroups({ p1: true, p2: false });
    assert.deepEqual(readCollapsedGroups(), { p1: true, p2: false });

    // 损坏 JSON 兜底返回空对象
    store.set(SIDEBAR_COLLAPSED_STORAGE_KEY, "{broken-json");
    assert.deepEqual(readCollapsedGroups(), {});
  } finally {
    if (prevStorage === undefined) {
      delete globalThis.localStorage;
    } else {
      globalThis.localStorage = prevStorage;
    }
  }
});

test("i18n.ts MESSAGES.zh 侧边栏与顶部导航 10 个核心词条已中文化且 MESSAGES.en 保持不变", async () => {
  const { i18n } = await loadLibModules();
  const { translate } = i18n;

  const expectedZh = {
    navChat: "对话",
    navCode: "代码",
    newSession: "新建会话",
    navScheduled: "定时任务",
    navCustomize: "自定义",
    filterActive: "活跃",
    filterArchived: "已归档",
    groupRecent: "最近",
    groupProject: "按项目",
    settingsLabel: "设置"
  };

  const expectedEn = {
    navChat: "Chat",
    navCode: "Code",
    newSession: "New session",
    navScheduled: "Scheduled",
    navCustomize: "Customize",
    filterActive: "Active",
    filterArchived: "Archived",
    groupRecent: "Recent",
    groupProject: "Project",
    settingsLabel: "Settings"
  };

  for (const [key, zhVal] of Object.entries(expectedZh)) {
    assert.equal(translate("zh", key), zhVal, `MESSAGES.zh.${key} 应为 "${zhVal}"`);
  }
  for (const [key, enVal] of Object.entries(expectedEn)) {
    assert.equal(translate("en", key), enVal, `MESSAGES.en.${key} 应保持 "${enVal}"`);
  }
});

test("ProjectGroupMenu 与 SessionRowMenus 可正常编译渲染并保留全部关键 data-testid", async () => {
  const menus = await loadMenuModules();
  const {
    COWORK_ENABLED,
    ProjectGroupMenu,
    SessionViewMenu,
    SessionRowActionMenu,
    SessionTeleportPopover
  } = menus;

  const prevDocument = globalThis.document;
  try {
    globalThis.document = { body: {} };
    const noopRef = { current: null };
    const noop = () => {};

    const projA = makeProject({ id: "p1", name: "Alpha", path: "D:\\work\\alpha" });
    const projB = makeProject({ id: "p2", name: "Beta", path: "D:\\work\\beta" });
    const session = makeSession({ id: "sess-99", cwd: "D:\\work\\alpha" });
    const group = {
      key: "p1",
      kind: "project",
      label: "Alpha",
      path: "D:\\work\\alpha",
      exists: true,
      isActiveProject: false,
      pinned: false,
      lastOpenedAt: 1000,
      totalCount: 1,
      runningCount: 0,
      items: [session],
      registeredProject: projA
    };

    const groupMenuHtml = renderToStaticMarkup(
      React.createElement(ProjectGroupMenu, {
        group,
        pos: { top: 20, left: 20 },
        isZh: true,
        menuRef: noopRef,
        onSwitchProject: noop,
        onNewSession: noop,
        onStartRename: noop,
        onTogglePin: noop,
        onOpenProjectSettings: noop,
        onRemoveProject: noop,
        onClose: noop
      })
    );
    for (const tid of [
      "project-group-menu",
      "project-menu-switch-btn",
      "project-menu-new-session-btn",
      "project-menu-rename-btn",
      "project-menu-pin-btn",
      "project-menu-settings-btn",
      "project-menu-remove-btn"
    ]) {
      assert.ok(groupMenuHtml.includes(`data-testid="${tid}"`), `ProjectGroupMenu 应包含 ${tid}`);
    }

    const viewMenuHtml = renderToStaticMarkup(
      React.createElement(SessionViewMenu, {
        pos: { top: 20, left: 20 },
        isZh: true,
        menuRef: noopRef,
        sessionGroupBy: "project",
        onChangeGroupBy: noop,
        sortBy: "updated",
        onChangeSortBy: noop,
        sessionFilter: "active",
        onChangeFilter: noop,
        showSearch: false,
        onToggleSearch: noop,
        isDefaultView: true,
        onResetDefaults: noop,
        onViewAll: noop,
        onClose: noop
      })
    );
    assert.ok(viewMenuHtml.includes('data-testid="session-view-menu"'));
    assert.ok(viewMenuHtml.includes('data-testid="view-menu-group-trigger"'));
    assert.ok(viewMenuHtml.includes('data-testid="view-menu-archived-switch"'));

    const rowMenuHtml = renderToStaticMarkup(
      React.createElement(SessionRowActionMenu, {
        session,
        pos: { top: 40, left: 40 },
        locale: "zh",
        isPinned: false,
        isArchived: false,
        availableProjects: [projA, projB],
        menuRef: noopRef,
        onRename: noop,
        onTogglePin: noop,
        onCompareSplit: noop,
        onOpenTeleport: noop,
        onMoveToProject: noop,
        onToggleArchive: noop,
        onDelete: noop,
        onClose: noop
      })
    );
    for (const tid of [
      "session-row-menu",
      "row-menu-teleport-btn",
      "row-menu-move-project-btn",
      "delete-session-btn"
    ]) {
      assert.ok(rowMenuHtml.includes(`data-testid="${tid}"`), `SessionRowActionMenu 应包含 ${tid}`);
    }

    const teleportHtml = renderToStaticMarkup(
      React.createElement(SessionTeleportPopover, {
        session,
        pos: { top: 60, left: 60 },
        cwd: "D:\\work\\alpha",
        isZh: true,
        menuRef: noopRef,
        onClose: noop
      })
    );
    for (const tid of [
      "session-teleport-panel",
      "teleport-refresh-btn",
      "teleport-seq-badge",
      "teleport-to-cli-btn",
      "teleport-to-pwa-btn",
      "teleport-release-btn"
    ]) {
      assert.ok(teleportHtml.includes(`data-testid="${tid}"`), `SessionTeleportPopover 应包含 ${tid}`);
    }
    assert.equal(
      teleportHtml.includes('data-testid="teleport-to-companion-btn"'),
      Boolean(COWORK_ENABLED),
      "SessionTeleportPopover 的 Companion 接力项应随 COWORK_ENABLED 开关显隐"
    );
  } finally {
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
  }
});

test("isInternalWorktreePath 识别并过滤 .pi/runtime/worktrees 等伪项目且正常收敛子 worktree 会话", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { isInternalWorktreePath, buildSidebarProjectGroups } = sidebarProjects;

  assert.equal(
    isInternalWorktreePath("C:\\Users\\EDY\\workspace-main\\.pi\\runtime\\worktrees\\default-math-worker"),
    true
  );
  assert.equal(isInternalWorktreePath("/srv/repo/.worktrees/feat-1"), true);
  assert.equal(isInternalWorktreePath("/srv/repo/.equaxis/worktrees/autofix"), true);
  assert.equal(isInternalWorktreePath("C:\\Users\\EDY\\workspace-main"), false);

  const groups = buildSidebarProjectGroups({
    registeredProjects: [
      makeProject({ id: "p-main", name: "workspace-main", path: "D:\\qa\\workspace-main", lastOpenedAt: 2000 }),
      makeProject({
        id: "p-dirty-wt",
        name: "default-math-worker",
        path: "D:\\qa\\workspace-main\\.pi\\runtime\\worktrees\\default-math-worker",
        lastOpenedAt: 9999
      })
    ],
    sessions: [
      makeSession({ id: "s-main", cwd: "D:\\qa\\workspace-main", name: "主对话" }),
      makeSession({
        id: "s-manual-wt",
        cwd: "D:\\qa\\workspace-main\\.pi\\runtime\\worktrees\\manual-tab",
        name: "手工 Worktree"
      })
    ],
    activeCwd: "D:\\qa\\workspace-main",
    sessionGroupBy: "project",
    isZh: true
  });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "p-main");
  assert.deepEqual(
    groups[0].items.map((s) => s.id),
    ["s-main", "s-manual-wt"]
  );
});

test("partitionPinnedSessions、formatCompactRelativeAge 与多维度分组（repo / environment / status）", async () => {
  const { sidebarProjects } = await loadLibModules();
  const {
    buildSidebarProjectGroups,
    formatCompactRelativeAge,
    partitionPinnedSessions
  } = sidebarProjects;

  const baseNow = Date.parse("2026-12-08T00:00:00.000Z");
  assert.equal(formatCompactRelativeAge("2026-12-07T23:59:30.000Z", baseNow), "<1m");
  assert.equal(formatCompactRelativeAge("2026-12-07T23:55:00.000Z", baseNow), "5m");
  assert.equal(formatCompactRelativeAge("2026-12-07T21:00:00.000Z", baseNow), "3h");
  assert.equal(formatCompactRelativeAge("2026-12-04T00:00:00.000Z", baseNow), "4d");
  assert.equal(formatCompactRelativeAge("2024-12-01T00:00:00.000Z", baseNow), "2y");

  const projects = [
    makeProject({ id: "p-main", name: "equaxis-agent", path: "D:\\code\\equaxis-agent", lastOpenedAt: 3000 }),
    makeProject({ id: "p-api", name: "gateway-api", path: "D:\\code\\gateway-api", lastOpenedAt: 2000 })
  ];
  const sessions = [
    makeSession({ id: "s-pin", cwd: "D:\\code\\gateway-api", name: "模型网关 ASR", updatedAt: "2026-12-07T10:00:00.000Z" }),
    makeSession({ id: "s-appr", cwd: "D:\\code\\equaxis-agent", name: "等待审批会话", updatedAt: "2026-12-07T12:00:00.000Z" }),
    makeSession({
      id: "s-wt-run",
      cwd: "D:\\code\\equaxis-agent\\.pi\\runtime\\worktrees\\feat-group",
      name: "Worktree 运行中",
      isRunning: true,
      updatedAt: "2026-12-07T13:00:00.000Z"
    }),
    makeSession({
      id: "s-scratch",
      cwd: "C:\\Users\\EDY\\.equaxis\\scratch-sessions",
      name: "临时草稿",
      updatedAt: "2026-12-07T08:00:00.000Z"
    }),
    makeSession({
      id: "s-arch",
      cwd: "D:\\code\\gateway-api",
      name: "已归档旧任务",
      updatedAt: "2026-12-01T08:00:00.000Z"
    })
  ];
  const sessionMeta = {
    "s-pin": { pinned: true },
    "s-arch": { archived: true }
  };

  const part = partitionPinnedSessions({
    sessions,
    sessionMeta,
    registeredProjects: projects
  });
  assert.deepEqual(
    part.pinnedSessions.map((s) => s.id),
    ["s-pin"]
  );
  assert.equal(part.regularSessions.some((s) => s.id === "s-pin"), false);

  const partSearched = partitionPinnedSessions({
    sessions,
    sessionMeta,
    searchQuery: "gateway-api",
    registeredProjects: projects
  });
  assert.deepEqual(
    partSearched.pinnedSessions.map((s) => s.id),
    ["s-pin"]
  );

  // repo 模式：worktree 并入主仓库，scratch 归入 repo:__no_repo__ 且置后
  const repoGroups = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions: part.regularSessions,
    activeCwd: "D:\\code\\equaxis-agent",
    sessionGroupBy: "repo",
    isZh: true,
    sessionMeta
  });
  assert.equal(repoGroups[0]?.kind, "repo");
  assert.equal(repoGroups[0]?.label, "equaxis-agent");
  assert.deepEqual(
    repoGroups[0]?.items.map((s) => s.id),
    ["s-appr", "s-wt-run"]
  );
  assert.equal(repoGroups[repoGroups.length - 1]?.key, "repo:__no_repo__");
  assert.equal(repoGroups[repoGroups.length - 1]?.label, "无 Repo");

  // environment 模式：本地 / Worktree 隔离 / 临时空间
  const envGroups = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions: part.regularSessions,
    activeCwd: "D:\\code\\equaxis-agent",
    sessionGroupBy: "environment",
    isZh: true,
    sessionMeta
  });
  assert.deepEqual(
    envGroups.map((g) => g.key),
    ["env:local", "env:worktree", "env:scratch"]
  );
  assert.deepEqual(envGroups[1]?.items.map((s) => s.id), ["s-wt-run"]);
  assert.deepEqual(envGroups[2]?.items.map((s) => s.id), ["s-scratch"]);

  // status 模式：待审批 > 运行中 > 已归档 > 空闲
  const statusGroups = buildSidebarProjectGroups({
    registeredProjects: projects,
    sessions: part.regularSessions,
    activeCwd: "D:\\code\\equaxis-agent",
    sessionGroupBy: "status",
    isZh: true,
    sessionMeta,
    pendingApprovalSessionIds: new Set(["s-appr"])
  });
  assert.deepEqual(
    statusGroups.map((g) => g.key),
    ["status:approval", "status:running", "status:archived", "status:idle"]
  );
  assert.deepEqual(statusGroups[0]?.items.map((s) => s.id), ["s-appr"]);
  assert.deepEqual(statusGroups[1]?.items.map((s) => s.id), ["s-wt-run"]);
  assert.deepEqual(statusGroups[2]?.items.map((s) => s.id), ["s-arch"]);
  assert.deepEqual(statusGroups[3]?.items.map((s) => s.id), ["s-scratch"]);
});

test("isInternalCompanionWorkspacePath 过滤 Companion 队友工作区并防止劫持顶层侧栏项目", async () => {
  const { sidebarProjects } = await loadLibModules();
  const { isInternalCompanionWorkspacePath, buildSidebarProjectGroups } = sidebarProjects;

  const docWriterPath = "D:\\test\\my-text-equaxis\\.pi\\companion\\workspaces\\doc-writer";
  assert.equal(isInternalCompanionWorkspacePath(docWriterPath), true);
  assert.equal(isInternalCompanionWorkspacePath("/srv/repo/.pi/companion/workspaces/reviewer"), true);
  assert.equal(isInternalCompanionWorkspacePath("D:\\test\\my-text-equaxis"), false);
  assert.equal(isInternalCompanionWorkspacePath("D:\\test\\doc-writer"), false);
  assert.equal(isInternalCompanionWorkspacePath("D:\\test\\my-text-equaxis\\.pi\\companion"), false);

  const mainSession = makeSession({
    id: "s-main",
    cwd: "D:\\test\\my-text-equaxis",
    name: "hello",
    updatedAt: "2026-12-08T15:50:00.000Z"
  });
  const docWriterSession = makeSession({
    id: "s-doc-writer",
    cwd: docWriterPath,
    name: "doc-writer turn",
    updatedAt: "2026-12-08T16:15:18.000Z"
  });
  const mainProj = makeProject({
    id: "p-main",
    name: "my-text-equaxis",
    path: "D:\\test\\my-text-equaxis",
    lastOpenedAt: 2000
  });
  const dirtyCompanionProj = makeProject({
    id: "p-doc-writer",
    name: "doc-writer",
    path: docWriterPath,
    lastOpenedAt: 999999
  });

  // 1. activeCwd 误切入 Companion 子目录且注册表中混入伪项目时：仍归属父项目且不再生成 doc-writer 顶层组
  const groupsWithParent = buildSidebarProjectGroups({
    registeredProjects: [mainProj, dirtyCompanionProj],
    sessions: [docWriterSession, mainSession],
    activeCwd: docWriterPath,
    sessionGroupBy: "project",
    isZh: true
  });
  assert.equal(groupsWithParent.length, 1);
  assert.equal(groupsWithParent[0].key, "p-main");
  assert.equal(groupsWithParent[0].label, "my-text-equaxis");
  assert.equal(groupsWithParent[0].isActiveProject, true);
  assert.deepEqual(
    groupsWithParent[0].items.map((s) => s.id),
    ["s-doc-writer", "s-main"]
  );

  // 2. 即使父项目未注册且 activeCwd 指向 Companion 内部目录：也不凭空合成 doc-writer 伪项目组
  const groupsWithoutParent = buildSidebarProjectGroups({
    registeredProjects: [],
    sessions: [docWriterSession],
    activeCwd: docWriterPath,
    sessionGroupBy: "project",
    isZh: true
  });
  assert.deepEqual(
    groupsWithoutParent.map((g) => g.key),
    ["__unassigned__"]
  );

  // 3. repo 模式将 Companion 子目录并入主仓库
  const repoGroups = buildSidebarProjectGroups({
    registeredProjects: [mainProj],
    sessions: [docWriterSession, mainSession],
    activeCwd: "D:\\test\\my-text-equaxis",
    sessionGroupBy: "repo",
    isZh: true
  });
  assert.equal(repoGroups.length, 1);
  assert.equal(repoGroups[0].kind, "repo");
  assert.equal(repoGroups[0].label, "my-text-equaxis");

  // 4. environment 模式下保持 env:local（不误标为 env:worktree）
  const envGroups = buildSidebarProjectGroups({
    registeredProjects: [mainProj],
    sessions: [docWriterSession],
    activeCwd: "D:\\test\\my-text-equaxis",
    sessionGroupBy: "environment",
    isZh: true
  });
  assert.deepEqual(
    envGroups.map((g) => g.key),
    ["env:local"]
  );
  assert.deepEqual(
    envGroups[0].items.map((s) => s.id),
    ["s-doc-writer"]
  );
});

test("removing a project hides its history even when pinned, nested, active or restored at startup", async () => {
  const { sidebarProjects: lib } = await loadLibModules();
  const parent = makeProject({ id: "parent", path: "D:/work" });
  const project = makeProject({ id: "removed", path: "D:/work/demo" });
  const sessions = [
    makeSession({id:"pinned", cwd:"d:\\Work\\Demo"}),
    makeSession({id:"child", cwd:"d:/work/demo/.worktrees/refactor"}),
    makeSession({id:"old", cwd:"D:/elsewhere"}),
    makeSession({id:"scratch", cwd:"D:/user/.equaxis/scratch-sessions/tmp"}),
    makeSession({id:"actual", cwd:"D:/work"}),
    makeSession({id:"internal", cwd:"D:/work/.pi/runtime/worktrees/fix"}),
    makeSession({id:"chat", cwd:"D:/elsewhere"})
  ];
  const meta = {pinned:{pinned:true}, chat:{mode:"chat"}};
  const visible = lib.listSidebarSessions(sessions, meta, "code", [parent]);
  assert.deepEqual(visible.map(x=>x.id),["scratch","actual","internal"]);
  assert.deepEqual(lib.listSidebarSessions(sessions,meta,"chat",[parent]).map(x=>x.id),["chat"]);
  const shown = lib.listSidebarSessions(sessions,meta,"code",[parent,project]);
  assert.deepEqual(shown.map(x=>x.id),["pinned","child","scratch","actual","internal"]);
  for (const sessionGroupBy of ["project", "repo", "environment", "recent", "status"]) {
    const groups = lib.buildSidebarProjectGroups({ registeredProjects:[parent], sessions:visible,
      activeCwd:project.path, sessionGroupBy, isZh:true });
    // A "recent" grouping carries the current cwd for actions, but is not a project.
    assert.ok(!groups.some(g => (g.kind === "project" || g.kind === "repo") &&
      g.path.toLowerCase() === project.path.toLowerCase()));
    assert.deepEqual(groups.flatMap(g=>g.items.map(x=>x.id)).sort(), ["actual","internal","scratch"]);
  }
  assert.equal(sessions.length,7);
});

test("createSidebarWorkspaceFilter recognizes linked sibling worktrees of registered projects while rejecting unowned repos", async () => {
  const { sidebarProjects: lib } = await loadLibModules();
  const mainRepo = makeProject({ id: "p-main", path: "D:/work/repo" });
  const siblingWt = "D:/work/repo-wt-feat-e2e-wt-exit";
  const unrelatedWt = "D:/other/external-wt-branch";

  const ownedFilter = lib.createSidebarWorkspaceFilter(
    [mainRepo],
    [
      { path: "D:/work/repo", branch: "main", head: "aaa", isMain: true, dirty: false },
      { path: siblingWt, branch: "feat/e2e-wt-exit", head: "bbb", isMain: false, dirty: false }
    ]
  );
  assert.equal(ownedFilter("D:/work/repo"), true);
  assert.equal(ownedFilter(siblingWt), true);
  assert.equal(ownedFilter(unrelatedWt), false);

  // When main worktree does NOT belong to any registered project, sibling worktrees are still rejected
  const foreignFilter = lib.createSidebarWorkspaceFilter(
    [mainRepo],
    [
      { path: "D:/other/external", branch: "main", head: "ccc", isMain: true, dirty: false },
      { path: unrelatedWt, branch: "feat/x", head: "ddd", isMain: false, dirty: false }
    ]
  );
  assert.equal(foreignFilter(unrelatedWt), false);
  assert.equal(foreignFilter("D:/other/external"), false);

  // Empty/non-main-only worktree list does not authorize unrelated workspace
  const noMainFilter = lib.createSidebarWorkspaceFilter(
    [mainRepo],
    [{ path: siblingWt, branch: "feat/e2e-wt-exit", head: "bbb", isMain: false, dirty: false }]
  );
  assert.equal(noMainFilter(siblingWt), false);
});

test("canonicalPath lets Windows 8.3 short project paths match canonical worktrees and group main sessions", async () => {
  const { sidebarProjects: lib } = await loadLibModules();
  const shortRepo = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\t\\repo";
  const canonRepo = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\repo";
  const siblingWt = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\repo-wt-feat";
  const project = makeProject({ id: "p-83", name: "repo", path: shortRepo, canonicalPath: canonRepo });
  const worktrees = [
    { path: canonRepo, branch: "main", head: "aaa", isMain: true, dirty: false },
    { path: siblingWt, branch: "feat/x", head: "bbb", isMain: false, dirty: false }
  ];

  const filter = lib.createSidebarWorkspaceFilter([project], worktrees);
  assert.equal(filter(shortRepo), true);
  assert.equal(filter(canonRepo), true);
  assert.equal(filter(siblingWt), true);

  const sessions = [
    makeSession({ id: "s-short", cwd: shortRepo }),
    makeSession({ id: "s-canon", cwd: canonRepo }),
    makeSession({ id: "s-wt", cwd: siblingWt }),
    makeSession({ id: "s-foreign", cwd: "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\other" })
  ];
  const visible = lib.listSidebarSessions(sessions, {}, "code", [project], worktrees);
  assert.deepEqual(visible.map((s) => s.id), ["s-short", "s-canon", "s-wt"]);

  const grouped = lib.buildSidebarProjectGroups({
    registeredProjects: [project],
    sessions: visible,
    activeCwd: canonRepo,
    sessionGroupBy: "project",
    isZh: false
  });
  const projGroup = grouped.find((g) => g.key === "p-83");
  assert.ok(projGroup);
  assert.equal(projGroup.isActiveProject, true);
  assert.deepEqual(projGroup.items.map((s) => s.id).sort(), ["s-canon", "s-short"]);
});
