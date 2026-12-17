import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-multi-project-sessions-${process.pid}-`)
);
const storeOutfile = path.join(cacheDir, "store-bundle.mjs");

const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { getPiEncodedSessionDir } = await loadMainModule("projects-service");

let storeModPromise = null;
async function loadStoreModule() {
  if (!storeModPromise) {
    storeModPromise = (async () => {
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
            'export { normalizeClientPath, isSameOrSubClientPath, storeEpochs } from "./src/renderer/store/slices/types.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: storeOutfile,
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
      assert.equal(result.errors.length, 0, "esbuild 编译 Store 应零错误");
      assert.equal(result.warnings.length, 0, "esbuild 编译 Store 应零告警");

      return await import(pathToFileURL(storeOutfile).href);
    })();
  }
  return await storeModPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时构建缓存失败时静默忽略
  }
});

function createIsolatedRuntimeFixtures(t) {
  const tmpBase = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmpBase, "equaxis-multi-proj-"));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(homeDir, ".equaxis", "agent");
  const equaxisDir = path.join(homeDir, ".equaxis");
  const projectA = path.join(root, "project-alpha");
  const projectB = path.join(root, "project-beta");

  fs.mkdirSync(path.join(agentDir, "sessions"), { recursive: true });
  fs.mkdirSync(equaxisDir, { recursive: true });
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  t.after(() => {
    if (prevAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runtime = new DesktopRuntime({
    repoRoot,
    defaultCwd: projectA,
    piAgentHomeDir: homeDir,
    projectsFile: path.join(equaxisDir, "desktop-projects.json"),
    scratchSessionsDir: path.join(equaxisDir, "scratch-sessions"),
    uiStateFile: path.join(equaxisDir, "ui-state.json"),
    settingsFile: path.join(equaxisDir, "desktop-settings.json"),
    schedulesFile: path.join(equaxisDir, "schedules.json"),
    sshConfigFile: path.join(homeDir, ".ssh", "config"),
    connectorPoliciesFile: path.join(equaxisDir, "connector-policies.json"),
    mcpServersFile: path.join(homeDir, ".mcp.json"),
    userSkillsDir: path.join(homeDir, ".agents", "skills"),
    autoStartScheduleRunner: false
  });

  t.after(async () => {
    await runtime.dispose();
  });

  return { root, homeDir, agentDir, equaxisDir, projectA, projectB, runtime };
}

function makeSessionInfo(id, cwd, overrides = {}) {
  return {
    id,
    path: `/sessions/${id}.jsonl`,
    cwd,
    name: `Session ${id}`,
    createdAt: "2026-12-05T08:00:00.000Z",
    updatedAt: "2026-12-05T08:00:00.000Z",
    messageCount: 1,
    firstMessage: `Hello ${id}`,
    isRunning: false,
    permissionMode: "default",
    ...overrides
  };
}

function workProjects(...names) {
  return names.map((name, index) => ({
    id: name,
    name,
    path: path.win32.join("D:\\work", name),
    exists: true,
    pinned: false,
    addedAt: index + 1,
    lastOpenedAt: index + 1
  }));
}

function createStoreMockHarness(initial = {}) {
  const calls = {
    sessionsList: [],
    sessionsRead: [],
    sessionsCreate: [],
    sessionsCreateUnassigned: [],
    sessionsReassign: [],
    switchWorkspace: [],
    projectConfigGet: [],
    modelsList: 0,
    commandsList: [],
    previewState: [],
    gitStatus: [],
    fsTree: [],
    scheduledList: [],
    harnessSnapshot: [],
    projectsList: 0,
    projectsRemove: [],
    setPermissionMode: []
  };

  let allSessions = initial.allSessions ?? [];
  let registeredProjects = initial.registeredProjects ?? [];
  const projectConfigs = initial.projectConfigs ?? {};
  const sessionDetails = initial.sessionDetails ?? {};
  const models = initial.models ?? [
    { provider: "openai", id: "gpt-4.1", name: "GPT-4.1" },
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }
  ];

  const api = {
    isElectron: false,
    platform: "win32",
    getBootstrap: async () => ({
      defaultCwd: initial.defaultCwd ?? "D:\\work\\proj-a",
      equaxisVersion: "1.0.0",
      piVersion: "1.0.0",
      sandboxed: false,
      engineHealth: { ok: true, engine: "rust" },
      recentWorkspaces: initial.recentWorkspaces ?? []
    }),
    onAgentEvent: () => () => {},
    onPreviewEvent: () => () => {},
    sessionsList: async (params) => {
      calls.sessionsList.push(params);
      if (initial.sessionsListImpl) {
        return await initial.sessionsListImpl(params, allSessions);
      }
      if (params?.cwd) {
        return allSessions.filter((s) => s.cwd === params.cwd);
      }
      return allSessions;
    },
    sessionsRead: async ({ sessionPath, permissionMode }) => {
      calls.sessionsRead.push({ sessionPath, permissionMode });
      if (initial.sessionsReadImpl) {
        return await initial.sessionsReadImpl({ sessionPath, permissionMode });
      }
      const found =
        Object.values(sessionDetails).find((d) => d.session.path === sessionPath) ??
        (() => {
          const s = allSessions.find((item) => item.path === sessionPath);
          return s ? { session: s, messages: [], thinkingLevel: "medium" } : null;
        })();
      assert.ok(found, `mock sessionsRead 应存在对应会话: ${sessionPath}`);
      return found;
    },
    sessionsCreate: async (params) => {
      calls.sessionsCreate.push(params);
      if (initial.sessionsCreateImpl) {
        return await initial.sessionsCreateImpl(params);
      }
      const id = `created-${calls.sessionsCreate.length}`;
      const session = makeSessionInfo(id, params.cwd, {
        path: `${params.cwd.replace(/[\\/]+$/, "")}/sessions/${id}.jsonl`,
        permissionMode: params.permissionMode ?? "default"
      });
      allSessions = [session, ...allSessions];
      return {
        session,
        messages: [],
        thinkingLevel: "medium"
      };
    },
    sessionsCreateUnassigned: async (params) => {
      calls.sessionsCreateUnassigned.push(params);
      const id = `scratch-${calls.sessionsCreateUnassigned.length}`;
      const session = makeSessionInfo(id, "C:\\Users\\demo\\.equaxis\\scratch-sessions", {
        path: `C:\\Users\\demo\\.equaxis\\scratch-sessions\\${id}.jsonl`,
        permissionMode: params?.permissionMode ?? "default"
      });
      allSessions = [session, ...allSessions];
      return {
        session,
        messages: [{ id: `msg-${id}`, role: "user", text: "scratch hi", timestamp: 1 }],
        thinkingLevel: "medium"
      };
    },
    sessionsReassign: async ({ sessionId, targetCwd }) => {
      calls.sessionsReassign.push({ sessionId, targetCwd });
      const prev = allSessions.find((s) => s.id === sessionId);
      assert.ok(prev, `mock sessionsReassign 应存在会话 ${sessionId}`);
      const nextPath = `${targetCwd.replace(/[\\/]+$/, "")}/sessions/${sessionId}.jsonl`;
      const updated = {
        ...prev,
        cwd: targetCwd,
        path: nextPath,
        isUnassigned: false,
        isScratchSession: false,
        cwdExists: true,
        fileSizeBytes: 128
      };
      allSessions = allSessions.map((s) => (s.id === sessionId ? updated : s));
      return { ok: true, session: updated };
    },
    sessionsDelete: async ({ sessionIds }) => {
      allSessions = allSessions.filter((s) => !sessionIds.includes(s.id));
      return { ok: true, deletedIds: sessionIds, errors: [] };
    },
    sessionMetaList: async () => initial.sessionMeta ?? {},
    sessionMetaUpdate: async ({ sessionId, patch }) => ({ [sessionId]: patch }),
    switchWorkspace: async ({ cwd }) => {
      calls.switchWorkspace.push(cwd);
      return { ok: true, cwd };
    },
    projectConfigGet: async ({ projectPath }) => {
      calls.projectConfigGet.push(projectPath);
      const key = Object.keys(projectConfigs).find(
        (k) => k.toLowerCase().replace(/\\/g, "/") === projectPath.toLowerCase().replace(/\\/g, "/")
      );
      return (
        (key ? projectConfigs[key] : null) ?? {
          projectPath,
          exists: true,
          equaxisConfigPath: "",
          piSettingsPath: "",
          hasEquaxisConfig: false,
          hasPiSettings: false,
          instructions: "",
          defaultProvider: "",
          defaultModel: "",
          defaultPermissionMode: "",
          runtimeProfile: "full",
          reliabilityMode: "enforce",
          worktreeEnabled: true,
          worktreeLocation: "project-local",
          env: [],
          availableModels: models
        }
      );
    },
    modelsList: async () => {
      calls.modelsList += 1;
      return models;
    },
    commandsList: async ({ cwd }) => {
      calls.commandsList.push(cwd);
      return [{ name: "test-cmd", description: cwd, source: "builtin" }];
    },
    previewState: async ({ cwd }) => {
      calls.previewState.push(cwd);
      return { running: false, url: null, port: null, cwd, logs: [], scripts: [] };
    },
    gitStatus: async ({ cwd }) => {
      calls.gitStatus.push(cwd);
      return {
        isRepo: true,
        branch: "main",
        ahead: 0,
        behind: 0,
        added: 0,
        removed: 0,
        dirty: false,
        files: [],
        elapsedMs: 1
      };
    },
    gitDiff: async ({ cwd }) => ({ cwd, files: [], added: 0, removed: 0, elapsedMs: 1 }),
    gitWorktrees: async () => [],
    fsTree: async ({ root }) => {
      calls.fsTree.push(root);
      return [];
    },
    scheduledList: async ({ cwd }) => {
      calls.scheduledList.push(cwd);
      return [];
    },
    harnessSnapshot: async ({ cwd }) => {
      calls.harnessSnapshot.push(cwd);
      return null;
    },
    memoryStats: async () => null,
    memoryGraph: async () => null,
    approvalsList: async () => [],
    companionOverview: async () => null,
    projectsList: async () => {
      calls.projectsList += 1;
      return registeredProjects;
    },
    projectsRemove: async ({ projectPath, pruneMissing } = {}) => {
      if (pruneMissing) {
        calls.projectsRemove.push("__pruneMissing__");
        registeredProjects = registeredProjects.filter((p) => p.exists !== false);
        return registeredProjects;
      }
      calls.projectsRemove.push(projectPath);
      const norm = (v) => v.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      registeredProjects = registeredProjects.filter((p) => norm(p.path) !== norm(projectPath));
      return registeredProjects;
    },
    setPermissionMode: async ({ sessionId, cwd, mode }) => {
      calls.setPermissionMode.push({ sessionId, cwd, mode });
      return {
        ok: true,
        mode,
        policyRuleVersion: "1",
        sandboxed: false
      };
    },
    sshHostsList: async () => [],
    settingsGet: async () => initial.settings ?? null
  };

  return {
    api,
    calls,
    get registeredProjects() {
      return registeredProjects;
    },
    setAllSessions: (next) => {
      allSessions = next;
    },
    setRegisteredProjects: (next) => {
      registeredProjects = next;
    }
  };
}

function resetStoreForTest(store, storeEpochs, patch = {}) {
  storeEpochs.workspace += 1;
  storeEpochs.gitRefresh += 1;
  storeEpochs.fileTreeRefresh += 1;
  storeEpochs.governanceRefresh += 1;
  storeEpochs.sessionSelect += 1;
  store.setState({
    cwd: "D:\\work\\proj-a",
    recentWorkspaces: ["D:\\work\\proj-a"],
    sessions: [],
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: "D:\\work\\proj-a",
    splitSessionId: null,
    sessionMeta: {},
    messagesBySession: {},
    sessionAccessOrder: [],
    streamingSessionIds: [],
    registeredProjects: [],
    models: [],
    projectDefaultModel: null,
    activeModel: { provider: "openai", id: "gpt-4.1" },
    permissionMode: "default",
    slashCommands: [],
    previewState: null,
    ...patch
  });
}

test("a) DesktopRuntime.sessionsList() 无参返回全量跨项目会话且透传 includeBranch:false 避免阻塞", async (t) => {
  const fx = createIsolatedRuntimeFixtures(t);
  await fx.runtime.projectsAdd({ path: fx.projectB, name: "Beta" });

  // 在隔离 Pi sessions 目录写入 projectA 与 projectB 的持久化会话文件
  const dirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  const dirB = getPiEncodedSessionDir(fx.projectB, fx.homeDir);
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const fileA = path.join(dirA, "2026-12-05T08-00-00Z_sess-disk-a.jsonl");
  const fileB = path.join(dirB, "2026-12-05T08-05-00Z_sess-disk-b.jsonl");
  fs.writeFileSync(
    fileA,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-disk-a",
      timestamp: "2026-12-05T08:00:00.000Z",
      cwd: fx.projectA
    })}\n`,
    "utf8"
  );
  fs.writeFileSync(
    fileB,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-disk-b",
      timestamp: "2026-12-05T08:05:00.000Z",
      cwd: fx.projectB
    })}\n`,
    "utf8"
  );

  // 同时创建一个未归属临时会话
  const scratch = await fx.runtime.sessionsCreateUnassigned({ permissionMode: "default" });

  // 监听 agentBridge.sessionsList 传参，确认无参时透传 includeBranch:false, includeHub:true
  const bridgeCalls = [];
  const origBridgeList = fx.runtime.agentBridge.sessionsList.bind(fx.runtime.agentBridge);
  fx.runtime.agentBridge.sessionsList = async (params) => {
    bridgeCalls.push(params);
    return await origBridgeList(params);
  };

  const startedAt = Date.now();
  const all = await fx.runtime.sessionsList();
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(bridgeCalls, [{ includeBranch: false, includeHub: true }]);
  assert.ok(elapsedMs < 3000, `全量 sessionsList 不应阻塞，实际耗时 ${elapsedMs}ms`);
  assert.equal(all.some((s) => s.id === "sess-disk-a"), true);
  assert.equal(all.some((s) => s.id === "sess-disk-b"), true);
  assert.equal(all.some((s) => s.id === scratch.session.id), true);
  // 持久化会话未探测 git 分支，因此 branch 应保持 undefined
  const diskB = all.find((s) => s.id === "sess-disk-b");
  assert.equal(diskB?.branch, undefined);

  // 传 cwd 时仍只返回该工作区的会话
  const onlyA = await fx.runtime.sessionsList({ cwd: fx.projectA });
  assert.equal(onlyA.some((s) => s.id === "sess-disk-a"), true);
  assert.equal(onlyA.some((s) => s.id === "sess-disk-b"), false);
});

test("b) switchWorkspace 切往空白新项目时清空旧 activeSessionId、保留全部会话且不误选他项目会话", async () => {
  const { useDesktopStore, normalizeClientPath, isSameOrSubClientPath, storeEpochs } =
    await loadStoreModule();

  // 顺带验证跨平台路径规范化辅助函数
  assert.equal(normalizeClientPath("  D:\\Work\\App\\  "), "d:/work/app");
  assert.equal(normalizeClientPath("d:/work/app"), "d:/work/app");
  assert.equal(normalizeClientPath("C:\\"), "c:/");
  assert.equal(normalizeClientPath("/Users/Dev/Repo/"), "/Users/Dev/Repo");
  assert.equal(normalizeClientPath("/"), "/");
  assert.equal(
    isSameOrSubClientPath("D:\\Work\\App", "d:/work/app/.worktrees/feat-1"),
    true
  );
  assert.equal(isSameOrSubClientPath("D:\\Work\\App", "D:\\Work\\App-2"), false);

  const sA1 = makeSessionInfo("sA-1", "D:\\work\\proj-a", {
    updatedAt: "2026-12-05T08:10:00.000Z"
  });
  const sB1 = makeSessionInfo("sB-1", "D:\\work\\proj-b", {
    updatedAt: "2026-12-05T09:00:00.000Z"
  });

  const harness = createStoreMockHarness({
    allSessions: [sB1, sA1],
    registeredProjects: [
      { id: "pa", name: "ProjA", path: "D:\\work\\proj-a", exists: true, pinned: false, lastOpenedAt: 1, addedAt: 1, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 1 },
      { id: "pb", name: "ProjB", path: "D:\\work\\proj-b", exists: true, pinned: false, lastOpenedAt: 2, addedAt: 2, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 1 },
      { id: "pc", name: "BlankC", path: "D:\\work\\proj-c", exists: true, pinned: false, lastOpenedAt: 3, addedAt: 3, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 0 }
    ]
  });

  const prevWindow = globalThis.window;
  globalThis.window = { equaxis: harness.api };

  try {
    resetStoreForTest(useDesktopStore, storeEpochs, {
      cwd: "D:\\work\\proj-a",
      registeredProjects: harness.registeredProjects,
      activeSessionId: "sA-1",
      activeSessionPath: sA1.path,
      activeSessionCwd: sA1.cwd,
      sessions: [sB1, sA1]
    });

    await useDesktopStore.getState().switchWorkspace("D:\\work\\proj-c");

    const state = useDesktopStore.getState();
    assert.equal(state.cwd, "D:\\work\\proj-c");
    assert.equal(state.activeSessionId, null, "空白项目不得误选他项目会话");
    assert.equal(state.activeSessionPath, null);
    assert.equal(state.activeSessionCwd, "D:\\work\\proj-c");
    assert.equal(state.sessions.length, 2, "切项目后必须保留全量跨项目 sessions");
    assert.equal(state.sessions.some((s) => s.id === "sA-1"), true);
    assert.equal(state.sessions.some((s) => s.id === "sB-1"), true);
    assert.equal(state.recentWorkspaces[0], "D:\\work\\proj-c");
  } finally {
    globalThis.window = prevWindow;
  }
});

test("c) refreshWorkspace 拉取全量 sessionsList() 并自动选中本项目的最新非归档会话（支持 Worktree 子目录）", async () => {
  const { useDesktopStore, storeEpochs } = await loadStoreModule();

  const sOtherNewer = makeSessionInfo("s-other", "D:\\work\\proj-b", {
    updatedAt: "2026-12-05T12:00:00.000Z"
  });
  const sProjAArchived = makeSessionInfo("s-a-archived", "D:\\work\\proj-a", {
    updatedAt: "2026-12-05T11:30:00.000Z"
  });
  const sProjAWorktreeLatest = makeSessionInfo(
    "s-a-wt-latest",
    "d:/work/proj-a/.worktrees/feat-x/",
    { updatedAt: "2026-12-05T11:00:00.000Z" }
  );
  const sProjAOlder = makeSessionInfo("s-a-older", "D:\\work\\proj-a", {
    updatedAt: "2026-12-05T09:00:00.000Z"
  });

  const harness = createStoreMockHarness({
    registeredProjects: workProjects("proj-a", "proj-b"),
    allSessions: [sOtherNewer, sProjAArchived, sProjAWorktreeLatest, sProjAOlder]
  });

  const prevWindow = globalThis.window;
  globalThis.window = { equaxis: harness.api };

  try {
    resetStoreForTest(useDesktopStore, storeEpochs, {
      cwd: "D:\\work\\proj-a",
      registeredProjects: harness.registeredProjects,
      activeSessionId: null,
      sessionMeta: {
        "s-a-archived": { archived: true }
      }
    });

    await useDesktopStore.getState().refreshWorkspace("D:\\work\\proj-a");

    // 确认是以不带 cwd 的全量方式调用 sessionsList()
    assert.equal(harness.calls.sessionsList.length, 1);
    assert.equal(harness.calls.sessionsList[0], undefined);

    const state = useDesktopStore.getState();
    assert.equal(state.sessions.length, 4, "Store 应保存全量跨项目会话");
    assert.equal(
      state.activeSessionId,
      "s-a-wt-latest",
      "应跳过他项目和已归档会话，自动选中本项目含 Worktree 的最新非归档会话"
    );
  } finally {
    globalThis.window = prevWindow;
  }
});

test("d) selectSession 跨项目切换同步 cwd、recentWorkspaces、projectDefaultModel 并防止并发竞态", async () => {
  const { useDesktopStore, storeEpochs } = await loadStoreModule();

  const sA1 = makeSessionInfo("sA-1", "D:\\work\\proj-a");
  const sB1 = makeSessionInfo("sB-1", "D:\\work\\proj-b");
  const sC1 = makeSessionInfo("sC-1", "D:\\work\\proj-c");

  const harness = createStoreMockHarness({
    registeredProjects: workProjects("proj-a", "proj-b", "proj-c"),
    allSessions: [sA1, sB1, sC1],
    projectConfigs: {
      "D:\\work\\proj-b": {
        projectPath: "D:\\work\\proj-b",
        exists: true,
        equaxisConfigPath: "",
        piSettingsPath: "",
        hasEquaxisConfig: true,
        hasPiSettings: true,
        instructions: "",
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-4-5",
        defaultPermissionMode: "acceptEdits",
        runtimeProfile: "full",
        reliabilityMode: "enforce",
        worktreeEnabled: true,
        worktreeLocation: "project-local",
        env: [],
        availableModels: []
      },
      "D:\\work\\proj-c": {
        projectPath: "D:\\work\\proj-c",
        exists: true,
        equaxisConfigPath: "",
        piSettingsPath: "",
        hasEquaxisConfig: true,
        hasPiSettings: true,
        instructions: "",
        defaultProvider: "openai",
        defaultModel: "gpt-4.1",
        defaultPermissionMode: "plan",
        runtimeProfile: "full",
        reliabilityMode: "enforce",
        worktreeEnabled: true,
        worktreeLocation: "project-local",
        env: [],
        availableModels: []
      }
    },
    sessionsReadImpl: async ({ sessionPath, permissionMode }) => {
      const target = [sA1, sB1, sC1].find((s) => s.path === sessionPath);
      return {
        session: {
          ...target,
          ...(permissionMode ? { permissionMode } : {})
        },
        messages: [
          {
            id: `msg-${target.id}`,
            role: "assistant",
            text: `loaded-${target.id}`,
            timestamp: 100
          }
        ],
        model: undefined,
        thinkingLevel: "high"
      };
    }
  });

  const prevWindow = globalThis.window;
  globalThis.window = { equaxis: harness.api };

  try {
    resetStoreForTest(useDesktopStore, storeEpochs, {
      cwd: "D:\\work\\proj-a",
      registeredProjects: harness.registeredProjects,
      recentWorkspaces: ["D:\\work\\proj-a"],
      sessions: [sA1, sB1, sC1],
      activeSessionId: "sA-1",
      projectDefaultModel: { provider: "openai", id: "gpt-4.1" },
      activeModel: { provider: "openai", id: "gpt-4.1" }
    });

    // 1. 常规跨项目切换 sB1
    await useDesktopStore.getState().selectSession(sB1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    let state = useDesktopStore.getState();
    assert.equal(state.cwd, "D:\\work\\proj-b");
    assert.equal(state.recentWorkspaces[0], "D:\\work\\proj-b");
    assert.deepEqual(state.projectDefaultModel, {
      provider: "anthropic",
      id: "claude-sonnet-4-5"
    });
    assert.deepEqual(
      state.activeModel,
      { provider: "anthropic", id: "claude-sonnet-4-5" },
      "detail.model 为空时应回退到目标项目的 projectDefaultModel"
    );
    assert.equal(state.permissionMode, "acceptEdits");
    assert.equal(
      harness.calls.sessionsRead[0]?.permissionMode,
      "acceptEdits",
      "sessionsRead 应透传同步后的目标项目默认权限模式"
    );
    assert.equal(state.activeSessionId, "sB-1");
    assert.equal(harness.calls.sessionsList.length, 0, "selectSession 绝不能调用 refreshWorkspace");
    assert.ok(harness.calls.switchWorkspace.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.commandsList.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.previewState.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.harnessSnapshot.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.gitStatus.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.fsTree.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.scheduledList.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.projectsList >= 1);

    // 2. keepWorkspace: true 时不切换工作区 cwd
    await useDesktopStore.getState().selectSession(sA1, { keepWorkspace: true });
    assert.equal(useDesktopStore.getState().cwd, "D:\\work\\proj-b");
    assert.equal(useDesktopStore.getState().activeSessionId, "sA-1");

    // 3. 并发快速切换：先发起慢速 sB1，紧接着发起 sC1，旧的 sB1 返回不得覆盖 sC1 状态
    let resolveRaceB;
    const raceGateB = new Promise((resolve) => {
      resolveRaceB = resolve;
    });
    const origRead = harness.api.sessionsRead;
    harness.api.sessionsRead = async ({ sessionPath, permissionMode }) => {
      if (sessionPath === sB1.path) {
        await raceGateB;
      }
      return await origRead({ sessionPath, permissionMode });
    };

    const pB = useDesktopStore.getState().selectSession(sB1);
    const pC = useDesktopStore.getState().selectSession(sC1);
    await pC;
    resolveRaceB();
    await pB;

    state = useDesktopStore.getState();
    assert.equal(state.activeSessionId, "sC-1");
    assert.equal(state.cwd, "D:\\work\\proj-c");
    assert.deepEqual(state.projectDefaultModel, { provider: "openai", id: "gpt-4.1" });
  } finally {
    globalThis.window = prevWindow;
  }
});

test("e) createSession({ cwd: otherProject }) 跨项目新建保留现有全部会话并同步目标工作区配置", async () => {
  const { useDesktopStore, storeEpochs } = await loadStoreModule();

  const sA1 = makeSessionInfo("sA-1", "D:\\work\\proj-a");
  const harness = createStoreMockHarness({
    registeredProjects: workProjects("proj-a", "proj-b"),
    allSessions: [sA1],
    projectConfigs: {
      "D:\\work\\proj-b": {
        projectPath: "D:\\work\\proj-b",
        exists: true,
        equaxisConfigPath: "",
        piSettingsPath: "",
        hasEquaxisConfig: true,
        hasPiSettings: true,
        instructions: "",
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-4-5",
        defaultPermissionMode: "acceptEdits",
        runtimeProfile: "full",
        reliabilityMode: "enforce",
        worktreeEnabled: true,
        worktreeLocation: "project-local",
        env: [],
        availableModels: []
      }
    }
  });

  const prevWindow = globalThis.window;
  globalThis.window = { equaxis: harness.api };

  try {
    resetStoreForTest(useDesktopStore, storeEpochs, {
      cwd: "D:\\work\\proj-a",
      registeredProjects: harness.registeredProjects,
      recentWorkspaces: ["D:\\work\\proj-a"],
      sessions: [sA1],
      activeSessionId: "sA-1"
    });

    const created = await useDesktopStore.getState().createSession({ cwd: "D:\\work\\proj-b" });
    assert.ok(created);

    const state = useDesktopStore.getState();
    assert.equal(state.cwd, "D:\\work\\proj-b");
    assert.equal(state.activeSessionId, created.id);
    assert.equal(state.recentWorkspaces[0], "D:\\work\\proj-b");
    assert.equal(state.sessions.length, 2, "新建他项目会话时不得丢弃原项目会话");
    assert.equal(state.sessions[0].id, created.id);
    assert.equal(state.sessions.some((s) => s.id === "sA-1"), true);
    assert.deepEqual(state.projectDefaultModel, {
      provider: "anthropic",
      id: "claude-sonnet-4-5"
    });
    assert.deepEqual(state.activeModel, {
      provider: "anthropic",
      id: "claude-sonnet-4-5"
    });
    assert.equal(state.permissionMode, "acceptEdits");
    assert.equal(harness.calls.sessionsCreate[0]?.cwd, "D:\\work\\proj-b");
    assert.deepEqual(harness.calls.switchWorkspace, ["D:\\work\\proj-b"]);
    assert.ok(harness.calls.projectConfigGet.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.commandsList.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.previewState.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.gitStatus.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.fsTree.includes("D:\\work\\proj-b"));
    assert.ok(harness.calls.harnessSnapshot.includes("D:\\work\\proj-b"));
  } finally {
    globalThis.window = prevWindow;
  }
});

test("f) reassignSession、createUnassignedSession、ws-reconnected 与 removeProject 删除当前项目自动切换", async () => {
  const { useDesktopStore, storeEpochs } = await loadStoreModule();

  const sScratch = makeSessionInfo("s-scratch-1", "C:\\Users\\demo\\.equaxis\\scratch-sessions", {
    path: "C:\\Users\\demo\\.equaxis\\scratch-sessions\\s-scratch-1.jsonl"
  });
  const sB1 = makeSessionInfo("sB-1", "D:\\work\\proj-b");

  const harness = createStoreMockHarness({
    allSessions: [sScratch, sB1],
    registeredProjects: [
      { id: "pa", name: "ProjA", path: "D:\\work\\proj-a", exists: true, pinned: false, lastOpenedAt: 3, addedAt: 1, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 0 },
      { id: "pmissing", name: "Gone", path: "D:\\work\\gone", exists: false, pinned: true, lastOpenedAt: 4, addedAt: 1, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 0 },
      { id: "pb", name: "ProjB", path: "D:\\work\\proj-b", exists: true, pinned: false, lastOpenedAt: 2, addedAt: 2, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 1 }
    ]
  });

  const listeners = {};
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: harness.api,
    addEventListener: (event, fn) => {
      listeners[event] = fn;
    },
    matchMedia: () => ({ addEventListener: () => {} })
  };

  try {
    // 触发 initDesktop 注册 ws-reconnected 监听（模拟重连）
    await useDesktopStore.getState().initDesktop();
    assert.equal(typeof listeners["equaxis:ws-reconnected"], "function");

    resetStoreForTest(useDesktopStore, storeEpochs, {
      cwd: "D:\\work\\proj-a",
      recentWorkspaces: ["D:\\work\\proj-a", "D:\\work\\proj-b"],
      registeredProjects: [
        { id: "pa", name: "ProjA", path: "D:\\work\\proj-a", exists: true, pinned: false, lastOpenedAt: 3, addedAt: 1, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 0 },
        { id: "pmissing", name: "Gone", path: "D:\\work\\gone", exists: false, pinned: true, lastOpenedAt: 4, addedAt: 1, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 0 },
        { id: "pb", name: "ProjB", path: "D:\\work\\proj-b", exists: true, pinned: false, lastOpenedAt: 2, addedAt: 2, hasEquaxisConfig: false, hasPiSettings: false, sessionCount: 1 }
      ],
      sessions: [sScratch, sB1],
      activeSessionId: "s-scratch-1",
      activeSessionPath: sScratch.path,
      activeSessionCwd: sScratch.cwd
    });

    // 1. reassignSession 立即更新本地 sessions 及当前活跃会话路径与 cwd
    await useDesktopStore.getState().reassignSession("s-scratch-1", "D:\\work\\proj-b");
    await new Promise((resolve) => setTimeout(resolve, 15));

    let state = useDesktopStore.getState();
    const moved = state.sessions.find((s) => s.id === "s-scratch-1");
    assert.equal(moved?.cwd, "D:\\work\\proj-b");
    assert.equal(state.activeSessionCwd, "D:\\work\\proj-b");
    assert.equal(state.activeSessionPath, moved?.path);
    assert.ok(harness.calls.sessionsReassign.length === 1);
    assert.ok(harness.calls.projectsList >= 1);

    // 2. createUnassignedSession 将新临时会话插入 sessions 头部并缓存消息
    const createdUnassigned = await useDesktopStore.getState().createUnassignedSession();
    assert.ok(createdUnassigned);
    state = useDesktopStore.getState();
    assert.equal(state.sessions[0].id, createdUnassigned.id);
    assert.equal(state.activeSessionId, createdUnassigned.id);
    assert.equal(state.messagesBySession[createdUnassigned.id]?.length, 1);

    // 3. equaxis:ws-reconnected 全量刷新会话列表与项目列表
    const listBeforeReconnect = harness.calls.sessionsList.length;
    const projBeforeReconnect = harness.calls.projectsList;
    listeners["equaxis:ws-reconnected"]();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(harness.calls.sessionsList.length > listBeforeReconnect);
    assert.equal(harness.calls.sessionsList[harness.calls.sessionsList.length - 1], undefined);
    assert.ok(harness.calls.projectsList > projBeforeReconnect);

    // 4. deleteSession 秒删后触发 refreshProjects
    const projBeforeDelete = harness.calls.projectsList;
    await useDesktopStore.getState().deleteSession(createdUnassigned.id);
    state = useDesktopStore.getState();
    assert.equal(state.sessions.some((s) => s.id === createdUnassigned.id), false);
    assert.equal(state.activeSessionId, null);
    assert.ok(harness.calls.projectsList > projBeforeDelete);

    // 5. removeProject 删除当前活跃项目（且大小写/斜杠不一致）时，跳过失效项目自动切往剩余首个存在项目 ProjB
    await useDesktopStore.getState().removeProject("d:/work/proj-a/");
    state = useDesktopStore.getState();
    assert.equal(state.cwd, "D:\\work\\proj-b");
    assert.equal(
      state.registeredProjects.some((p) => p.path === "D:\\work\\proj-a"),
      false
    );
    assert.equal(state.recentWorkspaces[0], "D:\\work\\proj-b");

    // 6. pruneMissingProjects 同步清理失效的 recentWorkspaces
    useDesktopStore.setState({
      recentWorkspaces: ["D:\\work\\proj-b", "D:\\work\\gone", "D:\\work\\gone\\.worktrees\\feat"]
    });
    await useDesktopStore.getState().pruneMissingProjects();
    state = useDesktopStore.getState();
    assert.deepEqual(state.recentWorkspaces, ["D:\\work\\proj-b"]);

    // 7. archiveSession 归档当前活跃会话时，同步置空 activeSessionId 与 activeSessionPath
    useDesktopStore.setState({
      activeSessionId: "sB-1",
      activeSessionPath: sB1.path,
      activeSessionCwd: "D:\\work\\proj-b"
    });
    await useDesktopStore.getState().archiveSession("sB-1", true);
    state = useDesktopStore.getState();
    assert.equal(state.activeSessionId, null);
    assert.equal(state.activeSessionPath, null);

    // 8. removeProject 移出最后一个有效项目时，清空 activeSessionId / activeSessionPath 并重置当前工作区路径状态
    useDesktopStore.setState({
      cwd: "D:\\work\\proj-b",
      activeSessionId: "s-scratch-1",
      activeSessionPath: sScratch.path,
      activeSessionCwd: "D:\\work\\proj-b",
      fileTree: [{ name: "README.md", path: "README.md", isDir: false }],
      recentWorkspaces: ["D:\\work\\proj-b"]
    });
    await useDesktopStore.getState().removeProject("D:\\work\\proj-b");
    state = useDesktopStore.getState();
    assert.deepEqual(state.registeredProjects, []);
    assert.equal(state.cwd, "");
    assert.equal(state.activeSessionId, null);
    assert.equal(state.activeSessionPath, null);
    assert.equal(state.activeSessionCwd, "");
    assert.deepEqual(state.fileTree, []);
    assert.deepEqual(state.recentWorkspaces, []);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("g) 默认权限模式：启动/切换工作区/切换历史会话/项目设置同步始终保留全局与项目 Auto 默认，单会话修改独立记忆", async () => {
  await loadStoreModule();
  const importFreshStore = async (tag) =>
    await import(`${pathToFileURL(storeOutfile).href}?v=${tag}`);

  const sA1 = makeSessionInfo("sA-1", "D:\\work\\proj-a", { permissionMode: "default" });
  const sA2 = makeSessionInfo("sA-2", "D:\\work\\proj-a", { permissionMode: "default" });
  const sB1 = makeSessionInfo("sB-1", "D:\\work\\proj-b", { permissionMode: "default" });
  const globalAutoSettings = {
    version: 1,
    profile: { displayName: "", avatar: "", workRole: "", globalInstructions: "" },
    appearance: {
      theme: "dark",
      brandTheme: "obsidian",
      accentColor: "teal",
      locale: "zh",
      interfaceFont: "sans",
      responseFont: "sans",
      transcriptTextSize: "medium",
      motion: "system"
    },
    privacy: { redactDiagnostics: true, localTelemetryEnabled: true, checkUpdatesOnStart: false },
    code: {
      lightCodeTheme: "github-light-default",
      darkCodeTheme: "github-dark-default",
      codeFont: "",
      codeFontSize: 13,
      transcriptWidth: "narrow",
      defaultTranscriptView: "normal",
      midTurnSendMode: "queue",
      defaultPermissionMode: "auto",
      allowBypassInSandbox: false,
      parallelWorkflows: false,
      notifyAttention: false,
      keepAwakeWhileWorking: true,
      keepAwakeOnBattery: true,
      promptSuggestions: true,
      summaryAndNextSteps: true,
      archiveInactiveSessions: "never",
      worktreeLocation: "inside-project",
      autoSwitchModels: true,
      fallbackProvider: "",
      fallbackModel: "",
      outputStyle: "default"
    },
    cowork: { artifactsDir: "", trustedFolders: [], globalInstructions: "" },
    system: {
      runOnStartup: false,
      quickEntryShortcut: "Ctrl+Alt+Space",
      systemTray: true,
      keepComputerAwake: false,
      closeBehavior: "tray",
      proxyMode: "system",
      proxyUrl: "",
      proxyBypassRules: ""
    },
    notifications: {
      enabled: true,
      nativeBanner: true,
      soundEnabled: true,
      soundPreset: "subtle",
      onlyWhenUnfocused: true,
      flashTaskbar: false,
      events: { agentCompleted: true, approvalRequested: true, agentError: true, scheduleCompleted: true },
      channels: { webhookUrl: "", ntfyUrl: "", telegramBotToken: "", telegramChatId: "" }
    },
    shortcuts: {},
    browser: {},
    voice: {},
    layoutPresets: {}
  };

  // 1. Fresh initDesktop: 全局 defaultPermissionMode="auto"，即便工作区历史会话为 "default"，启动后也应保持 "auto"
  const { useDesktopStore: store1 } = await importFreshStore("global-auto");
  const h1 = createStoreMockHarness({
    defaultCwd: "D:\\work\\proj-a",
    registeredProjects: workProjects("proj-a", "proj-b"),
    allSessions: [sA1, sA2, sB1],
    settings: globalAutoSettings,
    sessionsReadImpl: async ({ sessionPath, permissionMode }) => {
      const target = [sA1, sA2, sB1].find((s) => s.path === sessionPath);
      return { session: { ...target, permissionMode: permissionMode ?? target.permissionMode }, messages: [] };
    }
  });
  const prevWin = globalThis.window;
  globalThis.window = {
    equaxis: h1.api,
    addEventListener: () => {},
    matchMedia: () => ({ addEventListener: () => {} })
  };
  try {
    await store1.getState().initDesktop();
    assert.equal(store1.getState().permissionMode, "auto", "启动后应自动应用全局 defaultPermissionMode=auto");
    assert.equal(h1.calls.sessionsRead[0]?.permissionMode, "auto");

    // 2. 同项目切到未手动改过权限的 sA2，仍保留全局 auto；手动把 sA1 切到 plan 后再切回 sA1 保留 plan、切到 sA2 保留 auto
    await store1.getState().selectSession(sA2);
    assert.equal(store1.getState().permissionMode, "auto");
    await store1.getState().selectSession(sA1);
    await store1.getState().setPermissionMode("plan");
    assert.equal(store1.getState().permissionMode, "plan");
    await store1.getState().selectSession(sA2);
    assert.equal(store1.getState().permissionMode, "auto");
    await store1.getState().selectSession(sA1);
    assert.equal(store1.getState().permissionMode, "plan");

    // 3. 保存项目默认权限覆盖 -> 立即应用；清空项目默认 -> 回落全局 auto
    await store1.getState().syncProjectDefaultPermissionMode("acceptEdits", { applyToActive: true });
    assert.equal(store1.getState().permissionMode, "acceptEdits");
    await store1.getState().syncProjectDefaultPermissionMode(null, { applyToActive: true });
    assert.equal(store1.getState().permissionMode, "auto");
  } finally {
    globalThis.window = prevWin;
  }

  // 4. Fresh initDesktop: 全局 default，但项目设置了 defaultPermissionMode="auto"，切换工作区后同样保留与回落
  const { useDesktopStore: store2 } = await importFreshStore("proj-auto");
  const projOverrideSettings = {
    ...globalAutoSettings,
    code: { ...globalAutoSettings.code, defaultPermissionMode: "default" }
  };
  const h2 = createStoreMockHarness({
    defaultCwd: "D:\\work\\proj-a",
    registeredProjects: workProjects("proj-a", "proj-b"),
    allSessions: [sA1, sB1],
    settings: projOverrideSettings,
    projectConfigs: {
      "D:\\work\\proj-a": {
        projectPath: "D:\\work\\proj-a",
        exists: true,
        equaxisConfigPath: "",
        piSettingsPath: "",
        hasEquaxisConfig: true,
        hasPiSettings: true,
        instructions: "",
        defaultProvider: "",
        defaultModel: "",
        defaultPermissionMode: "auto",
        runtimeProfile: "full",
        reliabilityMode: "enforce",
        worktreeEnabled: true,
        worktreeLocation: "project-local",
        env: [],
        availableModels: []
      }
    },
    sessionsReadImpl: async ({ sessionPath, permissionMode }) => {
      const target = [sA1, sB1].find((s) => s.path === sessionPath);
      return { session: { ...target, permissionMode: permissionMode ?? target.permissionMode }, messages: [] };
    }
  });
  globalThis.window = {
    equaxis: h2.api,
    addEventListener: () => {},
    matchMedia: () => ({ addEventListener: () => {} })
  };
  try {
    await store2.getState().initDesktop();
    assert.equal(store2.getState().permissionMode, "auto", "启动时应优先应用项目 defaultPermissionMode=auto");
    await store2.getState().switchWorkspace("D:\\work\\proj-b");
    assert.equal(store2.getState().permissionMode, "default", "切到未配置默认权限的 proj-b 时应回落全局 default");
    await store2.getState().switchWorkspace("D:\\work\\proj-a");
    assert.equal(store2.getState().permissionMode, "auto", "切回 proj-a 并自动选中历史会话时应恢复 auto");
  } finally {
    globalThis.window = prevWin;
  }
});

test("方案A: 持久化上次工作区、顶部模式与活跃会话并在重启 initDesktop 时精准恢复与安全降级", async () => {
  const { useDesktopStore: storeMod, normalizeClientPath } = await loadStoreModule();
  assert.ok(storeMod);
  assert.equal(typeof normalizeClientPath, "function");

  const importFreshStore = async (tag) => {
    const taggedPath = path.join(cacheDir, `store-bundle-last-${tag}.mjs`);
    fs.copyFileSync(storeOutfile, taggedPath);
    return await import(pathToFileURL(taggedPath).href);
  };

  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    }
  };

  const sA1 = makeSessionInfo("sess-a-1", "D:\\work\\proj-a", { updatedAt: "2026-12-08T10:00:00Z" });
  const sB1 = makeSessionInfo("sess-b-1", "D:\\work\\proj-b", { updatedAt: "2026-12-09T12:00:00Z" });
  const sB2 = makeSessionInfo("sess-b-2", "D:\\work\\proj-b", { updatedAt: "2026-12-07T08:00:00Z" });
  const sChat1 = makeSessionInfo("sess-chat-1", "C:\\Users\\demo\\.equaxis\\scratch-sessions", {
    updatedAt: "2026-12-09T13:00:00Z"
  });

  const registeredProjects = [
    { id: "pa", name: "proj-a", path: "D:\\work\\proj-a", exists: true, pinned: false, addedAt: 1, lastOpenedAt: 10 },
    { id: "pb", name: "proj-b", path: "D:\\work\\proj-b", exists: true, pinned: false, addedAt: 2, lastOpenedAt: 20 },
    { id: "pg", name: "proj-gone", path: "D:\\work\\proj-gone", exists: false, pinned: false, addedAt: 3, lastOpenedAt: 30 }
  ];

  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = mockLocalStorage;

  try {
    // 1. 首次启动在 proj-a，切换至 proj-b 并选中 sB2
    const h1 = createStoreMockHarness({
      defaultCwd: "D:\\work\\proj-a",
      allSessions: [sA1, sB1, sB2, sChat1],
      registeredProjects,
      recentWorkspaces: ["D:\\work\\proj-b", "D:\\work\\proj-a"],
      sessionMeta: { [sChat1.id]: { mode: "chat" } }
    });
    globalThis.window = {
      equaxis: h1.api,
      location: { search: "" },
      addEventListener: () => {},
      matchMedia: () => ({ addEventListener: () => {} })
    };
    const { useDesktopStore: store1 } = await importFreshStore("save");
    await store1.getState().initDesktop();
    await store1.getState().switchWorkspace("D:\\work\\proj-b");
    await store1.getState().selectSession(sB2);
    assert.equal(store1.getState().cwd, "D:\\work\\proj-b");
    assert.equal(store1.getState().activeSessionId, sB2.id);

    // 2. 带 ?project= 的 scoped 子窗口不应覆盖主窗口持久化，也不应用主窗口记忆
    const { useDesktopStore: scopedStore } = await importFreshStore("scoped");
    globalThis.window = {
      equaxis: h1.api,
      location: { search: "?project=D%3A%5Cwork%5Cproj-a" },
      addEventListener: () => {},
      matchMedia: () => ({ addEventListener: () => {} })
    };
    await scopedStore.getState().initDesktop();
    assert.equal(scopedStore.getState().cwd, "D:\\work\\proj-a");
    assert.equal(scopedStore.getState().activeSessionId, sA1.id);

    // 3. 普通主窗口重启（即使 backend bootstrap.defaultCwd 返回 proj-a）自动恢复至 proj-b + sB2
    const h2 = createStoreMockHarness({
      defaultCwd: "D:\\work\\proj-a",
      allSessions: [sA1, sB1, sB2, sChat1],
      registeredProjects,
      recentWorkspaces: ["D:\\work\\proj-a", "D:\\work\\proj-b"],
      sessionMeta: { [sChat1.id]: { mode: "chat" } }
    });
    globalThis.window = {
      equaxis: h2.api,
      location: { search: "" },
      addEventListener: () => {},
      matchMedia: () => ({ addEventListener: () => {} })
    };
    const { useDesktopStore: store2 } = await importFreshStore("resume-code");
    await store2.getState().initDesktop();
    assert.equal(store2.getState().cwd, "D:\\work\\proj-b");
    assert.equal(store2.getState().topMode, "code");
    assert.equal(store2.getState().activeSessionId, sB2.id);
    assert.ok(h2.calls.switchWorkspace.includes("D:\\work\\proj-b"));

    // 4. 切换至 chat 模式并激活 sChat1，重启后恢复 topMode="chat"、cwd 与 sChat1
    store2.getState().setTopMode("chat");
    await store2.getState().selectSession(sChat1, { keepWorkspace: true });
    assert.equal(store2.getState().topMode, "chat");
    assert.equal(store2.getState().activeSessionId, sChat1.id);

    const { useDesktopStore: store3 } = await importFreshStore("resume-chat");
    await store3.getState().initDesktop();
    assert.equal(store3.getState().topMode, "chat");
    assert.equal(store3.getState().cwd, "D:\\work\\proj-b");
    assert.equal(store3.getState().activeSessionId, sChat1.id);

    // 5. 若记忆的目录已失效(proj-gone)且记忆会话被移除，安全降级回 defaultCwd 与该目录现存首条会话
    storageMap.set(
      "equaxis.desktop.lastSessionState.v1",
      JSON.stringify({
        cwd: "D:\\work\\proj-gone",
        topMode: "code",
        activeSessionId: "deleted-id",
        lastActiveSessionByMode: { chat: null, code: "deleted-id" }
      })
    );
    const hFallback = createStoreMockHarness({
      defaultCwd: "D:\\work\\proj-a",
      allSessions: [sA1, sB1],
      registeredProjects,
      recentWorkspaces: ["D:\\work\\proj-a", "D:\\work\\proj-b"]
    });
    globalThis.window = {
      equaxis: hFallback.api,
      location: { search: "" },
      addEventListener: () => {},
      matchMedia: () => ({ addEventListener: () => {} })
    };
    const { useDesktopStore: store4 } = await importFreshStore("fallback");
    await store4.getState().initDesktop();
    assert.equal(store4.getState().cwd, "D:\\work\\proj-a");
    assert.equal(store4.getState().activeSessionId, sA1.id);
  } finally {
    globalThis.window = prevWin;
    globalThis.localStorage = prevStorage;
  }
});

test("空项目列表不恢复历史、新建代码会话先选项目，主动打开历史不写回最近目录", async () => {
  await loadStoreModule();
  const { useDesktopStore: store } = await import(pathToFileURL(storeOutfile).href + "?empty-projects");
  const first = makeSessionInfo("old-a", "D:\\work\\proj-a");
  const second = makeSessionInfo("old-b", "D:\\work\\proj-b");
  const harness = createStoreMockHarness({
    defaultCwd: first.cwd,
    registeredProjects: [],
    recentWorkspaces: [first.cwd, second.cwd],
    allSessions: [first, second],
    models: []
  });
  const prevWin = globalThis.window;
  globalThis.window = {
    equaxis: harness.api,
    location: { search: "" },
    addEventListener: () => {},
    matchMedia: () => ({ addEventListener: () => {} })
  };
  try {
    await store.getState().initDesktop();
    assert.equal(store.getState().topMode, "code");
    assert.equal(store.getState().sessions.length, 2);
    assert.equal(store.getState().activeSessionId, null);
    assert.deepEqual(store.getState().recentWorkspaces, []);
    store.getState().setTopMode("chat");
    store.getState().setTopMode("code");
    assert.equal(store.getState().activeSessionId, null);
    assert.deepEqual(harness.calls.sessionsRead, []);

    for (const options of [undefined, { fromComposer: true }]) {
      assert.equal(await store.getState().createSession(options), null);
      assert.equal(store.getState().projectModalOpen, true);
      store.getState().setProjectModalOpen(false);
    }
    assert.deepEqual(harness.calls.sessionsCreate, []);
    assert.deepEqual(harness.calls.sessionsCreateUnassigned, []);

    await store.getState().selectSession(second);
    assert.equal(store.getState().activeSessionId, second.id);
    assert.equal(store.getState().cwd, second.cwd);
    assert.deepEqual(store.getState().registeredProjects, []);
    assert.deepEqual(store.getState().recentWorkspaces, []);

    const original = [{ id: "attachment-from-history" }];
    store.getState().setComposerDraft("属于旧会话");
    store.getState().setComposerAttachments(original);
    store.getState().setTopMode("chat");
    assert.equal(store.getState().activeSessionId, null);
    assert.equal(store.getState().composerDraft, "");
    assert.deepEqual(store.getState().composerAttachments, []);
    assert.equal(store.getState().composerDraftsBySession[second.id], "属于旧会话");
    assert.deepEqual(store.getState().composerAttachmentsBySession[second.id], original);

    store.getState().setTopMode("code");
    store.getState().setComposerDraft("待选项目的第一条消息");
    const pending = [{ id: "pending" }];
    store.getState().setComposerAttachments(pending);
    harness.setRegisteredProjects(workProjects("proj-a"));
    await store.getState().refreshProjects();
    await store.getState().switchWorkspace(first.cwd);
    assert.equal(store.getState().activeSessionId, null, "新草稿不能自动落入已有会话");
    assert.equal(store.getState().composerDraft, "待选项目的第一条消息");
    assert.deepEqual(store.getState().composerAttachments, pending);
    await store.getState().selectSession(second);
    assert.equal(store.getState().composerDraft, "属于旧会话");
    assert.deepEqual(store.getState().composerAttachments, original);
  } finally {
    globalThis.window = prevWin;
  }
});

test("按会话记住审批模式：重载/切会话保留会话已保存的 zen，新建会话仍沿用默认模式，组织策略禁止时由服务端降级", async () => {
  const { useDesktopStore } = await loadStoreModule();
  assert.ok(useDesktopStore);

  const importFreshStore = async (tag) => {
    const taggedPath = path.join(cacheDir, `store-bundle-zen-guard-${tag}.mjs`);
    fs.copyFileSync(storeOutfile, taggedPath);
    return await import(pathToFileURL(taggedPath).href);
  };

  const sZenHistory = makeSessionInfo("sess-zen-old", "D:\\work\\proj-a", {
    updatedAt: "2026-12-10T10:00:00Z",
    permissionMode: "zen"
  });
  const sNormal = makeSessionInfo("sess-normal", "D:\\work\\proj-a", {
    updatedAt: "2026-12-10T09:00:00Z",
    permissionMode: "default"
  });

  const makeMockWin = (api) => ({
    equaxis: api,
    location: { search: "" },
    addEventListener: () => {},
    matchMedia: () => ({ addEventListener: () => {} })
  });

  const prevWin = globalThis.window;
  try {
    // 1) 重启恢复时旧会话已保存 permissionMode="zen"，未被组织策略禁止 -> 按会话记住并保留 zen
    const hRestart = createStoreMockHarness({
      defaultCwd: "D:\\work\\proj-a",
      registeredProjects: workProjects("proj-a"),
      allSessions: [sZenHistory, sNormal],
      sessionsReadImpl: async ({ sessionPath }) => {
        const target = [sZenHistory, sNormal].find((s) => s.path === sessionPath);
        return { session: { ...target }, messages: [] };
      }
    });
    globalThis.window = makeMockWin(hRestart.api);
    const { useDesktopStore: restartedStore } = await importFreshStore("remember-session-zen");
    await restartedStore.getState().initDesktop();
    assert.equal(restartedStore.getState().permissionMode, "zen");
    assert.equal(hRestart.calls.sessionsRead[0]?.permissionMode, "zen");

    // 2) 切到普通会话回到默认模式，再切回 zen 会话仍保留 zen；新建会话沿用全局/项目默认模式而不继承旧会话 zen
    await restartedStore.getState().selectSession(sNormal);
    assert.equal(restartedStore.getState().permissionMode, "default");
    await restartedStore.getState().selectSession(sZenHistory);
    assert.equal(restartedStore.getState().permissionMode, "zen");

    await restartedStore.getState().createSession();
    assert.equal(restartedStore.getState().permissionMode, "default");
    assert.equal(hRestart.calls.sessionsCreate[0]?.permissionMode, "default");

    // 3) 服务端组织策略禁止 zen（返回降级后的 default）时，遵循服务端裁决回落 default
    const hOrgBlocked = createStoreMockHarness({
      defaultCwd: "D:\\work\\proj-a",
      registeredProjects: workProjects("proj-a"),
      allSessions: [sZenHistory, sNormal],
      sessionsReadImpl: async ({ sessionPath }) => {
        const target = [sZenHistory, sNormal].find((s) => s.path === sessionPath);
        return { session: { ...target, permissionMode: "default" }, messages: [] };
      }
    });
    globalThis.window = makeMockWin(hOrgBlocked.api);
    const { useDesktopStore: orgBlockedStore } = await importFreshStore("org-blocked-zen");
    await orgBlockedStore.getState().initDesktop();
    assert.equal(orgBlockedStore.getState().permissionMode, "default");

    // 4) 全局或项目显式配置 defaultPermissionMode="zen" -> 新建会话也沿用项目默认 zen
    const hExplicitDefault = createStoreMockHarness({
      defaultCwd: "D:\\work\\proj-a",
      registeredProjects: workProjects("proj-a"),
      allSessions: [sZenHistory, sNormal],
      projectConfigs: {
        "D:\\work\\proj-a": {
          projectPath: "D:\\work\\proj-a",
          exists: true,
          equaxisConfigPath: "",
          piSettingsPath: "",
          hasEquaxisConfig: true,
          hasPiSettings: true,
          instructions: "",
          defaultProvider: "",
          defaultModel: "",
          defaultPermissionMode: "zen",
          runtimeProfile: "full",
          reliabilityMode: "enforce",
          worktreeEnabled: true,
          worktreeLocation: "project-local",
          env: [],
          availableModels: []
        }
      },
      sessionsReadImpl: async ({ sessionPath }) => {
        const target = [sZenHistory, sNormal].find((s) => s.path === sessionPath);
        return { session: { ...target }, messages: [] };
      }
    });
    globalThis.window = makeMockWin(hExplicitDefault.api);
    const { useDesktopStore: explicitDefaultStore } = await importFreshStore("explicit-default-zen");
    await explicitDefaultStore.getState().initDesktop();
    assert.equal(explicitDefaultStore.getState().permissionMode, "zen");
    await explicitDefaultStore.getState().createSession();
    assert.equal(explicitDefaultStore.getState().permissionMode, "zen");
    assert.equal(hExplicitDefault.calls.sessionsCreate[0]?.permissionMode, "zen");
  } finally {
    globalThis.window = prevWin;
  }
});
