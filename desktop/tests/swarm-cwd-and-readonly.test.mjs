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
              'export * from "./src/main/swarm-event-normalizer.ts";',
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

test("Bug 7: appendSwarmBoardMessage 支持 autoSelect:false 且 swarm-slice 5 个异步动作拦截跨工作区与乱序响应", async (t) => {
  const { ui } = await loadModules();
  const prevWindow = globalThis.window;
  const resolvers = [];
  const makeDeferred = (tag) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    resolvers.push({ tag, resolve });
    return promise;
  };
  globalThis.window = {
    equaxis: new Proxy({
      swarmPost: async ({ text }) => makeDeferred(`post:${text}`),
      swarmSwitchModel: async ({ model }) => makeDeferred(`model:${model}`),
      swarmKillWorker: async ({ workerName }) => makeDeferred(`kill:${workerName}`),
      swarmWorktreeDiff: async ({ workerName }) => makeDeferred(`diff:${workerName}`),
      swarmWorktreeMerge: async ({ workerName }) => makeDeferred(`merge:${workerName}`),
      switchWorkspace: async ({ cwd }) => ({ ok: true, cwd }),
      projectConfigGet: async () => null,
      modelsList: async () => [],
      projectsList: async () => [],
      gitStatus: async () => null,
      gitDiff: async () => null,
      gitWorktrees: async () => [],
      fsTree: async () => [],
      sessionsList: async () => [],
      commandsList: async () => [],
      previewState: async () => null,
      scheduledList: async () => [],
      harnessSnapshot: async () => null,
      memoryStats: async () => null,
      memoryGraph: async () => null,
      approvalsList: async () => [],
      sessionApprovalRulesList: async () => [],
      companionOverview: async () => null
    }, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === "string") return async () => null;
        return undefined;
      }
    })
  };
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const store = ui.useDesktopStore;
  store.setState({
    cwd: "/ws-swarm-1",
    activeSessionId: "sess-a",
    swarmsById: {
      sw1: { swarmId: "sw1", sessionId: "sess-a", workers: [{ name: "w1", state: "waiting", model: "m0" }], board: [], headSeq: 0, updatedAt: "2026-12-20T00:00:00Z" }
    },
    activeSwarmId: null,
    selectedWorkerDiff: null,
    swarmError: null
  });

  // 非当前会话的 swarm_board_message 不得抢占 activeSwarmId
  store.getState().appendSwarmBoardMessage(
    "bg-swarm",
    { seq: 1, swarmId: "bg-swarm", agent: "worker", text: "bg", time: "2026-12-20T00:00:01Z", createdAt: "2026-12-20T00:00:01Z", mentions: [], msgKind: "agent" },
    { autoSelect: false }
  );
  assert.equal(store.getState().activeSwarmId, null);
  assert.equal(store.getState().swarmsById["bg-swarm"]?.board?.length, 1);

  // diff 乱序竞争：先发起的 w1 diff 晚于 w2 diff 返回，不得覆盖 w2
  const diff1 = store.getState().loadSwarmWorktreeDiff({ swarmId: "sw1", workerName: "w1" });
  const diff2 = store.getState().loadSwarmWorktreeDiff({ swarmId: "sw1", workerName: "w2" });
  resolvers.find((r) => r.tag === "diff:w2").resolve({ ok: true, workerName: "w2", diff: "diff-w2" });
  await diff2;
  resolvers.find((r) => r.tag === "diff:w1").resolve({ ok: true, workerName: "w1", diff: "stale-w1" });
  await diff1;
  assert.equal(store.getState().selectedWorkerDiff?.workerName, "w2");

  // post / switchModel / kill / merge 跨工作区切走后不得回写或报错
  const postP = store.getState().postSwarmMessage({ swarmId: "sw1", text: "late" });
  const modelP = store.getState().switchSwarmWorkerModel({ swarmId: "sw1", workerName: "w1", model: "m-new" });
  const killP = store.getState().killSwarmWorker({ swarmId: "sw1", workerName: "w1" });
  const mergeP = store.getState().mergeSwarmWorktree({ swarmId: "sw1", workerName: "w1" });
  await store.getState().switchWorkspace("/ws-swarm-2");
  resolvers.find((r) => r.tag === "post:late").resolve({ ok: true, message: { seq: 9, swarmId: "sw1", agent: "human", text: "late", time: "", createdAt: "", mentions: [], msgKind: "human" } });
  resolvers.find((r) => r.tag === "model:m-new").resolve({ ok: true, overview: { swarmId: "sw1", workers: [{ name: "w1", state: "waiting", model: "m-new" }], board: [], headSeq: 0, updatedAt: "" } });
  resolvers.find((r) => r.tag === "kill:w1").resolve({ ok: false, error: "stale kill err" });
  resolvers.find((r) => r.tag === "merge:w1").resolve({ ok: false, error: "stale merge err" });
  await Promise.all([postP, modelP, killP, mergeP]);
  assert.equal(store.getState().swarmsById.sw1, undefined);
  assert.equal(store.getState().swarmError, null);
});

