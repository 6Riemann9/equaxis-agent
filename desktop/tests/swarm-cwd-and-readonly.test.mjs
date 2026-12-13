import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createSwarmClient } from "../../src/swarm/swarm-client.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-swarm-cwd-test-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  } catch {
    // catch-ok: 测试临时编译目录清理失败时静默忽略
  }
});

let compiledPromise = null;
async function loadModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const mainOut = path.join(cacheDir, "main.mjs");
      const uiOut = path.join(cacheDir, "ui.mjs");
      fs.mkdirSync(cacheDir, { recursive: true });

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

      await Promise.all([
        build({
          stdin: {
            contents: [
              'export * from "./src/main/desktop-runtime/swarm-ops.ts";',
              'export { WorkspaceAuthManager } from "./src/main/desktop-runtime/workspace-auth.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: mainOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          packages: "external",
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export * from "./src/renderer/lib/swarm-sessions.ts";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: uiOut,
          bundle: true,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          logLevel: "silent"
        })
      ]);

      return {
        main: await import(pathToFileURL(mainOut).href),
        ui: await import(pathToFileURL(uiOut).href)
      };
    })();
  }
  return await compiledPromise;
}

function createFakeHubBackendFactory() {
  const factory = async (context) => {
    const eventListeners = new Set();
    let alive = false;
    return {
      async start() {
        alive = true;
      },
      async stop() {
        alive = false;
      },
      isAlive() {
        return alive;
      },
      onEvent(cb) {
        eventListeners.add(cb);
        return () => eventListeners.delete(cb);
      },
      onExit() {
        return () => {};
      },
      async prompt() {
        for (const cb of [...eventListeners]) cb({ sessionId: context.sessionId, type: "status", isRunning: true });
        return { disposition: "started" };
      },
      async abort() {},
      getPendingApprovals() {
        return [];
      },
      getState() {
        return { sessionId: context.sessionId, isRunning: false };
      }
    };
  };
  return factory;
}

