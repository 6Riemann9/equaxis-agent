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
