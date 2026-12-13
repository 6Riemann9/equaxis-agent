import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-cowork-launch-${process.pid}-`));
const tempWorkspaces = [];

after(() => {
  for (const dir of tempWorkspaces) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: 清理临时测试目录失败时静默忽略
    }
  }
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理测试编译缓存目录失败时静默忽略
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
          buildApi.onResolve({ filter: /^zustand$/ }, (args) =>
            args.namespace === "zustand-wrapper"
              ? { path: "zustand", external: true }
              : { path: "zustand", namespace: "zustand-wrapper" }
          );
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => typeof fn !== "function"
                ? (inner) => create(inner)
                : realCreate((set, get, api) => {
                    api.getInitialState = () => api.getState();
                    return fn(set, get, api);
                  });
            `,
            loader: "js"
          }));
        }
      };

      await Promise.all([
        build({
          stdin: {
            contents: [
              'export { CoworkModeView, isGitWorktreeUnavailableError, resolveCoworkLaunchOptions, launchCoworkTask } from "./src/renderer/components/CoworkModeView.tsx";',
              'export { COWORK_ENABLED } from "./src/shared/protocol.ts";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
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
          alias: getProtocolEsbuildAlias(repoRoot),
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          logLevel: "silent"
        }),
        build({
          entryPoints: {
            "session-helpers": path.join(desktopRoot, "src", "main", "agent-bridge", "session-helpers.ts"),
            "projects-service": path.join(desktopRoot, "src", "main", "projects-service.ts"),
            "project-session-handlers": path.join(desktopRoot, "src", "main", "desktop-runtime", "project-session-handlers.ts")
          },
          outdir: mainOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents", "node:sqlite"],
          logLevel: "silent"
        })
      ]);

      const [uiMod, sessionHelpersMod, projectsServiceMod, projectHandlersMod] = await Promise.all([
        import(pathToFileURL(path.join(uiOutDir, "bundle.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "session-helpers.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "projects-service.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "project-session-handlers.mjs")).href)
      ]);
      return { uiMod, sessionHelpersMod, projectsServiceMod, projectHandlersMod };
    })();
  }
  return await compiledPromise;
}

test("resolveCoworkLaunchOptions 正确判定空工作区、非 Git 目录与 Git 仓库状态", async () => {
  const { uiMod } = await loadModules();
  const { resolveCoworkLaunchOptions } = uiMod;

  assert.deepEqual(resolveCoworkLaunchOptions({ cwd: "" }), { canLaunch: false, useIsolatedWorktree: false });
  assert.deepEqual(resolveCoworkLaunchOptions({ cwd: "   ", gitStatus: { isRepo: true } }), {
    canLaunch: false,
    useIsolatedWorktree: false
  });
  assert.deepEqual(resolveCoworkLaunchOptions({ cwd: null }), { canLaunch: false, useIsolatedWorktree: false });

  assert.deepEqual(resolveCoworkLaunchOptions({ cwd: "D:\\test\\my-text", gitStatus: { isRepo: false } }), {
    canLaunch: true,
    useIsolatedWorktree: false
  });
  assert.deepEqual(resolveCoworkLaunchOptions({ cwd: "D:\\test\\repo", gitStatus: { isRepo: true } }), {
    canLaunch: true,
    useIsolatedWorktree: true
  });
  assert.deepEqual(resolveCoworkLaunchOptions({ cwd: "D:\\test\\repo", gitStatus: null }), {
    canLaunch: true,
    useIsolatedWorktree: true
  });
});

test("launchCoworkTask 显式传 mode=code 并在无 Git 或无提交仓库自动降级而不吞掉真实报错", async () => {
  const { uiMod } = await loadModules();
  const { launchCoworkTask, isGitWorktreeUnavailableError } = uiMod;

  assert.equal(isGitWorktreeUnavailableError(new Error("fatal: not a git repository")), true);
  assert.equal(isGitWorktreeUnavailableError(new Error("fatal: invalid reference: HEAD")), true);
  assert.equal(isGitWorktreeUnavailableError(new Error("Permission mode denied")), false);

  // 1. 已知非 Git 目录：一次直连当前工作区创建，不触发 worktree
  const nonGitCalls = [];
  const nonGitRes = await launchCoworkTask({
    cwd: "D:\\test\\my-text",
    gitStatus: { isRepo: false },
    createSession: async (opts) => {
      nonGitCalls.push(opts);
      return { id: "sess-nongit" };
    }
  });
  assert.deepEqual(nonGitCalls, [{ mode: "code", cwd: "D:\\test\\my-text", isolatedWorktree: false }]);
  assert.deepEqual(nonGitRes, { session: { id: "sess-nongit" }, isolated: false, fallbackUsed: false });

  // 2. gitStatus 未知，且首轮遇空仓库 invalid reference: HEAD：自动降级一次重试
  const emptyRepoCalls = [];
  const fallbackRes = await launchCoworkTask({
    cwd: "D:\\test\\empty-git",
    gitStatus: null,
    createSession: async (opts) => {
      emptyRepoCalls.push(opts);
      if (opts.isolatedWorktree) {
        throw new Error('git ["worktree", "add"] failed: fatal: invalid reference: HEAD');
      }
      return { id: "sess-fallback" };
    }
  });
  assert.deepEqual(emptyRepoCalls, [
    { mode: "code", cwd: "D:\\test\\empty-git", isolatedWorktree: true },
    { mode: "code", cwd: "D:\\test\\empty-git", isolatedWorktree: false }
  ]);
  assert.deepEqual(fallbackRes, { session: { id: "sess-fallback" }, isolated: false, fallbackUsed: true });

  // 3. 真实权限或目录异常：不降级、仅调用一次并原样抛出
  const realErrCalls = [];
  await assert.rejects(
    launchCoworkTask({
      cwd: "D:\\test\\repo",
      gitStatus: { isRepo: true },
      createSession: async (opts) => {
        realErrCalls.push(opts);
        throw new Error('Permission mode "bypass" is blocked without sandbox');
      }
    }),
    /Permission mode "bypass" is blocked without sandbox/
  );
  assert.equal(realErrCalls.length, 1);
});

test("后端 sessionsCreateOperation 在 isolatedWorktree=true 时保持 Fail-Closed 并返回友好报错，false 时正常创建", async () => {
  const { sessionHelpersMod } = await loadModules();
  const { sessionsCreateOperation } = sessionHelpersMod;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cowork-non-git-"));
  tempWorkspaces.push(workDir);

  let worktreeCreateCalls = 0;
  let nextWorktreeErr = new Error(
    'git ["worktree", "add", "-b", "equaxis/wt-1", "x"] failed: fatal: not a git repository (or any of the parent directories): .git'
  );

  const ctx = {
    repoRoot,
    nativeClient: {
      gitStatus: async () => ({ isRepo: false, branch: "", ahead: 0, behind: 0, added: 0, removed: 0, dirty: false, files: [] }),
      gitWorktreeCreate: async () => {
        worktreeCreateCalls += 1;
        throw nextWorktreeErr;
      }
    },
    services: {
      loadConfigSafe: async () => ({ reliability: {} }),
      isSandboxed: () => false
    },
    loadPiModule: async () => ({
      SessionManager: {
        create: (targetCwd) => {
          const sessionFile = path.join(targetCwd, "stub-session.jsonl");
          return {
            getSessionId: () => "stub-session-id-1234",
            getSessionFile: () => sessionFile
          };
        }
      }
    }),
    inMemorySessions: new Map(),
    authorizedSessionPaths: new Set(),
    sessionModes: new Map(),
    sessionModels: new Map(),
    sessionExecutionEnvs: new Map(),
    sessionSshHosts: new Map(),
    sessionBackendKinds: new Map()
  };

  await assert.rejects(
    sessionsCreateOperation(ctx, { cwd: workDir, isolatedWorktree: true, permissionMode: "default" }),
    /is not a Git repository/
  );

  nextWorktreeErr = new Error('git ["worktree", "add"] failed: fatal: invalid reference: HEAD');
  await assert.rejects(
    sessionsCreateOperation(ctx, { cwd: workDir, isolatedWorktree: true, permissionMode: "default" }),
    /has no commits yet/
  );

  assert.equal(worktreeCreateCalls, 2);

  const created = await sessionsCreateOperation(ctx, {
    cwd: workDir,
    isolatedWorktree: false,
    permissionMode: "default"
  });
  assert.equal(worktreeCreateCalls, 2);
  assert.equal(created.session.id, "stub-session-id-1234");
  assert.equal(created.session.cwd, path.resolve(workDir));
  assert.equal(created.session.branch, undefined);
});

test("CoworkModeView 在非 Git 与 Git 工作区下渲染对应新建按钮文案与提示", async () => {
  const { uiMod } = await loadModules();
  const { CoworkModeView, useDesktopStore } = uiMod;

  useDesktopStore.setState({
    cwd: "D:\\test\\my-text",
    locale: "zh",
    bootstrap: { sandboxed: false },
    gitStatus: { isRepo: false, branch: "", ahead: 0, behind: 0, added: 0, removed: 0, dirty: false, files: [], elapsedMs: 1 },
    approvals: [],
    sessionApprovalRules: [],
    sessions: [],
    worktrees: [],
    scheduledTasks: [],
    harnessSnapshot: null,
    companionOverview: null
  });

  const nonGitHtml = renderToStaticMarkup(React.createElement(CoworkModeView));
  assert.ok(nonGitHtml.includes("新建协同任务"), "非 Git 目录应展示「新建协同任务」按钮");
  assert.ok(nonGitHtml.includes("当前目录不是 Git 仓库"), "非 Git 目录应包含工作区提示 title");
  assert.equal(nonGitHtml.includes("新建隔离协同任务"), false);

  useDesktopStore.setState({
    cwd: "D:\\test\\equaxis-agent",
    gitStatus: { isRepo: true, branch: "main", ahead: 0, behind: 0, added: 0, removed: 0, dirty: false, files: [], elapsedMs: 1 }
  });

  const gitRepoHtml = renderToStaticMarkup(React.createElement(CoworkModeView));
  assert.ok(gitRepoHtml.includes("新建隔离协同任务"), "Git 仓库应展示「新建隔离协同任务」按钮");
});

test("COWORK_ENABLED 为 false 时，setSidebarView('cowork') 自动回落到 'sessions'", async () => {
  const { uiMod } = await loadModules();
  const { COWORK_ENABLED, useDesktopStore } = uiMod;
  assert.equal(COWORK_ENABLED, false);
  useDesktopStore.setState({ sidebarView: "sessions" });
  useDesktopStore.getState().setSidebarView("cowork");
  assert.equal(useDesktopStore.getState().sidebarView, "sessions");
});

test("projects-service 与 projectsAddOperation 自动过滤并拒绝注册 Companion 内部工作区", async () => {
  const { projectsServiceMod, projectHandlersMod } = await loadModules();
  const { isInternalCompanionWorkspacePath, readProjectRegistry } = projectsServiceMod;
  const { projectsAddOperation } = projectHandlersMod;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-proj-companion-"));
  tempWorkspaces.push(tmpRoot);
  const projectDir = path.join(tmpRoot, "my-text-equaxis");
  const companionDir = path.join(projectDir, ".pi", "companion", "workspaces", "doc-writer");
  fs.mkdirSync(companionDir, { recursive: true });

  assert.equal(isInternalCompanionWorkspacePath(companionDir), true);
  assert.equal(isInternalCompanionWorkspacePath(projectDir), false);

  const projectsFile = path.join(tmpRoot, "desktop-projects.json");
  fs.writeFileSync(
    projectsFile,
    JSON.stringify({
      version: 1,
      projects: [
        { id: "p-main", name: "my-text-equaxis", path: projectDir, pinned: false, addedAt: 1, lastOpenedAt: 10 },
        { id: "p-bad", name: "doc-writer", path: companionDir, pinned: false, addedAt: 2, lastOpenedAt: 999 }
      ]
    }),
    "utf8"
  );

  const cleaned = readProjectRegistry(projectsFile);
  assert.equal(cleaned.length, 1);
  assert.equal(path.resolve(cleaned[0].path), path.resolve(projectDir));

  await assert.rejects(
    projectsAddOperation(
      {
        repoRoot: tmpRoot,
        projectsFile,
        uiStateFile: path.join(tmpRoot, "ui.json"),
        scratchSessionsDir: path.join(tmpRoot, "scratch"),
        workspaceAuth: {
          recentWorkspaces: [],
          isScratchWorkspace: () => false,
          authorizeWorkspace: () => {}
        },
        agentBridge: { sessionsList: async () => [] },
        sessionIndexService: {}
      },
      { path: companionDir }
    ),
    /Companion internal workspace directory cannot be registered/
  );
});

test("selectSession 与 refreshWorkspace 不被 Companion 内部工作区会话劫持工作区 cwd", async () => {
  const { uiMod } = await loadModules();
  const { useDesktopStore } = uiMod;

  const mainDir = "D:\\test\\my-text-equaxis";
  const companionDir = "D:\\test\\my-text-equaxis\\.pi\\companion\\workspaces\\doc-writer";
  const companionSession = {
    id: "sess-doc-writer",
    path: "C:\\sessions\\doc-writer.jsonl",
    cwd: companionDir,
    name: "doc-writer turn",
    updatedAt: "2026-12-08T16:15:18.000Z",
    isRunning: false,
    permissionMode: "default"
  };
  const mainSession = {
    id: "sess-main-hello",
    path: "C:\\sessions\\hello.jsonl",
    cwd: mainDir,
    name: "hello",
    updatedAt: "2026-12-08T15:50:00.000Z",
    isRunning: false,
    permissionMode: "default"
  };

  let switchWorkspaceCalls = [];
  const sessionListData = [companionSession, mainSession];
  const prevWindow = globalThis.window;
  const mockApi = new Proxy(
    {
      switchWorkspace: async (params) => {
        switchWorkspaceCalls.push(params.cwd);
        return { ok: true };
      },
      sessionsRead: async ({ sessionPath }) => ({
        session: sessionListData.find((s) => s.path === sessionPath) ?? mainSession,
        messages: [],
        model: null,
        thinkingLevel: "off",
        permissionMode: "default"
      }),
      sessionsList: async () => sessionListData,
      fsTree: async () => [],
      gitStatus: async () => ({
        isRepo: false,
        branch: "",
        ahead: 0,
        behind: 0,
        added: 0,
        removed: 0,
        dirty: false,
        files: [],
        elapsedMs: 1
      }),
      gitDiff: async () => null,
      gitWorktrees: async () => [],
      commandsList: async () => [],
      previewState: async () => ({ active: false, url: null }),
      approvalsList: async () => [],
      sessionApprovalRulesList: async () => [],
      scheduledList: async () => [],
      memoryStats: async () => null,
      memoryGraph: async () => null,
      harnessSnapshot: async () => null,
      companionOverview: async () => null
    },
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) {
          return Reflect.get(target, prop, receiver);
        }
        return async () => null;
      }
    }
  );
  globalThis.window = { equaxis: mockApi };

  try {
    useDesktopStore.setState({
      cwd: mainDir,
      topMode: "code",
      activeSessionId: null,
      activeSessionPath: null,
      activeSessionCwd: mainDir,
      sessionMeta: {},
      registeredProjects: [{ id: "main", path: mainDir, name: "main", exists: true }],
      sessions: sessionListData
    });

    // 1. 直接选中 Companion 队友历史会话：不应触发 switchWorkspace 把全局 cwd 切走
    await useDesktopStore.getState().selectSession(companionSession);
    assert.equal(useDesktopStore.getState().cwd, mainDir);
    assert.equal(useDesktopStore.getState().activeSessionId, "sess-doc-writer");
    assert.deepEqual(switchWorkspaceCalls, []);

    // 2. 重置活跃会话后刷新主工作区：应跳过更新但属于 Companion 的会话，自动选回主会话
    useDesktopStore.setState({ activeSessionId: null, activeSessionPath: null, cwd: mainDir });
    await useDesktopStore.getState().refreshWorkspace(mainDir);
    assert.equal(useDesktopStore.getState().cwd, mainDir);
    assert.equal(useDesktopStore.getState().activeSessionId, "sess-main-hello");
  } finally {
    globalThis.window = prevWindow;
  }
});