test("B2: swarmListOperation/swarmOverviewOperation 只读不创建 .hub-cli-* 污染目录且空目录返回 overview: null", async (t) => {
  const { main } = await loadModules();
  const baseDir = fs.mkdtempSync(path.join(cacheDir, "swarm-ops-"));
  const emptyDir = path.join(baseDir, "empty-ws");
  const liveDir = path.join(baseDir, "live-ws");
  const scratchDir = path.join(baseDir, "scratch");
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(liveDir, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });

  const prevHubEnv = process.env.EQUAXIS_HUB_STATE_DIR;
  const prevEqHome = process.env.EQUAXIS_HOME;
  const isolatedHome = path.join(baseDir, "eq-home");
  fs.mkdirSync(isolatedHome, { recursive: true });
  process.env.EQUAXIS_HOME = isolatedHome;
  delete process.env.EQUAXIS_HUB_STATE_DIR;
  t.after(() => {
    if (prevHubEnv === undefined) delete process.env.EQUAXIS_HUB_STATE_DIR;
    else process.env.EQUAXIS_HUB_STATE_DIR = prevHubEnv;
    if (prevEqHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqHome;
  });

  const workspaceAuth = new main.WorkspaceAuthManager({
    defaultCwd: emptyDir,
    projectsFile: path.join(baseDir, "projects.json"),
    scratchSessionsDir: scratchDir
  });
  workspaceAuth.authorizeDirectoryOnly(emptyDir);
  workspaceAuth.authorizeDirectoryOnly(liveDir);

  const clientPool = new Map();
  t.after(async () => {
    await main.disposeSwarmClients(clientPool).catch(() => null);
  });
  const swarmCtx = {
    repoRoot,
    defaultCwd: emptyDir,
    nativeClient: { isAvailable: () => false },
    workspaceAuth,
    clientPool
  };

  // 1) 对空目录只读查询，必须返回 null / []，且不能创建 .hub-cli-*
  const emptyList = await main.swarmListOperation(swarmCtx, { cwd: emptyDir });
  assert.equal(emptyList.ok, true);
  assert.deepEqual(emptyList.swarms, []);

  const emptyOv = await main.swarmOverviewOperation(swarmCtx, { cwd: emptyDir, swarmId: "default" });
  assert.equal(emptyOv.ok, true);
  assert.equal(emptyOv.overview, null, "不存在 Swarm 的目录必须返回 overview: null 而非空默认快照");

  assert.equal(
    fs.existsSync(path.join(emptyDir, ".pi", "runtime", "swarms")),
    false,
    "只读查询空目录绝不能在磁盘创建 .pi/runtime/swarms/.hub-cli-*"
  );

  // 2) 当 liveDir 有运行中 .hub-cli-* Hub 时，只读查询能自动发现并返回全部 worker
  const liveClient = createSwarmClient({
    projectRoot: liveDir,
    preferExternal: false,
    autoStartInProcess: true,
    sessionBackendFactory: createFakeHubBackendFactory()
  });
  t.after(async () => {
    await main.disposeSwarmClients(clientPool).catch(() => null);
    await liveClient.dispose().catch(() => null);
  });
  await liveClient.ensure();
  await liveClient.add({ name: "researcher", n: 2, brief: "collect facts" });

  const liveOv = await main.swarmOverviewOperation(swarmCtx, { cwd: liveDir, swarmId: "default" });
  assert.equal(liveOv.overview?.workers?.length, 2, "应自动发现同项目活跃 Hub 并返回 2 个 worker");

  // 3) 若 Hub 已停且仅有磁盘 roster/board 文件，只读回退仍可读出持久化 worker
  await liveClient.dispose();
  clientPool.clear();
  const diskOv = await main.swarmOverviewOperation(swarmCtx, { cwd: liveDir, swarmId: "default" });
  assert.equal(diskOv.overview?.workers?.length, 2, "Hub 退出后仍应从磁盘 roster.json 读取到 2 个 worker");
});

test("B3: resolveSwarmCwd 与 swarm-slice 优先使用 Swarm/活跃会话 cwd 且绝不被 overview: null 清空既有 Worker", async (t) => {
  const { ui } = await loadModules();
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;

  const storeMap = new Map();
  const storageMock = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k)
  };
  const rpcCalls = [];
  const mockApi = {
    swarmOverview: async (params) => {
      rpcCalls.push(["swarmOverview", params]);
      return { ok: true, overview: null };
    },
    swarmList: async (params) => {
      rpcCalls.push(["swarmList", params]);
      return { ok: true, swarms: [] };
    }
  };

  globalThis.localStorage = storageMock;
  globalThis.document = {
    documentElement: {
      lang: "zh-CN",
      dataset: {},
      style: { setProperty: () => {}, removeProperty: () => {} },
      classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false }
    }
  };
  globalThis.window = {
    equaxis: mockApi,
    localStorage: storageMock,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  };

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  });

  const store = ui.useDesktopStore;
  const fiveWorkers = [1, 2, 3, 4, 5].map((i) => ({
    name: `darkui-${i}`,
    state: "working",
    sessionId: `swarm-default-darkui-${i}`
  }));

  store.setState({
    cwd: "/proj-edy",
    activeSessionId: "s-scratch-1",
    activeSessionCwd: "/scratch-sessions",
    sessions: [
      {
        id: "s-scratch-1",
        path: "/scratch-sessions/s1.jsonl",
        cwd: "/scratch-sessions",
        createdAt: "2026-12-07T02:00:00Z",
        updatedAt: "2026-12-07T02:00:00Z"
      }
    ],
    swarmsById: {},
    activeSwarmId: null
  });

  // 1) 通过 swarm.update 写入 5 个 worker（包含 cwd: "/scratch-sessions"）
  store.getState().applySwarmUpdate({
    swarmId: "default",
    cwd: "/scratch-sessions",
    workers: fiveWorkers,
    updatedAt: "2026-12-07T02:01:00Z"
  });

  // 2) verify resolveSwarmCwd 导出与优先级
  assert.equal(typeof ui.resolveSwarmCwd, "function", "swarm-sessions.ts 必须导出 resolveSwarmCwd");
  assert.equal(ui.resolveSwarmCwd(store.getState(), "default"), "/scratch-sessions");

  // 3) 不传 cwdOverride 调用 loadSwarmOverview，应使用 "/scratch-sessions" 而非 "/proj-edy"
  await store.getState().loadSwarmOverview("default");
  assert.equal(rpcCalls[0]?.[0], "swarmOverview");
  assert.equal(
    rpcCalls[0]?.[1]?.cwd,
    "/scratch-sessions",
    "loadSwarmOverview 在临时/未归属会话下必须使用 swarm/activeSession 的 cwd"
  );

  // 4) 当后端返回 overview: null 时，既有的 5 个 worker 绝不可被清空为 0/0
  const after = store.getState().swarmsById.default;
  assert.equal(after?.workers?.length, 5, "既有 5 个 worker 不应因空快照或 null 而消失");
});

