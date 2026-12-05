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
            'export { SessionSidebar } from "./src/renderer/components/SessionSidebar.tsx";'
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
  for (const zhText of ["新建会话", "设置", "对话", "代码", "定时任务", "自定义"]) {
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