test("Defect 7 (TEAM-06): swarmWorktreeDiffOperation stays read-only without spawning .hub-cli-* & swarm-event-normalizer preserves ts/costUsd/maxCostUsd/recentBoard", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const { resolveSwarmDir } = await import("../../src/swarm/board-store.mjs");
  const { createRosterStore, createMemberRecord } = await import("../../src/swarm/roster-store.mjs");
  const { createSwarmWorktree } = await import("../../src/swarm/worktree-ops.mjs");
  const { main } = await loadModules();

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-diff-ro-"));
  const repoDir = path.join(baseDir, "repo");
  const scratchDir = path.join(baseDir, "scratch");
  const isolatedHome = path.join(baseDir, "h");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });

  const prevHubEnv = process.env.EQUAXIS_HUB_STATE_DIR;
  const prevEqHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = isolatedHome;
  delete process.env.EQUAXIS_HUB_STATE_DIR;
  t.after(() => {
    if (prevHubEnv === undefined) delete process.env.EQUAXIS_HUB_STATE_DIR;
    else process.env.EQUAXIS_HUB_STATE_DIR = prevHubEnv;
    if (prevEqHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqHome;
    fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "ro@equaxis.local"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "RO Test"], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "file.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

  const wt = await createSwarmWorktree({ projectRoot: repoDir, swarmId: "ro1", memberName: "bee1" });
  fs.writeFileSync(path.join(wt.worktreePath, "file.txt"), "hello world\n", "utf8");

  const rosterStore = createRosterStore({ projectRoot: repoDir, swarmId: "ro1" });
  rosterStore.upsertMember(createMemberRecord({
    name: "bee1",
    cwd: wt.worktreePath,
    workspaceMode: "worktree",
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    worktreeBranch: wt.branch,
    state: "waiting"
  }));

  const workspaceAuth = new main.WorkspaceAuthManager({
    defaultCwd: repoDir,
    projectsFile: path.join(baseDir, "projects.json"),
    scratchSessionsDir: scratchDir
  });
  workspaceAuth.authorizeDirectoryOnly(repoDir);
  const clientPool = new Map();
  t.after(async () => {
    await main.disposeSwarmClients(clientPool).catch(() => null);
  });
  const swarmCtx = {
    repoRoot,
    defaultCwd: repoDir,
    nativeClient: { isAvailable: () => false },
    workspaceAuth,
    clientPool
  };

  const diffRes = await main.swarmWorktreeDiffOperation(swarmCtx, { cwd: repoDir, swarmId: "ro1", workerName: "bee1" });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.files.length, 1);
  assert.equal(diffRes.files[0].path, "file.txt");

  const swarmsDir = path.dirname(resolveSwarmDir(repoDir, "ro1"));
  const hubDirs = fs.existsSync(swarmsDir)
    ? fs.readdirSync(swarmsDir).filter((entry) => entry.startsWith(".hub-cli-"))
    : [];
  assert.deepEqual(hubDirs, [], "read-only swarmWorktreeDiffOperation must not spawn .hub-cli-* daemon");
  assert.equal(clientPool.size, 0, "read-only swarmWorktreeDiffOperation must not leave a client in clientPool");

  // (b) swarm-event-normalizer preserves ts, costUsd, maxCostUsd, recentBoard
  const boardNorm = main.normalizeSwarmBoardMessage(
    { seq: 5, swarmId: "ro1", agent: "bee1", text: "hi", ts: "2026-12-01T10:20:30.000Z" },
    "ro1"
  );
  assert.equal(boardNorm?.message.createdAt, "2026-12-01T10:20:30.000Z");

  const ovNorm = main.normalizeSwarmOverviewSnapshot(
    {
      swarmId: "ro1",
      maxCostUsd: 3.5,
      workers: [{ name: "bee1", state: "waiting", costUsd: 0.42 }],
      recentBoard: [{ seq: 1, swarmId: "ro1", agent: "bee1", text: "done", ts: "2026-12-01T10:21:00.000Z" }]
    },
    "sess-1"
  );
  assert.equal(ovNorm?.budgetUsd, 3.5);
  assert.equal(ovNorm?.workers[0]?.totalCostUsd, 0.42);
  assert.equal(ovNorm?.board?.length, 1);
  assert.equal(ovNorm?.board?.[0]?.createdAt, "2026-12-01T10:21:00.000Z");
});