test("B4: WorkspaceAuthManager.authorizeWorkspace 不注册 worktree 为项目，且 selectSession 打开蜜蜂会话不切换主工作区", async (t) => {
  const { main, ui } = await loadModules();
  const baseDir = fs.mkdtempSync(path.join(cacheDir, "wt-auth-"));
  const repoDir = path.join(baseDir, "main-repo");
  const wtDir = path.join(repoDir, ".pi", "runtime", "worktrees", "default-math-worker");
  const projectsFile = path.join(baseDir, "projects.json");
  const scratchDir = path.join(baseDir, "scratch");
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });

  const auth = new main.WorkspaceAuthManager({
    defaultCwd: repoDir,
    projectsFile,
    scratchSessionsDir: scratchDir
  });
  auth.authorizeWorkspace(repoDir, { initialWorkspace: true });
  auth.authorizeWorkspace(wtDir);

  assert.equal(auth.isAuthorizedPath(wtDir), true, "worktree 目录应具有内存读写授权");
  const saved = JSON.parse(fs.readFileSync(projectsFile, "utf8"));
  assert.equal(saved.projects.length, 1, "worktree 不得写入 projects.json");
  assert.equal(path.resolve(saved.projects[0].path), path.resolve(repoDir));

  // selectSession 选择 Swarm Worker（cwd 位于 worktree）时，必须保持 store.cwd 为主项目路径
  const prevWindow = globalThis.window;
  const switchCalls = [];
  globalThis.window = {
    equaxis: {
      switchWorkspace: async (p) => {
        switchCalls.push(p);
        return { ok: true, cwd: p.cwd };
      },
      sessionsRead: async () => ({
        session: { id: "swarm-default-math-worker", cwd: wtDir, path: path.join(wtDir, "s.jsonl") },
        messages: []
      })
    }
  };
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const store = ui.useDesktopStore;
  store.setState({
    cwd: repoDir,
    activeSessionId: "main-sess-1",
    activeSessionCwd: repoDir,
    sessions: [
      { id: "main-sess-1", path: path.join(repoDir, "m.jsonl"), cwd: repoDir, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z" }
    ],
    sessionMeta: {}
  });

  await store.getState().selectSession({
    id: "swarm-default-math-worker",
    path: path.join(wtDir, "s.jsonl"),
    cwd: wtDir,
    name: 'You are "math-worker" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
    firstMessage: 'You are "math-worker" in Equaxis Swarm "default" (parent: @coordinator, depth: 1).',
    createdAt: "2026-12-07T00:01:00Z",
    updatedAt: "2026-12-07T00:01:00Z"
  });

  assert.equal(switchCalls.length, 0, "打开 Swarm Worker 会话不得触发 switchWorkspace 切入 worktree");
  assert.equal(store.getState().cwd, repoDir);
});
