import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-sidebar-multi-proj-ui-${process.pid}-`)
);
const outfile = path.join(cacheDir, "bundle.mjs");

let compiledPromise = null;
async function loadCompiledModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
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

      const result = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { SessionSidebar } from "./src/renderer/components/SessionSidebar.tsx";',
            'export { WorkspaceRightMenu } from "./src/renderer/components/workspace/WorkspaceRightMenu.tsx";',
            'export { moveSessionInManualOrder, sortSessionList } from "./src/renderer/lib/session-order.ts";',
            'export { computeSessionScreenDropTarget } from "./src/renderer/lib/session-screen-drop.ts";',
            'export { commitSessionDragDrop } from "./src/renderer/components/sidebar/useSessionDrag.ts";'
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
          "zustand/*"
        ],
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });

      assert.equal(result.errors.length, 0, "esbuild 编译 SessionSidebar 应零错误");
      assert.equal(result.warnings.length, 0, "esbuild 编译 SessionSidebar 应零告警");

      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时缓存失败时静默忽略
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
    sessionCount: overrides.sessionCount ?? 0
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

test("SessionSidebar 多项目树同时渲染老项目、0 会话新项目 my-text-equaxis、未归属会话与中文文案，且过滤失效项目", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();

  const registeredProjects = [
    makeProject({
      id: "proj-equaxis",
      name: "equaxis-agent",
      path: "D:\\test\\equaxis-agent",
      pinned: true,
      lastOpenedAt: 2000,
      sessionCount: 2
    }),
    makeProject({
      id: "proj-my-text",
      name: "my-text-equaxis",
      path: "D:\\test\\my-text-equaxis",
      pinned: false,
      lastOpenedAt: 3000,
      sessionCount: 0
    }),
    makeProject({
      id: "proj-ghost",
      name: "ghost-deleted-project",
      path: "D:\\test\\ghost-deleted-project",
      exists: false,
      lastOpenedAt: 9999,
      sessionCount: 0
    })
  ];

  const sessions = [
    makeSession({
      id: "sess-legacy-1",
      cwd: "D:\\test\\equaxis-agent",
      name: "重构侧边栏架构",
      isRunning: true,
      updatedAt: "2026-12-05T10:00:00.000Z"
    }),
    makeSession({
      id: "sess-legacy-wt",
      cwd: "D:\\test\\equaxis-agent\\.worktrees\\feat-sidebar",
      name: "隔离 Worktree 调试",
      isRunning: false,
      updatedAt: "2026-12-05T09:30:00.000Z"
    }),
    makeSession({
      id: "sess-scratch-1",
      cwd: "C:\\Users\\demo\\.equaxis\\scratch-sessions",
      name: "临时调试草稿",
      isRunning: false,
      updatedAt: "2026-12-05T09:00:00.000Z"
    })
  ];

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\test\\my-text-equaxis",
    topMode: "code",
    sidebarView: "sessions",
    sessionGroupBy: "project",
    sessionFilter: "active",
    registeredProjects,
    sessions,
    activeSessionId: "sess-legacy-1",
    splitSessionId: null,
    sessionMeta: {},
    scheduledTasks: [],
    approvals: [],
    backgroundTasks: null
  });

  const html = renderToStaticMarkup(React.createElement(SessionSidebar));

  // 中文文案与顶部主按钮
  assert.ok(html.includes('data-testid="sidebar-new-session-btn"'), "应包含新建会话主按钮 testid");
  assert.ok(html.includes('data-testid="sidebar-new-project-btn"'), "应包含新建/打开项目按钮 testid");
  for (const zhText of ["新建会话", "设置", "对话", "代码", "任务中心", "自定义"]) {
    assert.ok(html.includes(zhText), `侧边栏应渲染简体中文文案「${zhText}」`);
  }

  // 统一标题栏展示有效项目数（2 个真实项目）与操作按钮
  assert.ok(html.includes('data-testid="sidebar-projects-header"'));
  assert.ok(html.includes("项目 (2)"), "应显示项目数量 2（不含失效项目与未归属组）");
  assert.ok(html.includes('data-testid="session-view-menu-btn"'));
  assert.ok(html.includes('data-testid="session-quick-new-btn"'));

  // 老项目、0 会话新项目 my-text-equaxis、未归属临时会话均同时展示，失效项目不渲染
  assert.ok(html.includes('data-testid="project-group-proj-equaxis"'));
  assert.ok(html.includes('data-testid="project-running-badge-proj-equaxis"'), "应展示运行中脉冲徽标");
  assert.ok(html.includes('data-testid="project-group-proj-my-text"'));
  assert.ok(html.includes("my-text-equaxis"));
  assert.ok(html.includes('data-testid="project-empty-new-btn-proj-my-text"'), "0 会话项目应展示紧凑新建引导");
  assert.ok(html.includes("暂无会话 · 点击新建"));
  assert.ok(html.includes('data-testid="session-group-__unassigned__"'));
  assert.ok(html.includes('data-testid="session-row-sess-scratch-1"'));
  assert.ok(html.includes('data-testid="unassigned-new-session-btn"'));

  assert.equal(html.includes("ghost-deleted-project"), false, "exists: false 的失效项目不应渲染");
  assert.equal(html.includes("project-group-proj-ghost"), false);

  // 每个有效项目行均渲染新建会话 + 按钮与更多操作 ⋯ 按钮
  for (const key of ["proj-equaxis", "proj-my-text"]) {
    assert.ok(html.includes(`data-testid="project-new-session-btn-${key}"`), `项目 ${key} 应渲染 + 按钮`);
    assert.ok(html.includes(`data-testid="project-more-btn-${key}"`), `项目 ${key} 应渲染 ⋯ 按钮`);
  }
});

test("移除项目后 46 条项目历史和 52 条其他历史不会混入真正的临时会话", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();
  const prev = useDesktopStore.getState();
  const cwd = "D:/work/demo";
  const sessions = [
    ...Array.from({ length: 46 }, (_, i) => makeSession({ id: `removed-${i}`, cwd })),
    ...Array.from({ length: 52 }, (_, i) => makeSession({ id: `older-${i}`, cwd: "D:/old" })),
    makeSession({ id: "scratch", cwd: "C:/Users/demo/.equaxis/scratch-sessions/only" })
  ];
  try {
    useDesktopStore.setState({
      locale: "zh", topMode: "code", sidebarView: "sessions", sessionGroupBy: "project",
      sessionFilter: "active", registeredProjects: [], activeSessionId: "removed-0",
      cwd, sessions, sessionMeta: { "removed-1": { pinned: true } }
    });
    const html = renderToStaticMarkup(React.createElement(SessionSidebar));
    assert.equal((html.match(/data-testid="session-row-/g) ?? []).length, 1);
    assert.ok(html.includes('data-testid="session-row-scratch"'));
    assert.ok(html.includes("临时会话"));
    assert.doesNotMatch(html, /其他会话|session-row-(?:removed|older)-|展开其余/);
    assert.equal(useDesktopStore.getState().sessions.length, 99);

    useDesktopStore.setState({ sessions: sessions.slice(0, -1) });
    const empty = renderToStaticMarkup(React.createElement(SessionSidebar));
    assert.ok(empty.includes('data-testid="sidebar-open-history"'));
    assert.doesNotMatch(empty, /session-group-__unassigned__|data-testid="session-row-/);
  } finally {
    useDesktopStore.setState(prev, true);
  }
});

test("SessionSidebar 多项目视图超过 6 条会话时折叠显示「展开其余 …」并对末尾活跃会话保底可见", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();

  const registeredProjects = [
    makeProject({
      id: "proj-many",
      name: "equaxis-core",
      path: "D:\\test\\equaxis-core",
      lastOpenedAt: 5000
    }),
    makeProject({
      id: "proj-empty",
      name: "my-text-equaxis",
      path: "D:\\test\\my-text-equaxis",
      lastOpenedAt: 4000
    })
  ];

  const manySessions = Array.from({ length: 9 }, (_, idx) => {
    const n = idx + 1;
    const min = String(59 - idx).padStart(2, "0");
    return makeSession({
      id: `sess-${n}`,
      cwd: "D:\\test\\equaxis-core",
      name: `核心会话 ${n}`,
      updatedAt: `2026-12-05T10:${min}:00.000Z`
    });
  });

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\test\\equaxis-core",
    sidebarView: "sessions",
    sessionGroupBy: "project",
    sessionFilter: "active",
    registeredProjects,
    sessions: manySessions,
    activeSessionId: "sess-1",
    splitSessionId: null,
    sessionMeta: {}
  });

  const html = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(html.includes('data-testid="session-row-sess-1"'));
  assert.ok(html.includes('data-testid="session-row-sess-6"'));
  assert.equal(html.includes('data-testid="session-row-sess-8"'), false, "第 8 条非活跃会话应被折叠");
  assert.ok(html.includes('data-testid="project-expand-btn-proj-many"'));
  assert.ok(html.includes("展开其余 3 条会话"));

  // 当第 8 条为当前活跃会话时，需保底显示在可见区域且剩余折叠数同步变为 2
  useDesktopStore.setState({ activeSessionId: "sess-8" });
  const htmlWithActive8 = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(htmlWithActive8.includes('data-testid="session-row-sess-8"'), "活跃第 8 条会话应保底可见");
  assert.ok(htmlWithActive8.includes("展开其余 2 条会话"));
});

test("SessionSidebar 在 recent 不分组模式下渲染全部会话计数与所属项目名小胶囊", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\test\\equaxis-agent",
    sidebarView: "sessions",
    sessionGroupBy: "recent",
    sessionFilter: "active",
    registeredProjects: [
      makeProject({ id: "proj-a", name: "equaxis-agent", path: "D:\\test\\equaxis-agent" }),
      makeProject({ id: "proj-b", name: "my-text-equaxis", path: "D:\\test\\my-text-equaxis" })
    ],
    sessions: [
      makeSession({ id: "s-a", cwd: "D:\\test\\equaxis-agent", name: "主仓库任务" }),
      makeSession({ id: "s-b", cwd: "D:\\test\\my-text-equaxis", name: "新项目初始化" }),
      makeSession({
        id: "s-c",
        cwd: "C:\\Users\\demo\\.equaxis\\scratch-sessions",
        name: "临时记录"
      })
    ],
    activeSessionId: "s-a",
    sessionMeta: {}
  });

  const html = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(html.includes("全部会话 (3)"), "不分组模式标题栏应显示全部会话总数");
  assert.ok(html.includes('data-testid="session-group-__all__"'));
  assert.ok(html.includes('data-testid="session-project-pill-s-a"'));
  assert.ok(html.includes('data-testid="session-project-pill-s-b"'));
  assert.ok(html.includes('data-testid="session-project-pill-s-c"'));
  assert.ok(html.includes("my-text-equaxis"));
});

test("SessionSidebar 存在置顶会话时渲染独立「已置顶」分区且去重，并支持 Repo/环境/状态分组视图", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();

  const registeredProjects = [
    makeProject({ id: "proj-a", name: "equaxis-agent", path: "D:\\work\\equaxis-agent", lastOpenedAt: 3000 }),
    makeProject({ id: "proj-b", name: "gateway-asr", path: "D:\\work\\gateway-asr", lastOpenedAt: 1000 })
  ];
  const sessions = [
    makeSession({ id: "s-pin-1", cwd: "D:\\work\\gateway-asr", name: "模型网关 ASR" }),
    makeSession({ id: "s-run-1", cwd: "D:\\work\\equaxis-agent\\.pi\\runtime\\worktrees\\feat-ui", name: "UI 重构", isRunning: true }),
    makeSession({ id: "s-idle-1", cwd: "D:\\work\\equaxis-agent", name: "常规修复", isRunning: false })
  ];

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\work\\equaxis-agent",
    topMode: "code",
    sidebarView: "sessions",
    sessionGroupBy: "project",
    sessionFilter: "active",
    registeredProjects,
    sessions,
    activeSessionId: "s-run-1",
    splitSessionId: null,
    sessionMeta: { "s-pin-1": { pinned: true } },
    approvals: [],
    backgroundTasks: {
      totalRunning: 1,
      totalPendingApprovals: 1,
      managedByHub: false,
      sessions: [
        {
          sessionId: "s-idle-1",
          cwd: "D:\\work\\equaxis-agent",
          isRunning: false,
          pendingApprovalCount: 1,
          detached: false,
          elapsedMs: 1000
        }
      ],
      pendingApprovals: []
    }
  });

  const pinnedProjectHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(pinnedProjectHtml.includes('data-testid="sidebar-pinned-section"'));
  assert.ok(pinnedProjectHtml.includes("已置顶"));
  assert.ok(pinnedProjectHtml.includes("项目列表"));
  assert.ok(pinnedProjectHtml.includes('data-testid="session-unpin-btn-s-pin-1"'));
  assert.equal(
    pinnedProjectHtml.includes('data-testid="session-project-pill-s-pin-1"'),
    false,
    "置顶区行内不应额外插入项目胶囊挤占标题空间"
  );
  assert.ok(
    pinnedProjectHtml.includes("hidden items-center gap-0.5 group-hover:flex"),
    "操作按钮默认应隐藏不占位，避免挤压长标题"
  );
  assert.equal(
    pinnedProjectHtml.split('data-testid="session-row-s-pin-1"').length - 1,
    1,
    "已置顶会话仅应出现在顶置「已置顶」分区中一次，不应在下方项目组重复渲染"
  );

  // 切换为按状态分组
  useDesktopStore.setState({ sessionGroupBy: "status" });
  const statusHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(statusHtml.includes("状态 (2)"));
  assert.ok(statusHtml.includes('data-testid="session-group-status:approval"'));
  assert.ok(statusHtml.includes('data-testid="session-group-status:running"'));
  assert.equal(statusHtml.includes('data-testid="unassigned-new-session-btn"'), false);

  // 切换为按环境分组
  useDesktopStore.setState({ sessionGroupBy: "environment" });
  const envHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(envHtml.includes("环境 (2)"));
  assert.ok(envHtml.includes('data-testid="session-group-env:local"'));
  assert.ok(envHtml.includes('data-testid="session-group-env:worktree"'));
  assert.equal(envHtml.includes('data-testid="unassigned-new-session-btn"'), false);

  // 切换为按 Repo 分组
  useDesktopStore.setState({ sessionGroupBy: "repo" });
  const repoHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(repoHtml.includes("Repo (1)"));
  assert.equal(repoHtml.includes('data-testid="unassigned-new-session-btn"'), false);
});

test("Chat 与 Code 会话列表及模式切换严格隔离且自动记忆各自上次活跃会话", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();

  const registeredProjects = [
    makeProject({ id: "proj-code", name: "equaxis-agent", path: "D:\\work\\equaxis-agent", lastOpenedAt: 5000 })
  ];
  const sessions = [
    makeSession({ id: "code-sess-1", cwd: "D:\\work\\equaxis-agent", name: "重构核心模块" }),
    makeSession({ id: "chat-sess-1", cwd: "D:\\work\\equaxis-agent", name: "聊聊架构思路" })
  ];
  const sessionMeta = {
    "chat-sess-1": { mode: "chat" }
  };

  useDesktopStore.setState({
    locale: "zh",
    cwd: "D:\\work\\equaxis-agent",
    topMode: "code",
    sidebarView: "sessions",
    sessionGroupBy: "project",
    sessionFilter: "active",
    registeredProjects,
    sessions,
    activeSessionId: "code-sess-1",
    lastActiveSessionByMode: { chat: null, code: "code-sess-1" },
    sessionMeta
  });

  const codeHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(codeHtml.includes('data-testid="session-row-code-sess-1"'));
  assert.equal(codeHtml.includes('data-testid="session-row-chat-sess-1"'), false, "Code 模式下不得显示 Chat 会话");
  assert.ok(codeHtml.includes('data-testid="sidebar-new-project-btn"'));

  useDesktopStore.setState({ topMode: "chat", activeSessionId: "chat-sess-1" });
  const chatHtml = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.ok(chatHtml.includes("对话 (1)"));
  assert.ok(chatHtml.includes('data-testid="session-row-chat-sess-1"'));
  assert.equal(chatHtml.includes('data-testid="session-row-code-sess-1"'), false, "Chat 模式下不得显示 Code 会话");
  assert.equal(chatHtml.includes('data-testid="sidebar-new-project-btn"'), false, "Chat 模式应隐藏新建项目按钮");
  assert.equal(chatHtml.includes('data-testid="project-group-proj-code"'), false, "Chat 模式不应展示代码项目文件夹树");
  assert.equal(chatHtml.includes('data-testid="session-project-pill-chat-sess-1"'), false, "Chat 模式不展示所属项目胶囊");

  // 验证从 Code 切换到暂无 Chat 会话的空模式时进入干净欢迎页并记忆 Code 活跃会话，切回时自动恢复
  useDesktopStore.setState({
    topMode: "code",
    sessions: [sessions[0]],
    sessionMeta: {},
    activeSessionId: "code-sess-1",
    lastActiveSessionByMode: { chat: null, code: null }
  });
  useDesktopStore.getState().setTopMode("chat");
  assert.equal(useDesktopStore.getState().topMode, "chat");
  assert.equal(useDesktopStore.getState().activeSessionId, null, "切到空 Chat 模式应回到欢迎页而非残留 Code 会话");
  assert.equal(useDesktopStore.getState().lastActiveSessionByMode.code, "code-sess-1");

  useDesktopStore.getState().setTopMode("code");
  assert.equal(useDesktopStore.getState().topMode, "code");
  assert.equal(useDesktopStore.getState().activeSessionId, "code-sess-1", "切回 Code 模式应自动恢复上次活跃 Code 会话");
});

test("分屏对比支持对当前活跃会话、最大化面板恢复以及 Chat 模式独立分屏隔离", async () => {
  const { useDesktopStore } = await loadCompiledModules();

  const origWindow = globalThis.window;
  globalThis.window = {
    equaxis: {
      sessionsRead: async ({ sessionPath }) => ({
        session: makeSession({
          id: sessionPath.replace(/\.jsonl$/, ""),
          path: sessionPath,
          name: sessionPath
        }),
        messages: [{ id: "m-split-1", role: "user", text: `loaded:${sessionPath}`, timestamp: 1 }],
        model: null,
        thinkingLevel: "off"
      })
    }
  };

  try {
    const codeA = makeSession({
      id: "code-a",
      path: "code-a.jsonl",
      cwd: "D:\\work\\repo",
      name: "命令检查",
      updatedAt: "2026-12-08T10:00:00.000Z"
    });
    const codeB = makeSession({
      id: "code-b",
      path: "code-b.jsonl",
      cwd: "D:\\work\\repo",
      name: "对照会话",
      updatedAt: "2026-12-08T09:00:00.000Z"
    });
    const chatA = makeSession({
      id: "chat-a",
      path: "chat-a.jsonl",
      cwd: "D:\\work\\repo",
      name: "Chat A",
      updatedAt: "2026-12-08T10:00:00.000Z"
    });
    const chatB = makeSession({
      id: "chat-b",
      path: "chat-b.jsonl",
      cwd: "D:\\work\\repo",
      name: "Chat B",
      updatedAt: "2026-12-08T08:00:00.000Z"
    });

    // 1. Code 模式：正在查看 codeA 且当前最大化了 diff 面板时，点击当前行「分屏对比」
    useDesktopStore.setState({
      locale: "zh",
      cwd: "D:\\work\\repo",
      topMode: "code",
      activeSessionId: "code-a",
      splitSessionId: null,
      maximizedPane: "diff",
      openPanes: ["diff"],
      paneLayout: { type: "leaf", pane: "diff" },
      sessions: [codeA, codeB, chatA, chatB],
      sessionMeta: {
        "chat-a": { mode: "chat" },
        "chat-b": { mode: "chat" }
      },
      messagesBySession: {}
    });

    await useDesktopStore.getState().selectSession(codeA, { split: true });
    let s = useDesktopStore.getState();
    assert.equal(s.splitSessionId, "code-b", "点击当前活跃会话的分屏对比应自动挑选同模式伴侣会话");
    assert.equal(s.topMode, "code");
    assert.equal(s.maximizedPane, null, "分屏对比应退出其他面板最大化以便立即展示分屏");
    assert.ok(s.openPanes.includes("chat"), "分屏对比应确保 chat 面板在布局中打开");

    // 2. 只有单个会话时，点击当前行仍应进入分屏而不静默失效
    useDesktopStore.setState({
      activeSessionId: "code-a",
      splitSessionId: null,
      sessions: [codeA],
      sessionMeta: {}
    });
    await useDesktopStore.getState().selectSession(codeA, { split: true });
    assert.equal(useDesktopStore.getState().splitSessionId, "code-a");

    // 3. Chat 模式：分屏对比应停留在 Chat 模式
    useDesktopStore.setState({
      topMode: "chat",
      activeSessionId: "chat-a",
      splitSessionId: null,
      sessions: [codeA, codeB, chatA, chatB],
      sessionMeta: {
        "chat-a": { mode: "chat" },
        "chat-b": { mode: "chat" }
      },
      messagesBySession: {}
    });

    await useDesktopStore.getState().selectSession(chatA, { split: true });
    s = useDesktopStore.getState();
    assert.equal(s.topMode, "chat", "Chat 会话分屏对比不得跳回 Code 模式");
    assert.equal(s.splitSessionId, "chat-b");
  } finally {
    globalThis.window = origWindow;
  }
});

test("会话拖拽自由移动支持手动排序、移到最上方、置顶、跨项目迁移与拖入屏幕四向分屏", async () => {
  const {
    useDesktopStore,
    moveSessionInManualOrder,
    sortSessionList,
    computeSessionScreenDropTarget,
    commitSessionDragDrop
  } = await loadCompiledModules();

  // 1. 手动排序与移至最上方
  assert.deepEqual(
    moveSessionInManualOrder(["s1", "s2", "s3"], "s3", null, "top"),
    ["s3", "s1", "s2"]
  );
  assert.deepEqual(
    moveSessionInManualOrder(["s1", "s2", "s3"], "s3", "s2", "before"),
    ["s1", "s3", "s2"]
  );
  const s1 = makeSession({ id: "s1", cwd: "D:\\work\\p1", name: "S1", updatedAt: "2026-12-08T10:00:00.000Z" });
  const s2 = makeSession({ id: "s2", cwd: "D:\\work\\p1", name: "S2", updatedAt: "2026-12-08T09:00:00.000Z" });
  const s3 = makeSession({ id: "s3", cwd: "D:\\work\\p2", name: "S3", updatedAt: "2026-12-08T08:00:00.000Z" });
  assert.deepEqual(
    sortSessionList([s1, s2, s3], {}, "manual", ["s3", "s1", "s2"]).map((item) => item.id),
    ["s3", "s1", "s2"]
  );

  // 2. 屏幕四向分屏热区命中计算（与终端窗格一致的 28% 边缘 + 中心打开）
  const mockWsEl = {
    getBoundingClientRect: () => ({ left: 200, top: 40, right: 1200, bottom: 840, width: 1000, height: 800 })
  };
  assert.equal(computeSessionScreenDropTarget(240, 440, mockWsEl)?.zone, "left");
  assert.equal(computeSessionDropZoneRectCheck(computeSessionScreenDropTarget(1160, 440, mockWsEl)), "right");
  assert.equal(computeSessionScreenDropTarget(700, 80, mockWsEl)?.zone, "top");
  assert.equal(computeSessionScreenDropTarget(700, 800, mockWsEl)?.zone, "bottom");
  assert.equal(computeSessionScreenDropTarget(700, 440, mockWsEl)?.zone, "center");

  function computeSessionDropZoneRectCheck(preview) {
    assert.ok(preview);
    assert.equal(preview.rect.left, 500);
    assert.equal(preview.rect.width, 500);
    return preview.zone;
  }

  // 3. commitSessionDragDrop 全路径联动
  const reassignCalls = [];
  const pinCalls = [];
  const origWindow = globalThis.window;
  globalThis.window = {
    equaxis: {
      sessionsRead: async ({ sessionPath }) => ({
        session: makeSession({ id: sessionPath.replace(/\.jsonl$/, ""), path: sessionPath, name: sessionPath }),
        messages: [],
        model: null,
        thinkingLevel: "off"
      }),
      sessionsReassign: async ({ sessionId, targetCwd }) => {
        reassignCalls.push({ sessionId, targetCwd });
        return {
          session: makeSession({ id: sessionId, path: `${sessionId}.jsonl`, cwd: targetCwd, name: sessionId }),
          sessions: [
            s1,
            s2,
            makeSession({ id: "s3", cwd: targetCwd, name: "S3", updatedAt: "2026-12-08T08:00:00.000Z" })
          ]
        };
      },
      sessionMetaUpdate: async ({ sessionId, patch }) => {
        pinCalls.push({ sessionId, patch });
        return { ...useDesktopStore.getState().sessionMeta, [sessionId]: { ...useDesktopStore.getState().sessionMeta[sessionId], ...patch } };
      },
      projectsList: async () => [],
      sessionTasksList: async () => ({ items: [] })
    }
  };

  try {
    let manualOrder = ["s1", "s2", "s3"];
    let expandedKey = null;
    useDesktopStore.setState({
      cwd: "D:\\work\\p1",
      topMode: "code",
      activeSessionId: "s1",
      splitSessionId: null,
      splitCompareSide: "right",
      maximizedPane: "diff",
      openPanes: ["diff"],
      paneLayout: { type: "leaf", pane: "diff" },
      sessions: [s1, s2, s3],
      sessionMeta: {},
      messagesBySession: {}
    });

    // 3a. 拖到「置顶」并移至最上方
    await commitSessionDragDrop({
      draggedSession: s3,
      target: { kind: "pinned" },
      sessionMeta: useDesktopStore.getState().sessionMeta,
      currentOrderedIds: manualOrder,
      applyManualOrder: (next) => {
        manualOrder = next;
      }
    });
    assert.equal(useDesktopStore.getState().sessionMeta.s3?.pinned, true);
    assert.deepEqual(manualOrder, ["s3", "s1", "s2"]);

    // 3b. 将已置顶会话拖到另一个项目头部（迁移项目 + 取消置顶 + 展开项目 + 放至顶部）
    await commitSessionDragDrop({
      draggedSession: s3,
      target: {
        kind: "project",
        projectKey: "proj-p1",
        projectPath: "D:\\work\\p1",
        label: "p1",
        firstSessionId: "s1"
      },
      sessionMeta: useDesktopStore.getState().sessionMeta,
      currentOrderedIds: manualOrder,
      applyManualOrder: (next) => {
        manualOrder = next;
      },
      onExpandProjectKey: (k) => {
        expandedKey = k;
      }
    });
    assert.equal(expandedKey, "proj-p1");
    assert.equal(reassignCalls[0]?.targetCwd, "D:\\work\\p1");
    assert.equal(useDesktopStore.getState().sessionMeta.s3?.pinned, false);
    assert.deepEqual(manualOrder, ["s3", "s1", "s2"]);

    // 3c. 拖入屏幕上方直接加入多会话二分屏树（上方分屏）
    const topPreview = computeSessionScreenDropTarget(700, 80, mockWsEl);
    await commitSessionDragDrop({
      draggedSession: s2,
      target: { kind: "screen", preview: topPreview },
      sessionMeta: useDesktopStore.getState().sessionMeta,
      currentOrderedIds: manualOrder,
      applyManualOrder: (next) => {
        manualOrder = next;
      }
    });
    assert.equal(useDesktopStore.getState().maximizedPane, null);
    assert.ok(useDesktopStore.getState().openPanes.includes("chat"));
    assert.ok(useDesktopStore.getState().openPanes.includes("session:s2"));
    assert.equal(useDesktopStore.getState().paneLayout.direction, "vertical");
    assert.equal(useDesktopStore.getState().paneLayout.first.pane, "session:s2");

    // 3c-2. 再拖入第 3 个会话 s3 到 s2 的右侧，主界面同时容纳 3 个独立对话且互不覆盖
    const mockMultiWsEl = {
      getBoundingClientRect: () => ({ left: 200, top: 40, right: 1200, bottom: 840, width: 1000, height: 800 }),
      querySelectorAll: () => [
        {
          getAttribute: (name) => (name === "data-pane-id" ? "chat" : null),
          getBoundingClientRect: () => ({ left: 200, top: 440, right: 1200, bottom: 840, width: 1000, height: 400 })
        },
        {
          getAttribute: (name) => (name === "data-pane-id" ? "session:s2" : null),
          getBoundingClientRect: () => ({ left: 200, top: 40, right: 1200, bottom: 440, width: 1000, height: 400 })
        }
      ]
    };
    const s2RightPreview = computeSessionScreenDropTarget(1100, 240, mockMultiWsEl, "s3");
    assert.equal(s2RightPreview?.targetPane, "session:s2");
    assert.equal(s2RightPreview?.zone, "right");
    await commitSessionDragDrop({
      draggedSession: s3,
      target: { kind: "screen", preview: s2RightPreview },
      sessionMeta: useDesktopStore.getState().sessionMeta,
      currentOrderedIds: manualOrder,
      applyManualOrder: (next) => {
        manualOrder = next;
      }
    });
    assert.ok(useDesktopStore.getState().openPanes.includes("chat"));
    assert.ok(useDesktopStore.getState().openPanes.includes("session:s2"));
    assert.ok(useDesktopStore.getState().openPanes.includes("session:s3"));

    // 关闭其中一个对话窗格不影响其余对话继续保留
    useDesktopStore.getState().closePane("session:s3");
    assert.equal(useDesktopStore.getState().openPanes.includes("session:s3"), false);
    assert.ok(useDesktopStore.getState().openPanes.includes("session:s2"));

    // 3d. 拖入屏幕中心（落到 chat 窗格）直接切换为主会话并原地互换槽位不重复
    const centerPreview = computeSessionScreenDropTarget(700, 640, mockMultiWsEl, "s2");
    assert.equal(centerPreview?.zone, "center");
    assert.equal(centerPreview?.targetPane, "chat");
    await commitSessionDragDrop({
      draggedSession: s2,
      target: { kind: "screen", preview: centerPreview },
      sessionMeta: useDesktopStore.getState().sessionMeta,
      currentOrderedIds: manualOrder,
      applyManualOrder: (next) => {
        manualOrder = next;
      }
    });
    assert.equal(useDesktopStore.getState().activeSessionId, "s2");
    assert.ok(pinCalls.length >= 2);

    // 3e. 非当前 activeSessionId 的分屏窗格支持定向 abortAgent / compactSession
    const abortCalls = [];
    const compactCalls = [];
    globalThis.window.equaxis.agentAbort = async ({ sessionId }) => {
      abortCalls.push(sessionId);
    };
    globalThis.window.equaxis.agentCompact = async ({ sessionId }) => {
      compactCalls.push(sessionId);
    };
    await useDesktopStore.getState().abortAgent("s1");
    await useDesktopStore.getState().compactSession("s1");
    assert.deepEqual(abortCalls, ["s1"]);
    assert.deepEqual(compactCalls, ["s1"]);

    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.window = origWindow;
  }
});

test("SessionSidebar 不再挂载 SidebarSwarmBucket，且仅有 Swarm Worker 会话的分组按空项目展示 0 计数与新建引导", async () => {
  const { useDesktopStore, SessionSidebar } = await loadCompiledModules();

  const projPath = "D:\\test\\swarm-only-repo";
  const registeredProjects = [
    makeProject({
      id: "proj-swarm",
      name: "swarm-only-repo",
      path: projPath,
      lastOpenedAt: 5000,
      sessionCount: 1
    })
  ];
  const sessions = [
    makeSession({
      id: "swarm-default-worker-alpha",
      cwd: projPath,
      name: 'You are "worker-alpha" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
      firstMessage: 'You are "worker-alpha" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
      isRunning: true
    })
  ];

  useDesktopStore.setState({
    locale: "zh",
    cwd: projPath,
    topMode: "code",
    sidebarView: "sessions",
    sessionGroupBy: "project",
    sessionFilter: "active",
    registeredProjects,
    sessions,
    activeSessionId: "swarm-default-worker-alpha",
    splitSessionId: null,
    sessionMeta: {},
    scheduledTasks: [],
    approvals: [],
    backgroundTasks: null
  });

  const html = renderToStaticMarkup(React.createElement(SessionSidebar));
  assert.equal(html.includes('data-testid="sidebar-swarm-bucket-proj-swarm"'), false, "侧边栏不应再渲染 SidebarSwarmBucket");
  assert.equal(html.includes("@worker-alpha"), false, "侧边栏不应再暴露 @worker-alpha");
  assert.ok(html.includes('data-testid="project-empty-new-btn-proj-swarm"'), "仅有隐藏 Swarm 子会话时项目组应显示空项目新建引导");
  assert.ok(html.includes(">0</span>"), "仅有隐藏 Swarm 子会话时项目组头部应显示 0 对话计数");
});

test("分屏关闭主 chat 晋升剩余会话、删除/归档同步清理最大化态、resetPaneLayout 必恢复 chat 且 WorkspaceRightMenu 含 Chat 入口", async () => {
  const { useDesktopStore, WorkspaceRightMenu } = await loadCompiledModules();
  const origWindow = globalThis.window;
  const sA = makeSession({ id: "chat-a", name: "Chat A" });
  const sB = makeSession({ id: "chat-b", name: "Chat B" });
  const sC = makeSession({ id: "chat-c", name: "Chat C" });

  globalThis.window = {
    equaxis: {
      sessionsRead: async ({ sessionPath }) => ({
        session: [sA, sB, sC].find((x) => x.path === sessionPath) ?? sB,
        messages: []
      }),
      sessionsDelete: async ({ sessionIds }) => ({ deletedIds: sessionIds, errors: [] }),
      sessionMetaUpdate: async ({ sessionId, patch }) => ({ [sessionId]: patch }),
      projectsList: async () => [],
      settingsUpdate: async () => ({}),
      tasksGet: async () => null
    }
  };

  try {
    // 1. resetPaneLayout 在 chat 被关闭时必须恢复 chat
    useDesktopStore.setState({
      sessions: [sA, sB, sC],
      sessionMeta: { "chat-a": { mode: "chat" }, "chat-b": { mode: "chat" }, "chat-c": { mode: "chat" } },
      activeSessionId: "chat-a",
      topMode: "code"
    });
    useDesktopStore.getState().applyLayoutPreset("focus-chat", { skipPersist: true });
    useDesktopStore.getState().openPane("files");
    useDesktopStore.getState().closePane("chat");
    assert.deepEqual(useDesktopStore.getState().openPanes, ["files"]);
    useDesktopStore.getState().resetPaneLayout();
    assert.ok(useDesktopStore.getState().openPanes.includes("chat"), "resetPaneLayout 必须恢复 chat 窗格");

    // 2. Chat 分屏 A + B 关闭主 chat 后安全晋升 B，不再在拖入 C 时出现幽灵复活
    useDesktopStore.setState({
      topMode: "chat",
      activeSessionId: "chat-a",
      chatPaneLayout: {
        type: "split",
        id: "split:horizontal:chat__session:chat-b",
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "leaf", id: "leaf:chat", pane: "chat" },
        second: { type: "leaf", id: "leaf:session:chat-b", pane: "session:chat-b" }
      },
      chatMaximizedPane: "chat"
    });
    useDesktopStore.getState().closeChatPane("chat");
    assert.equal(useDesktopStore.getState().activeSessionId, "chat-b");
    assert.equal(useDesktopStore.getState().chatPaneLayout.type, "leaf");
    assert.equal(useDesktopStore.getState().chatPaneLayout.pane, "chat");
    assert.equal(useDesktopStore.getState().chatMaximizedPane, null);

    // 3. 最大化 session:chat-c 后删除该会话，同步清空 chatMaximizedPane / maximizedPane
    useDesktopStore.setState({
      chatPaneLayout: {
        type: "split",
        id: "split:horizontal:chat__session:chat-c",
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "leaf", id: "leaf:chat", pane: "chat" },
        second: { type: "leaf", id: "leaf:session:chat-c", pane: "session:chat-c" }
      },
      chatMaximizedPane: "session:chat-c",
      paneLayout: {
        type: "split",
        id: "split:horizontal:chat__session:chat-c",
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "leaf", id: "leaf:chat", pane: "chat" },
        second: { type: "leaf", id: "leaf:session:chat-c", pane: "session:chat-c" }
      },
      openPanes: ["chat", "session:chat-c"],
      maximizedPane: "session:chat-c",
      splitSessionId: "chat-c"
    });
    await useDesktopStore.getState().deleteSession("chat-c");
    assert.equal(useDesktopStore.getState().chatMaximizedPane, null);
    assert.equal(useDesktopStore.getState().maximizedPane, null);
    assert.equal(useDesktopStore.getState().splitSessionId, null);

    // 4. applyLayoutPreset 清理过期 splitSessionId 与 chatMaximizedPane
    useDesktopStore.setState({
      splitSessionId: "chat-b",
      chatMaximizedPane: "session:chat-b"
    });
    useDesktopStore.getState().applyLayoutPreset("focus-chat", { skipPersist: true });
    assert.equal(useDesktopStore.getState().splitSessionId, null);
    assert.equal(useDesktopStore.getState().chatMaximizedPane, null);

    // 5. WorkspaceRightMenu 在 chat 被关闭时仍显示 Chat 恢复入口及重置布局按钮，且快捷键遵循配置
    useDesktopStore.setState((s) => ({
      settings: {
        ...s.settings,
        shortcuts: { ...s.settings.shortcuts, toggleTerminal: "Mod+Alt+T", toggleSideChat: "Mod+Shift+;" }
      }
    }));
    const menuHtml = renderToStaticMarkup(
      React.createElement(WorkspaceRightMenu, {
        cwd: "D:\\test\\proj",
        projectName: "proj",
        locale: "zh",
        openPanes: ["files"],
        minimizedPanes: [],
        hasSecondaryOpen: true,
        isMultiPane: false,
        hasDiffChanges: false,
        addedCount: 0,
        removedCount: 0,
        previewRunning: false,
        swarmWorkingCount: 0,
        swarmTotalCount: 0,
        togglePane: () => {},
        resetPaneLayout: () => {}
      })
    );
    assert.ok(menuHtml.includes('data-testid="pane-menu-item-chat"'), "应包含恢复 Chat 入口");
    assert.ok(menuHtml.includes('data-testid="reset-pane-layout-btn"'), "单副面板失去 chat 时也应显示重置布局");
    assert.equal(menuHtml.includes("Ctrl+`"), false, "不应硬编码默认 Ctrl+` 快捷键");
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.window = origWindow;
  }
});
