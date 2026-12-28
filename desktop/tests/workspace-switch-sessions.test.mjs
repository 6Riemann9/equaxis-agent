import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-ws-switch-${process.pid}-`)
);
const storeOutfile = path.join(cacheDir, "store-bundle.mjs");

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
            'export { storeEpochs } from "./src/renderer/store/slices/types.ts";'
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
      assert.equal(result.errors.length, 0);
      return await import(pathToFileURL(storeOutfile).href);
    })();
  }
  return await storeModPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理临时测试构建目录失败不影响测试结果
  }
});

function createStubClient(overrides = {}) {
  const base = {
    switchWorkspace: async ({ cwd }) => ({ ok: true, cwd }),
    projectConfigGet: async () => null,
    modelsList: async () => [],
    projectsList: async () => [],
    gitStatus: async () => ({ isRepo: true, branch: "main", files: [] }),
    gitDiff: async () => ({ files: [], summary: { files: 0, added: 0, removed: 0 } }),
    gitWorktrees: async () => [],
    fsTree: async () => [],
    sessionsList: async () => [],
    sessionsRead: async ({ sessionPath }) => ({
      session: {
        id: path.basename(sessionPath, ".jsonl"),
        path: sessionPath,
        cwd: "",
        name: "Loaded Session",
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
        messageCount: 1,
        firstMessage: "hello",
        isRunning: false
      },
      messages: [],
      model: null,
      thinkingLevel: "off",
      permissionMode: "auto"
    }),
    commandsList: async () => [],
    previewState: async () => null,
    scheduledList: async () => [],
    harnessSnapshot: async () => null,
    refineList: async () => [],
    memoryStats: async () => null,
    memoryGraph: async () => null,
    memorySearch: async () => [],
    crossProjectMemoryGet: async () => null,
    windowSyncScope: async () => ({ ok: true }),
    approvalsList: async () => [],
    sessionApprovalRulesList: async () => [],
    setPermissionMode: async ({ mode }) => ({ ok: true, mode }),
    ...overrides
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === "string") return async () => null;
      return undefined;
    }
  });
}

function installFakeWindow(t, client) {
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: client,
    location: { search: "" }
  };
  t.after(() => {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  });
}

test("switchWorkspace 等待 refreshProjects 与 refreshGit(worktrees) 完成再筛选并恢复目标项目历史会话", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const mainRepo = "C:\\work\\alpha";
  const linkedWorktree = "C:\\work\\alpha-wt";
  const wtSession = {
    id: "sess-wt-1",
    path: "C:\\sessions\\sess-wt-1.jsonl",
    cwd: linkedWorktree,
    name: "Worktree History",
    createdAt: "2026-12-18T01:00:00.000Z",
    updatedAt: "2026-12-18T02:00:00.000Z",
    messageCount: 3,
    firstMessage: "fix worktree bug",
    isRunning: false
  };

  const client = createStubClient({
    projectsList: async () => {
      await new Promise((r) => setTimeout(r, 20));
      return [
        {
          id: "proj-alpha",
          name: "alpha",
          path: mainRepo,
          exists: true,
          pinned: false,
          lastOpenedAt: Date.now(),
          sessionCount: 1,
          hasEquaxisConfig: false,
          hasPiSettings: false
        }
      ];
    },
    gitWorktrees: async () => {
      await new Promise((r) => setTimeout(r, 35));
      return [
        { path: mainRepo, branch: "main", head: "abc", isMain: true },
        { path: linkedWorktree, branch: "feat/wt", head: "def", isMain: false }
      ];
    },
    sessionsList: async () => [wtSession],
    sessionsRead: async () => ({
      session: wtSession,
      messages: [],
      model: null,
      thinkingLevel: "off",
      permissionMode: "auto"
    })
  });
  installFakeWindow(t, client);

  useDesktopStore.setState({
    cwd: "C:\\work\\other",
    topMode: "code",
    registeredProjects: [],
    worktrees: [],
    sessions: [],
    sessionMeta: {},
    activeSessionId: "old-sess",
    activeSessionPath: "C:\\sessions\\old.jsonl",
    activeSessionCwd: "C:\\work\\other",
    composerDraft: "",
    composerAttachments: []
  });

  await useDesktopStore.getState().switchWorkspace(linkedWorktree);
  assert.equal(useDesktopStore.getState().activeSessionId, wtSession.id);
  assert.equal(useDesktopStore.getState().worktrees.length, 2);
});

test("switchWorkspace 在 chat 模式下切换工作区不会清空当前活跃的 Chat 对话", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const chatSession = {
    id: "sess-chat-1",
    path: "C:\\sessions\\sess-chat-1.jsonl",
    cwd: "C:\\work\\alpha",
    name: "Active Chat",
    createdAt: "2026-12-18T01:00:00.000Z",
    updatedAt: "2026-12-18T02:00:00.000Z",
    messageCount: 2,
    firstMessage: "chat question",
    isRunning: false
  };

  installFakeWindow(
    t,
    createStubClient({
      sessionsList: async () => [chatSession]
    })
  );

  useDesktopStore.setState({
    cwd: "C:\\work\\alpha",
    topMode: "chat",
    registeredProjects: [
      {
        id: "proj-beta",
        name: "beta",
        path: "C:\\work\\beta",
        exists: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        sessionCount: 0,
        hasEquaxisConfig: false,
        hasPiSettings: false
      }
    ],
    sessions: [chatSession],
    sessionMeta: { [chatSession.id]: { mode: "chat" } },
    activeSessionId: chatSession.id,
    activeSessionPath: chatSession.path,
    activeSessionCwd: chatSession.cwd,
    composerDraft: "draft in chat",
    composerAttachments: []
  });

  await useDesktopStore.getState().switchWorkspace("C:\\work\\beta");
  assert.equal(useDesktopStore.getState().cwd, "C:\\work\\beta");
  assert.equal(useDesktopStore.getState().activeSessionId, chatSession.id);
  assert.equal(useDesktopStore.getState().composerDraft, "draft in chat");
});

test("refreshWorkspace 支持通过 project.canonicalPath 匹配并恢复历史会话", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const shortPath = "C:\\PROGRA~1\\myproj";
  const canonPath = "C:\\Program Files\\myproj";
  const canonSession = {
    id: "sess-canon-1",
    path: "C:\\sessions\\sess-canon-1.jsonl",
    cwd: canonPath,
    name: "Canonical Session",
    createdAt: "2026-12-18T01:00:00.000Z",
    updatedAt: "2026-12-18T02:00:00.000Z",
    messageCount: 2,
    firstMessage: "canonical path",
    isRunning: false
  };

  installFakeWindow(
    t,
    createStubClient({
      sessionsList: async () => [canonSession],
      sessionsRead: async () => ({
        session: canonSession,
        messages: [],
        model: null,
        thinkingLevel: "off",
        permissionMode: "auto"
      })
    })
  );

  useDesktopStore.setState({
    cwd: shortPath,
    topMode: "code",
    registeredProjects: [
      {
        id: "proj-canon",
        name: "myproj",
        path: shortPath,
        canonicalPath: canonPath,
        exists: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        sessionCount: 1,
        hasEquaxisConfig: false,
        hasPiSettings: false
      }
    ],
    worktrees: [],
    sessions: [],
    sessionMeta: {},
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: shortPath
  });

  await useDesktopStore.getState().refreshWorkspace(shortPath);
  assert.equal(useDesktopStore.getState().activeSessionId, canonSession.id);
});

test("switchWorkspace 后端切换失败时在同 epoch 下向 permissionNotice 透出错误提示", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const targetDir = "D:\\proj\\unreachable-workspace";

  installFakeWindow(
    t,
    createStubClient({
      switchWorkspace: async () => {
        throw new Error("Workspace directory is inaccessible");
      }
    })
  );

  useDesktopStore.setState({
    cwd: "D:\\proj\\initial",
    permissionNotice: null
  });

  await useDesktopStore.getState().switchWorkspace(targetDir);
  assert.match(String(useDesktopStore.getState().permissionNotice ?? ""), /Workspace directory is inaccessible/);
});

test("Bug 6 & 7: deleteSession 清理审批/规则/恢复状态/模型/通知定时器，且工作区切换清理治理与记忆缓存并拦截过期响应", async (t) => {
  const { useDesktopStore, storeEpochs } = await loadStoreModule();
  let resolveSlowUpsert;
  let resolveSlowSearch;
  let pendingMemResolvers = [];
  const client = createStubClient({
    sessionsDelete: async ({ sessionIds }) => ({ deletedIds: sessionIds, errors: [] }),
    scheduledUpsert: async () => await new Promise((r) => { resolveSlowUpsert = r; }),
    memorySearch: async ({ query }) =>
      await new Promise((r) => {
        const resolver = (res) => r(res);
        pendingMemResolvers.push({ query, resolve: resolver });
        if (query === "ws-a") resolveSlowSearch = resolver;
      })
  });
  installFakeWindow(t, client);

  const s1 = {
    id: "del-s1",
    path: "/tmp/del-s1.jsonl",
    cwd: "/repo/a",
    name: "Delete Me",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    messageCount: 1,
    firstMessage: "hi",
    isRunning: false,
    permissionMode: "default"
  };

  useDesktopStore.setState({
    cwd: "/repo/a",
    sessions: [s1],
    activeSessionId: "del-s1",
    activeSessionPath: s1.path,
    approvals: [
      { id: "ap-del", sessionId: "del-s1", cwd: "/repo/a", toolName: "bash", risk: "high", summary: "rm", createdAt: "2026-12-18T00:00:00.000Z" },
      { id: "ap-keep", sessionId: "other-s2", cwd: "/repo/a", toolName: "bash", risk: "low", summary: "ls", createdAt: "2026-12-18T00:00:00.000Z" }
    ],
    sessionApprovalRules: [{ id: "rule-1", signature: "bash:ls", toolName: "bash", summary: "ls", createdAt: "2026-12-18T00:00:00.000Z" }],
    queueRecoveryStatus: { "del-s1": "saved", "other-s2": "saving" },
    modelBySession: { "del-s1": { provider: "openai", id: "gpt-4.1" } },
    thinkingLevelBySession: { "del-s1": "high" },
    harnessSnapshot: { score: 90 },
    memoryStats: { backend: "sqlite", totalMemories: 5, totalEntities: 2, totalFacts: 3, wings: 1 },
    memoryResults: [{ id: "m-old", text: "old", score: 1 }],
    memoryGraph: { nodes: [], edges: [] },
    companionOverview: { enabled: true },
    scheduledTasks: [{ id: "st-1", cwd: "/repo/a", name: "Old", prompt: "hi", cron: "0 9 * * *", enabled: true, source: "local" }]
  });

  // 触发带 pendingError timer 的 error 事件，随后 deleteSession 必须清除审批、规则、queueRecoveryStatus 与 timer
  useDesktopStore.getState().handleAgentEvent({ sessionId: "del-s1", type: "error", message: "boom" });
  await useDesktopStore.getState().deleteSession("del-s1");
  const afterDel = useDesktopStore.getState();
  assert.deepEqual(afterDel.approvals.map((a) => a.id), ["ap-keep"]);
  assert.deepEqual(afterDel.sessionApprovalRules, []);
  assert.equal(afterDel.queueRecoveryStatus["del-s1"], undefined);
  assert.equal(afterDel.queueRecoveryStatus["other-s2"], "saving");
  assert.equal(afterDel.modelBySession?.["del-s1"], undefined);
  assert.equal(afterDel.thinkingLevelBySession?.["del-s1"], undefined);

  // 切换工作区必须清空 governance / memory / companion / scheduled 缓存
  await useDesktopStore.getState().switchWorkspace("/repo/b");
  const afterSwitch = useDesktopStore.getState();
  assert.equal(afterSwitch.harnessSnapshot, null);
  assert.equal(afterSwitch.memoryStats, null);
  assert.deepEqual(afterSwitch.memoryResults, []);
  assert.equal(afterSwitch.memoryGraph, null);
  assert.equal(afterSwitch.companionOverview, null);
  assert.deepEqual(afterSwitch.scheduledTasks, []);

  // searchMemory: 乱序响应与跨工作区响应不得覆盖新结果
  const memOld = useDesktopStore.getState().searchMemory("old-q");
  const memNew = useDesktopStore.getState().searchMemory("new-q");
  pendingMemResolvers[1].resolve([{ id: "fresh", text: "fresh", score: 1 }]);
  await memNew;
  pendingMemResolvers[0].resolve([{ id: "stale", text: "stale", score: 0.5 }]);
  await memOld;
  assert.deepEqual(useDesktopStore.getState().memoryResults.map((x) => x.id), ["fresh"]);

  const memCross = useDesktopStore.getState().searchMemory("ws-a");
  storeEpochs.workspace += 1;
  resolveSlowSearch([{ id: "wrong-ws", text: "wrong", score: 1 }]);
  await memCross;
  assert.deepEqual(useDesktopStore.getState().memoryResults.map((x) => x.id), ["fresh"]);

  // upsertScheduledTask: 跨工作区世代变化后丢弃旧响应
  const upsertP = useDesktopStore.getState().upsertScheduledTask({
    id: "st-stale",
    cwd: "/repo/b",
    name: "Stale",
    prompt: "p",
    cron: "0 9 * * *",
    enabled: true
  });
  storeEpochs.workspace += 1;
  resolveSlowUpsert([{ id: "st-stale", cwd: "/repo/b", name: "Stale", prompt: "p", cron: "0 9 * * *", enabled: true, source: "local" }]);
  await upsertP;
  assert.deepEqual(useDesktopStore.getState().scheduledTasks, []);
});

test("Fix #5: refreshWorkspace 在 gitRefreshPromise 挂起期间遭遇并发 refreshSessions / agent_end 仍从最新会话列表恢复 preferredSessionId", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const cwd = "C:\\work\\reload-race";
  const sess1Old = {
    id: "sess-1",
    path: "C:\\sessions\\sess-1.jsonl",
    cwd,
    name: "Old Title",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:10:00.000Z",
    messageCount: 1,
    firstMessage: "first prompt",
    isRunning: true
  };
  const sess1Fresh = {
    ...sess1Old,
    name: "Fresh After Agent End",
    updatedAt: "2026-12-26T01:11:00.000Z",
    isRunning: false
  };
  const sess2 = {
    id: "sess-2",
    path: "C:\\sessions\\sess-2.jsonl",
    cwd,
    name: "Second Session",
    createdAt: "2026-12-26T01:05:00.000Z",
    updatedAt: "2026-12-26T01:12:00.000Z",
    messageCount: 0,
    firstMessage: "",
    isRunning: false
  };

  let resolveWorktrees;
  const worktreesDeferred = new Promise((resolve) => {
    resolveWorktrees = resolve;
  });
  let listCalls = 0;
  const readPaths = [];
  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async () => await worktreesDeferred,
      sessionsList: async () => {
        listCalls += 1;
        return listCalls === 1 ? [sess1Old, sess2] : [sess1Fresh, sess2];
      },
      sessionsRead: async ({ sessionPath }) => {
        readPaths.push(sessionPath);
        const matched = sessionPath === sess1Fresh.path ? sess1Fresh : sess2;
        return {
          session: matched,
          messages: [],
          model: null,
          thinkingLevel: "off",
          permissionMode: "auto"
        };
      }
    })
  );

  useDesktopStore.setState({
    cwd,
    topMode: "code",
    registeredProjects: [
      {
        id: "proj-reload",
        name: "reload-race",
        path: cwd,
        exists: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        sessionCount: 2,
        hasEquaxisConfig: false,
        hasPiSettings: false
      }
    ],
    worktrees: [],
    sessions: [],
    sessionMeta: {},
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwd,
    lastActiveSessionByMode: { chat: null, code: "sess-1" }
  });

  const refreshPromise = useDesktopStore.getState().refreshWorkspace(cwd, {
    restoreSavedSession: true,
    preferredSessionId: "sess-1"
  });

  // 等待 refreshWorkspace 的 sessionsList() 落盘并停在 await gitRefreshPromise
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(listCalls, 1);

  // 并发触发 refreshSessions() 递增 storeEpochs.sessionsRefresh 并写入最新会话列表
  await useDesktopStore.getState().refreshSessions();
  assert.equal(listCalls, 2);
  assert.equal(
    useDesktopStore.getState().sessions.find((s) => s.id === "sess-1")?.name,
    "Fresh After Agent End"
  );

  resolveWorktrees([{ path: cwd, branch: "main", head: "abc", isMain: true }]);
  await refreshPromise;

  const after = useDesktopStore.getState();
  assert.equal(after.activeSessionId, "sess-1", "并发 refreshSessions 不得中断启动会话恢复");
  assert.equal(after.sessions.find((s) => s.id === "sess-1")?.name, "Fresh After Agent End");
  assert.deepEqual(readPaths, [sess1Fresh.path], "应基于最新会话列表精确恢复一次目标会话");
});

test("Fix #5: 过期 refreshWorkspace.sessionsList 不覆盖更新的 state.sessions，且仍按最新列表完成启动恢复", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const cwd = "C:\\work\\stale-list-race";
  const staleSession = {
    id: "sess-stale",
    path: "C:\\sessions\\sess-stale.jsonl",
    cwd,
    name: "Stale Session",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:01:00.000Z",
    messageCount: 1,
    firstMessage: "stale",
    isRunning: false
  };
  const freshSession = {
    id: "sess-fresh",
    path: "C:\\sessions\\sess-fresh.jsonl",
    cwd,
    name: "Fresh Session",
    createdAt: "2026-12-26T01:02:00.000Z",
    updatedAt: "2026-12-26T01:05:00.000Z",
    messageCount: 2,
    firstMessage: "fresh",
    isRunning: false
  };

  let resolveStaleList;
  const staleListDeferred = new Promise((resolve) => {
    resolveStaleList = resolve;
  });
  let resolveWorktrees;
  const worktreesDeferred = new Promise((resolve) => {
    resolveWorktrees = resolve;
  });
  let listCalls = 0;

  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async () => await worktreesDeferred,
      sessionsList: async () => {
        listCalls += 1;
        return listCalls === 1 ? await staleListDeferred : [freshSession];
      },
      sessionsRead: async ({ sessionPath }) => ({
        session: sessionPath === freshSession.path ? freshSession : staleSession,
        messages: [],
        model: null,
        thinkingLevel: "off",
        permissionMode: "auto"
      })
    })
  );

  useDesktopStore.setState({
    cwd,
    topMode: "code",
    registeredProjects: [
      {
        id: "proj-stale",
        name: "stale-list-race",
        path: cwd,
        exists: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        sessionCount: 1,
        hasEquaxisConfig: false,
        hasPiSettings: false
      }
    ],
    worktrees: [],
    sessions: [],
    sessionMeta: {},
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwd,
    lastActiveSessionByMode: { chat: null, code: "sess-fresh" }
  });

  const refreshPromise = useDesktopStore.getState().refreshWorkspace(cwd, {
    restoreSavedSession: true,
    preferredSessionId: "sess-fresh"
  });

  // 并发 refreshSessions 抢先完成并写入 [freshSession]
  await useDesktopStore.getState().refreshSessions();
  assert.deepEqual(useDesktopStore.getState().sessions.map((s) => s.id), ["sess-fresh"]);

  // 较早发出的 refreshWorkspace.sessionsList 随后携过期结果返回
  resolveStaleList([staleSession]);
  resolveWorktrees([{ path: cwd, branch: "main", head: "abc", isMain: true }]);
  await refreshPromise;

  const after = useDesktopStore.getState();
  assert.deepEqual(
    after.sessions.map((s) => s.id),
    ["sess-fresh"],
    "过期 sessionsList 绝不能覆盖更新世代的 state.sessions"
  );
  assert.equal(after.activeSessionId, "sess-fresh", "启动恢复必须读取最新 state.sessions 并选中 sess-fresh");
});

test("Fix #5: gitRefreshPromise 挂起期间用户显式 selectSession 或切换工作区时不得被 refreshWorkspace 覆写", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const cwdA = "C:\\work\\proj-a-guard";
  const cwdB = "C:\\work\\proj-b-guard";
  const sessA1 = {
    id: "sess-a1",
    path: "C:\\sessions\\sess-a1.jsonl",
    cwd: cwdA,
    name: "A1 Saved",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:05:00.000Z",
    messageCount: 1,
    firstMessage: "a1",
    isRunning: false
  };
  const sessA2 = {
    id: "sess-a2",
    path: "C:\\sessions\\sess-a2.jsonl",
    cwd: cwdA,
    name: "A2 User Picked",
    createdAt: "2026-12-26T01:01:00.000Z",
    updatedAt: "2026-12-26T01:06:00.000Z",
    messageCount: 1,
    firstMessage: "a2",
    isRunning: false
  };
  const sessB1 = {
    id: "sess-b1",
    path: "C:\\sessions\\sess-b1.jsonl",
    cwd: cwdB,
    name: "B1 Target",
    createdAt: "2026-12-26T01:02:00.000Z",
    updatedAt: "2026-12-26T01:07:00.000Z",
    messageCount: 1,
    firstMessage: "b1",
    isRunning: false
  };

  // 子场景 1: 用户在 gitRefreshPromise 挂起期间显式 selectSession(sessA2)
  let resolveWorktrees1;
  const worktrees1 = new Promise((resolve) => {
    resolveWorktrees1 = resolve;
  });
  const readPaths1 = [];
  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async () => await worktrees1,
      sessionsList: async () => [sessA1, sessA2, sessB1],
      sessionsRead: async ({ sessionPath }) => {
        readPaths1.push(sessionPath);
        const match = [sessA1, sessA2, sessB1].find((s) => s.path === sessionPath) ?? sessA2;
        return { session: match, messages: [], model: null, thinkingLevel: "off", permissionMode: "auto" };
      }
    })
  );

  useDesktopStore.setState({
    cwd: cwdA,
    topMode: "code",
    registeredProjects: [
      { id: "pa", name: "a", path: cwdA, exists: true, pinned: false, lastOpenedAt: Date.now(), sessionCount: 2, hasEquaxisConfig: false, hasPiSettings: false },
      { id: "pb", name: "b", path: cwdB, exists: true, pinned: false, lastOpenedAt: Date.now(), sessionCount: 1, hasEquaxisConfig: false, hasPiSettings: false }
    ],
    worktrees: [],
    sessions: [],
    sessionMeta: {},
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwdA,
    lastActiveSessionByMode: { chat: null, code: "sess-a1" }
  });

  const refresh1 = useDesktopStore.getState().refreshWorkspace(cwdA, {
    restoreSavedSession: true,
    preferredSessionId: "sess-a1"
  });
  await new Promise((r) => setTimeout(r, 10));
  await useDesktopStore.getState().selectSession(sessA2, { keepWorkspace: true });
  resolveWorktrees1([{ path: cwdA, branch: "main", head: "abc", isMain: true }]);
  await refresh1;

  assert.equal(useDesktopStore.getState().activeSessionId, "sess-a2", "用户显式选中的会话不得被挂起的启动恢复覆盖");
  assert.deepEqual(readPaths1, [sessA2.path], "不得重复加载或误切回 sess-a1");

  // 子场景 2: 在 cwdA 的 gitRefreshPromise 挂起期间切换到 cwdB
  let resolveWorktreesA;
  const worktreesA = new Promise((resolve) => {
    resolveWorktreesA = resolve;
  });
  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async ({ cwd }) => {
        if (cwd === cwdA) return await worktreesA;
        return [{ path: cwdB, branch: "main", head: "def", isMain: true }];
      },
      projectsList: async () => [
        { id: "pa", name: "a", path: cwdA, exists: true, pinned: false, lastOpenedAt: Date.now(), sessionCount: 2, hasEquaxisConfig: false, hasPiSettings: false },
        { id: "pb", name: "b", path: cwdB, exists: true, pinned: false, lastOpenedAt: Date.now(), sessionCount: 1, hasEquaxisConfig: false, hasPiSettings: false }
      ],
      sessionsList: async () => [sessA1, sessA2, sessB1],
      sessionsRead: async ({ sessionPath }) => {
        const match = [sessA1, sessA2, sessB1].find((s) => s.path === sessionPath) ?? sessB1;
        return { session: match, messages: [], model: null, thinkingLevel: "off", permissionMode: "auto" };
      }
    })
  );

  useDesktopStore.setState({
    cwd: cwdA,
    topMode: "code",
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwdA
  });

  const refreshA = useDesktopStore.getState().refreshWorkspace(cwdA, {
    restoreSavedSession: true,
    preferredSessionId: "sess-a1"
  });
  await new Promise((r) => setTimeout(r, 10));
  await useDesktopStore.getState().switchWorkspace(cwdB);
  resolveWorktreesA([{ path: cwdA, branch: "main", head: "abc", isMain: true }]);
  await refreshA;

  assert.equal(useDesktopStore.getState().cwd, cwdB);
  assert.equal(useDesktopStore.getState().activeSessionId, "sess-b1", "真正切换工作区后旧 refreshWorkspace 不得覆盖新工作区会话");
});

test("Fix #5: trailing agent_end 在 gitRefreshPromise 挂起期间触发会话刷新时仍恢复目标会话", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const cwd = "C:\\work\\agent-end-reload";
  const sess1 = {
    id: "sess-m2-1",
    path: "C:\\sessions\\sess-m2-1.jsonl",
    cwd,
    name: "Session M2",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:10:00.000Z",
    messageCount: 1,
    firstMessage: "write sample.txt",
    isRunning: false
  };
  const sess2 = {
    id: "sess-m2-2",
    path: "C:\\sessions\\sess-m2-2.jsonl",
    cwd,
    name: "New Empty Session",
    createdAt: "2026-12-26T01:05:00.000Z",
    updatedAt: "2026-12-26T01:11:00.000Z",
    messageCount: 0,
    firstMessage: "",
    isRunning: false
  };

  let resolveWorktrees;
  const worktreesDeferred = new Promise((resolve) => {
    resolveWorktrees = resolve;
  });
  let listCalls = 0;
  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async () => await worktreesDeferred,
      sessionsList: async () => {
        listCalls += 1;
        return [sess1, sess2];
      },
      sessionsRead: async ({ sessionPath }) => ({
        session: sessionPath === sess1.path ? sess1 : sess2,
        messages: [],
        model: null,
        thinkingLevel: "off",
        permissionMode: "auto"
      })
    })
  );

  useDesktopStore.setState({
    cwd,
    topMode: "code",
    registeredProjects: [
      {
        id: "proj-m2",
        name: "agent-end-reload",
        path: cwd,
        exists: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        sessionCount: 2,
        hasEquaxisConfig: false,
        hasPiSettings: false
      }
    ],
    worktrees: [],
    sessions: [],
    sessionMeta: {},
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwd,
    lastActiveSessionByMode: { chat: null, code: sess1.id }
  });

  const refreshPromise = useDesktopStore.getState().refreshWorkspace(cwd, {
    restoreSavedSession: true,
    preferredSessionId: sess1.id
  });

  // 立即模拟 reload 后到达的尾随 agent_end（对应 session-slice.ts:220 触发的 sessionsList）
  await new Promise((r) => setTimeout(r, 10));
  useDesktopStore.getState().handleAgentEvent({
    sessionId: sess1.id,
    type: "agent_end"
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(listCalls, 2);

  resolveWorktrees([{ path: cwd, branch: "main", head: "abc", isMain: true }]);
  await refreshPromise;

  assert.equal(
    useDesktopStore.getState().activeSessionId,
    sess1.id,
    "尾随 agent_end 刷新会话列表时绝不能让启动恢复静默放弃 activeSessionId"
  );
});

test("Fix #5b: 并发 refreshSessions 报错或 agent_end 返回空数组时不得造成 activeSessionId 已恢复但 state.sessions 为空的脑裂", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const cwd = "C:\\work\\split-brain-guard";
  const sess1 = {
    id: "sess-sb-1",
    path: "C:\\sessions\\sess-sb-1.jsonl",
    cwd,
    name: "Split Brain Session 1",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:10:00.000Z",
    messageCount: 2,
    firstMessage: "hi",
    isRunning: false
  };
  const sess2 = {
    id: "sess-sb-2",
    path: "C:\\sessions\\sess-sb-2.jsonl",
    cwd,
    name: "Split Brain Session 2",
    createdAt: "2026-12-26T01:05:00.000Z",
    updatedAt: "2026-12-26T01:12:00.000Z",
    messageCount: 1,
    firstMessage: "yo",
    isRunning: false
  };

  for (const mode of ["reject", "agent_end_empty"]) {
    let resolveFirstList;
    const firstListDeferred = new Promise((resolve) => {
      resolveFirstList = resolve;
    });
    let resolveWorktrees;
    const worktreesDeferred = new Promise((resolve) => {
      resolveWorktrees = resolve;
    });
    let listCalls = 0;

    installFakeWindow(
      t,
      createStubClient({
        gitWorktrees: async () => await worktreesDeferred,
        sessionsList: async () => {
          listCalls += 1;
          if (listCalls === 1) return await firstListDeferred;
          if (mode === "reject") throw new Error("transient IPC failure");
          return [];
        },
        sessionsRead: async ({ sessionPath }) => ({
          session: sessionPath === sess1.path ? sess1 : sess2,
          messages: [],
          model: null,
          thinkingLevel: "off",
          permissionMode: "auto"
        })
      })
    );

    useDesktopStore.setState({
      cwd,
      topMode: "code",
      registeredProjects: [
        {
          id: `proj-sb-${mode}`,
          name: "split-brain-guard",
          path: cwd,
          exists: true,
          pinned: false,
          lastOpenedAt: Date.now(),
          sessionCount: 2,
          hasEquaxisConfig: false,
          hasPiSettings: false
        }
      ],
      worktrees: [],
      sessions: [],
      sessionMeta: {},
      activeSessionId: null,
      activeSessionPath: null,
      activeSessionCwd: cwd,
      lastActiveSessionByMode: { chat: null, code: sess1.id }
    });

    const refreshPromise = useDesktopStore.getState().refreshWorkspace(cwd, {
      restoreSavedSession: true,
      preferredSessionId: sess1.id
    });

    // 在 refreshWorkspace 的 sessionsList() 尚未返回前，并发触发一个报错的 refreshSessions 或返回空数组的 agent_end
    if (mode === "reject") {
      await useDesktopStore.getState().refreshSessions();
    } else {
      useDesktopStore.getState().handleAgentEvent({
        sessionId: sess1.id,
        type: "agent_end"
      });
      await new Promise((r) => setTimeout(r, 15));
    }

    resolveFirstList([sess1, sess2]);
    resolveWorktrees([{ path: cwd, branch: "main", head: "abc", isMain: true }]);
    await refreshPromise;

    const after = useDesktopStore.getState();
    assert.equal(after.activeSessionId, sess1.id, `${mode}: 应正常恢复目标活跃会话`);
    assert.deepEqual(
      after.sessions.map((s) => s.id),
      [sess1.id, sess2.id],
      `${mode}: state.sessions 不得保持为空数组造成侧边栏与活跃会话脑裂`
    );
  }
});

test("Fix #5b: 在途 sessionsList 不得抹除并发 createUnassignedSession / createSession 刚创建的新会话", async (t) => {
  const { useDesktopStore } = await loadStoreModule();
  const cwd = "C:\\work\\create-wipe-guard";
  const existing1 = {
    id: "sess-old-1",
    path: "C:\\sessions\\sess-old-1.jsonl",
    cwd,
    name: "Existing 1",
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T01:05:00.000Z",
    messageCount: 1,
    firstMessage: "old",
    isRunning: false
  };
  const createdChat = {
    id: "sess-chat-new",
    path: "C:\\sessions\\sess-chat-new.jsonl",
    cwd: "",
    name: "New Chat",
    createdAt: "2026-12-26T01:10:00.000Z",
    updatedAt: "2026-12-26T01:10:00.000Z",
    messageCount: 0,
    firstMessage: "",
    isRunning: false
  };
  const createdCode = {
    id: "sess-code-new",
    path: "C:\\sessions\\sess-code-new.jsonl",
    cwd,
    name: "New Code",
    createdAt: "2026-12-26T01:11:00.000Z",
    updatedAt: "2026-12-26T01:11:00.000Z",
    messageCount: 0,
    firstMessage: "",
    isRunning: false
  };

  // 子场景 1: refreshWorkspace 已发出 sessionsList()，期间 createUnassignedSession() 完成，随后旧 sessionsList() 返回
  let resolveStaleList1;
  const staleList1 = new Promise((resolve) => {
    resolveStaleList1 = resolve;
  });
  let resolveWorktrees1;
  const worktrees1 = new Promise((resolve) => {
    resolveWorktrees1 = resolve;
  });
  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async () => await worktrees1,
      sessionsList: async () => await staleList1,
      sessionsCreateUnassigned: async () => ({
        session: createdChat,
        messages: [],
        model: null,
        thinkingLevel: "off",
        permissionMode: "auto"
      })
    })
  );

  useDesktopStore.setState({
    cwd,
    topMode: "chat",
    registeredProjects: [
      { id: "p-cw", name: "cw", path: cwd, exists: true, pinned: false, lastOpenedAt: Date.now(), sessionCount: 1, hasEquaxisConfig: false, hasPiSettings: false }
    ],
    worktrees: [],
    sessions: [existing1],
    sessionMeta: {},
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwd
  });

  const refresh1 = useDesktopStore.getState().refreshWorkspace(cwd, {
    restoreSavedSession: true,
    preferredSessionId: existing1.id
  });
  await useDesktopStore.getState().createUnassignedSession();
  resolveStaleList1([existing1]);
  resolveWorktrees1([{ path: cwd, branch: "main", head: "abc", isMain: true }]);
  await refresh1;

  assert.equal(useDesktopStore.getState().activeSessionId, createdChat.id);
  assert.ok(
    useDesktopStore.getState().sessions.some((s) => s.id === createdChat.id),
    "旧 sessionsList 绝不能抹除 createUnassignedSession 刚创建的新会话"
  );

  // 子场景 2: createSession({ cwd }) 正在等待 sessionsCreate IPC，期间 refreshWorkspace 发出 sessionsList() 快照旧列表，随后新建先返回、旧列表后返回
  let resolveCreateIpc;
  const createIpc = new Promise((resolve) => {
    resolveCreateIpc = resolve;
  });
  let resolveStaleList2;
  const staleList2 = new Promise((resolve) => {
    resolveStaleList2 = resolve;
  });
  let resolveWorktrees2;
  const worktrees2 = new Promise((resolve) => {
    resolveWorktrees2 = resolve;
  });
  installFakeWindow(
    t,
    createStubClient({
      gitWorktrees: async () => await worktrees2,
      sessionsList: async () => await staleList2,
      sessionsCreate: async () => await createIpc
    })
  );

  useDesktopStore.setState({
    cwd,
    topMode: "code",
    sessions: [existing1],
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: cwd
  });

  const createPromise = useDesktopStore.getState().createSession({ cwd });
  const refresh2 = useDesktopStore.getState().refreshWorkspace(cwd, {
    restoreSavedSession: true,
    preferredSessionId: existing1.id
  });
  resolveCreateIpc({
    session: createdCode,
    messages: [],
    model: null,
    thinkingLevel: "off",
    permissionMode: "auto"
  });
  await createPromise;
  resolveStaleList2([existing1]);
  resolveWorktrees2([{ path: cwd, branch: "main", head: "abc", isMain: true }]);
  await refresh2;

  assert.equal(useDesktopStore.getState().activeSessionId, createdCode.id);
  assert.ok(
    useDesktopStore.getState().sessions.some((s) => s.id === createdCode.id),
    "createSession IPC 期间启动的旧 sessionsList 绝不能抹除刚创建的会话"
  );
});
