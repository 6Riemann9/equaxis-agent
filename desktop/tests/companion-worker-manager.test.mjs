import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createBackendSpawnWrapper } from "../../scripts/companion-cli/backends.mjs";
import { CompanionStore } from "../../src/companion-store.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-companion-worker-${process.pid}-`));
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: 测试临时工作区清理失败时静默忽略
    }
  }
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时编译缓存清理失败时静默忽略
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
              'export { CompanionTeamCard, shouldPollCompanion, countPendingCompanionTasks } from "./src/renderer/components/cowork/CompanionTeamCard.tsx";',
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
            "companion-worker-manager": path.join(desktopRoot, "src", "main", "companion-worker-manager.ts"),
            "desktop-runtime": path.join(desktopRoot, "src", "main", "desktop-runtime.ts")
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
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);

      const [uiMod, workerMgrMod, runtimeMod] = await Promise.all([
        import(pathToFileURL(path.join(uiOutDir, "bundle.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "companion-worker-manager.mjs")).href),
        import(pathToFileURL(path.join(mainOutDir, "desktop-runtime.mjs")).href)
      ]);
      return { uiMod, workerMgrMod, runtimeMod };
    })();
  }
  return await compiledPromise;
}

function createFakeChild(pid = 41001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.killed = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("exit", 0, "SIGTERM"));
    return true;
  };
  return child;
}

function makeTempWorkspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test("CompanionWorkerManager 支持幂等拉起、参数隔离注入、外部 CLI 感知防重入、死锁清理与优雅停机回收", async () => {
  const { workerMgrMod } = await loadModules();
  const { CompanionWorkerManager } = workerMgrMod;

  const workspaceDir = makeTempWorkspace("equaxis-cwm-");
  const uninitDir = makeTempWorkspace("equaxis-cwm-uninit-");

  const spawns = [];
  const killedPids = [];
  let nextPid = 41001;

  const mgr = new CompanionWorkerManager({
    repoRoot,
    pollMs: 1200,
    isPidAlive: (pid) => pid === 77777,
    spawnImpl: (cmd, args, opts) => {
      const child = createFakeChild(nextPid++);
      spawns.push({ cmd, args, opts, child });
      queueMicrotask(() => {
        child.stderr.write("companion: worker started\n");
      });
      return child;
    },
    killTreeImpl: async (child) => {
      killedPids.push(child.pid);
      child.exitCode = 0;
      child.emit("exit", 0, "SIGTERM");
    }
  });

  // 1. 未初始化 companion 时报错拦截
  await assert.rejects(mgr.ensureStarted(uninitDir), /尚未初始化 Companion 队友目录/);

  // 2. 初始化 .pi/companion 后并发调用 ensureStarted 仅拉起一次
  const companionDir = path.join(workspaceDir, ".pi", "companion");
  const cStore = CompanionStore.open(companionDir);
  cStore.createTeammate({ name: "doc-writer", persona: "Docs", workspace: "." });

  const [s1, s2] = await Promise.all([mgr.ensureStarted(workspaceDir), mgr.ensureStarted(workspaceDir)]);
  assert.equal(spawns.length, 1);
  assert.equal(s1.running, true);
  assert.equal(s1.managed, true);
  assert.equal(s1.pid, 41001);
  assert.equal(s2.pid, 41001);

  const call = spawns[0];
  assert.equal(call.cmd, process.execPath);
  assert.equal(path.resolve(call.args[0]), path.resolve(repoRoot, "scripts", "companion.mjs"));
  assert.deepEqual(call.args.slice(1), ["worker", "--poll", "1200", "--home", "shared"]);
  assert.equal(call.opts.windowsHide, true);
  assert.equal(call.opts.shell, false);
  assert.equal(call.opts.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(call.opts.env.EQUAXIS_COMPANION_PROJECT_ROOT, path.resolve(workspaceDir));
  assert.equal(call.opts.env.EQUAXIS_COMPANION_MANAGED_BY, "desktop");
  assert.ok(call.opts.env.PI_CODING_AGENT_DIR);

  // 3. stop 停止并清理内部托管进程
  const stopped = await mgr.stop(workspaceDir);
  assert.deepEqual(killedPids, [41001]);
  assert.equal(stopped.running, false);
  assert.equal(stopped.managed, false);
  assert.equal(stopped.pid, null);

  // 4. 存在存活外部 CLI Worker (pid=77777) 时，识别为外部运行中且绝不重复拉起或误杀
  const workerFile = path.join(companionDir, "worker.json");
  fs.writeFileSync(
    workerFile,
    JSON.stringify({ pid: 77777, cwd: workspaceDir, startedAt: "2026-12-08T00:00:00.000Z" }),
    "utf8"
  );
  const extStatus = mgr.getStatus(workspaceDir);
  assert.equal(extStatus.running, true);
  assert.equal(extStatus.managed, false);
  assert.equal(extStatus.pid, 77777);

  const reusedExt = await mgr.ensureStarted(workspaceDir);
  assert.equal(spawns.length, 1, "存在外部存活 Worker 时不得重复 spawn");
  assert.equal(reusedExt.pid, 77777);

  const stopExt = await mgr.stop(workspaceDir);
  assert.deepEqual(killedPids, [41001], "stop 不得杀死外部 CLI 启动的 Worker");
  assert.equal(stopExt.running, true);

  // 5. 陈旧死亡 PID (pid=88888) 时自动清理 worker.json 并允许重新拉起，最后随 dispose 回收
  fs.writeFileSync(workerFile, JSON.stringify({ pid: 88888, startedAt: "2026-12-08T00:00:00.000Z" }), "utf8");
  const staleStatus = mgr.getStatus(workspaceDir);
  assert.equal(staleStatus.running, false);
  assert.equal(fs.existsSync(workerFile), false);

  const restarted = await mgr.ensureStarted(workspaceDir);
  assert.equal(spawns.length, 2);
  assert.equal(restarted.running, true);
  assert.equal(restarted.managed, true);
  assert.equal(restarted.pid, 41002);

  await mgr.dispose();
  assert.deepEqual(killedPids, [41001, 41002]);
});

test("DesktopRuntime 在 autoStartCompanionWorker 启用时派发任务自动启动 Worker 并支持 RPC 启停", async (t) => {
  const { runtimeMod } = await loadModules();
  const { DesktopRuntime } = runtimeMod;

  const { homeDir } = withIsolatedHome(t);
  const stateDir = makeTempWorkspace("equaxis-cwm-state-");
  const workspaceDir = makeTempWorkspace("equaxis-cwm-ws-");
  const companionDir = path.join(workspaceDir, ".pi", "companion");
  const store = CompanionStore.open(companionDir);
  store.createTeammate({ name: "doc-writer", persona: "Docs", workspace: "." });

  const spawns = [];
  const killedPids = [];
  let runtime = null;

  try {
    runtime = new DesktopRuntime({
      desktopRoot,
      repoRoot,
      defaultCwd: workspaceDir,
      piAgentHomeDir: homeDir,
      uiStateFile: path.join(stateDir, "ui-state.json"),
      sshConfigFile: path.join(stateDir, "ssh_config"),
      schedulesFile: path.join(stateDir, "schedules.json"),
      scheduleRunsFile: path.join(stateDir, "schedule-runs.json"),
      connectorPoliciesFile: path.join(stateDir, "connector-policies.json"),
      settingsFile: path.join(stateDir, "settings.json"),
      hooksGlobalFile: path.join(stateDir, "hooks.json"),
      mcpServersFile: path.join(stateDir, "mcp-servers.json"),
      userSkillsDir: path.join(stateDir, "skills"),
      projectsFile: path.join(stateDir, "projects.json"),
      scratchSessionsDir: path.join(stateDir, "scratch"),
      teleportStateDir: path.join(stateDir, "teleport"),
      sessionIndexDbPath: path.join(stateDir, "session-index.sqlite"),
      autoStartScheduleRunner: false,
      autoStartSessionIndexWatcher: false,
      autoStartCompanionWorker: true,
      companionWorkerOptions: {
        spawnImpl: (cmd, args, opts) => {
          const child = createFakeChild(51001 + spawns.length);
          spawns.push({ cmd, args, opts, child });
          return child;
        },
        killTreeImpl: async (child) => {
          killedPids.push(child.pid);
          child.exitCode = 0;
          child.emit("exit", 0, "SIGTERM");
        }
      }
    });

    const initOverview = await runtime.invokeRpc("companionOverview", { cwd: workspaceDir });
    assert.equal(initOverview.available, true);
    assert.equal(initOverview.worker.running, false);

    const submitRes = await runtime.invokeRpc("companionSubmitTask", {
      cwd: workspaceDir,
      teammate: "doc-writer",
      instruction: "Write API guide"
    });
    assert.equal(submitRes.ok, true);
    assert.equal(spawns.length, 1);
    assert.equal(submitRes.overview.worker.running, true);
    assert.equal(submitRes.overview.worker.managed, true);
    assert.equal(submitRes.overview.worker.pid, 51001);

    const stopRes = await runtime.invokeRpc("companionWorkerStop", { cwd: workspaceDir });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.worker.running, false);
    assert.deepEqual(killedPids, [51001]);

    const startRes = await runtime.invokeRpc("companionWorkerStart", { cwd: workspaceDir });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.worker.running, true);
    assert.equal(startRes.worker.pid, 51002);

    await assert.rejects(
      runtime.invokeRpc("companionWorkerStart", { cwd: makeTempWorkspace("equaxis-cwm-unauth-") }),
      /unauthorized|not authorized/i
    );
  } finally {
    await runtime?.dispose();
  }
  assert.deepEqual(killedPids, [51001, 51002]);
});

test("Companion CLI 与 backends.mjs 正确识别非仓库 EQUAXIS_COMPANION_PROJECT_ROOT 并安全透传非密钥 env", async () => {
  // 1. backends.mjs 默认 allowlist 保留 Electron/Node 凭据与代理变量，同时继续清理敏感密钥
  const captured = [];
  const wrapped = createBackendSpawnWrapper({
    backend: "bwrap",
    workspace: repoRoot,
    projectRoot: repoRoot,
    spawnImpl: (cmd, args, opts) => {
      captured.push({ cmd, args, opts });
      return { ok: true };
    }
  });
  wrapped("node", ["-v"], {
    env: {
      HOME: "/tmp/h",
      ELECTRON_RUN_AS_NODE: "1",
      PI_CODING_AGENT_DIR: "/tmp/pi-agent",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      OPENAI_API_KEY: "sk-must-not-leak",
      SECRET_TOKEN: "tok-must-not-leak"
    }
  });
  assert.equal(captured.length, 1);
  const envOut = captured[0].opts.env;
  assert.equal(envOut.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(envOut.PI_CODING_AGENT_DIR, "/tmp/pi-agent");
  assert.equal(envOut.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(envOut.OPENAI_API_KEY, undefined);
  assert.equal(envOut.SECRET_TOKEN, undefined);

  // 2. scripts/companion.mjs 在外部 cwd 下优先读取 EQUAXIS_COMPANION_PROJECT_ROOT（即便未放置 .pi/equaxis.json）
  const externalProj = makeTempWorkspace("equaxis-ext-companion-");
  const store = CompanionStore.open(path.join(externalProj, ".pi", "companion"));
  store.createTeammate({ name: "doc-writer", persona: "Docs", workspace: "." });

  const out = execFileSync(process.execPath, [path.join(repoRoot, "scripts", "companion.mjs"), "list"], {
    cwd: repoRoot,
    env: { ...process.env, EQUAXIS_COMPANION_PROJECT_ROOT: externalProj },
    encoding: "utf8"
  });
  assert.match(out, /@doc-writer/);
});

test("CompanionTeamCard SSR 与轮询助手函数渲染所有 Worker 与任务状态", async () => {
  const { uiMod } = await loadModules();
  const { CompanionTeamCard, shouldPollCompanion, countPendingCompanionTasks } = uiMod;

  const baseOverview = {
    available: true,
    dir: "D:\\test\\proj\\.pi\\companion",
    teammates: [
      {
        id: "tm-1",
        name: "doc-writer",
        persona: "Technical docs engineer",
        workspace: ".",
        model: null,
        budgetUsd: null,
        hiredBy: null,
        sessionId: null,
        createdAt: "2026-12-08T10:00:00.000Z",
        updatedAt: "2026-12-08T10:00:00.000Z",
        stats: { completed: 0, failed: 0, totalTokens: 0, totalCostUsd: 0 }
      }
    ],
    tasks: [
      {
        id: "t-1",
        teammateId: "tm-1",
        teammateName: "doc-writer",
        instruction: "写个文档我看看",
        status: "pending",
        priority: 0,
        createdAt: "2026-12-08T10:00:00.000Z",
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null,
        attempts: 0,
        runSource: "desktop"
      }
    ],
    feed: [],
    routines: [],
    budget: { teamBudgetUsd: null, teamSpendUsd: 0, teamRemainingUsd: null, teamExceeded: false, updatedAt: null, teammates: [] },
    worker: { running: false, managed: false, pid: null, startedAt: null, lastError: null }
  };

  assert.equal(countPendingCompanionTasks(baseOverview), 1);
  assert.equal(shouldPollCompanion(baseOverview), true);
  assert.equal(
    shouldPollCompanion({
      ...baseOverview,
      tasks: [{ ...baseOverview.tasks[0], status: "done" }]
    }),
    false
  );

  // 1. 未启动且有 pending 任务：显示 Worker 未启动、引导提示条和启动按钮
  const stoppedHtml = renderToStaticMarkup(
    React.createElement(CompanionTeamCard, {
      cwd: "D:\\test\\proj",
      locale: "zh",
      companionOverview: baseOverview,
      formatRelativeTime: () => "刚刚",
      onRefreshCompanion: async () => {},
      onSubmitTask: async () => {},
      onStartWorker: async () => {},
      onStopWorker: async () => {},
      onError: () => {}
    })
  );
  assert.ok(stoppedHtml.includes("Worker 未启动"));
  assert.ok(stoppedHtml.includes("当前有 1 条排队任务等待执行"));
  assert.ok(stoppedHtml.includes("启动 Worker"));

  // 2. 内部托管运行中且存在带长输出的 done 任务：显示 PID、停止 Worker 按钮及展开结果按钮
  const longOutput = "Line summary output ".repeat(10);
  const runningHtml = renderToStaticMarkup(
    React.createElement(CompanionTeamCard, {
      cwd: "D:\\test\\proj",
      locale: "zh",
      companionOverview: {
        ...baseOverview,
        worker: { running: true, managed: true, pid: 43210, startedAt: "2026-12-08T10:01:00.000Z", lastError: null },
        tasks: [{ ...baseOverview.tasks[0], status: "done", result: longOutput }]
      },
      formatRelativeTime: () => "刚刚",
      onRefreshCompanion: async () => {},
      onSubmitTask: async () => {},
      onStartWorker: async () => {},
      onStopWorker: async () => {},
      onError: () => {}
    })
  );
  assert.ok(runningHtml.includes("Worker 运行中"));
  assert.ok(runningHtml.includes("PID 43210"));
  assert.ok(runningHtml.includes("停止 Worker"));
  assert.ok(runningHtml.includes("展开结果"));

  // 3. 外部 Worker 运行中：显示外部运行徽章且不提供停止按钮
  const externalHtml = renderToStaticMarkup(
    React.createElement(CompanionTeamCard, {
      cwd: "D:\\test\\proj",
      locale: "zh",
      companionOverview: {
        ...baseOverview,
        worker: { running: true, managed: false, pid: 9988, startedAt: "2026-12-08T10:01:00.000Z", lastError: null }
      },
      formatRelativeTime: () => "刚刚",
      onRefreshCompanion: async () => {},
      onSubmitTask: async () => {},
      onStartWorker: async () => {},
      onStopWorker: async () => {},
      onError: () => {}
    })
  );
  assert.ok(externalHtml.includes("外部 Worker 运行中"));
  assert.ok(externalHtml.includes("PID 9988"));
  assert.equal(externalHtml.includes("停止 Worker"), false);
});

test("CompanionWorkerManager 在停止超时强制升级清理并在并发 ensureStarted + dispose 竞态下零泄漏", async () => {
  const { workerMgrMod } = await loadModules();
  const { CompanionWorkerManager } = workerMgrMod;

  const workspaceDir = makeTempWorkspace("equaxis-cwm-race-");
  const companionDir = path.join(workspaceDir, ".pi", "companion");
  const cStore = CompanionStore.open(companionDir);
  cStore.createTeammate({ name: "doc-writer", persona: "Docs", workspace: "." });

  // 1) Graceful killTreeImpl calls child.kill("SIGTERM") (setting child.killed=true),
  //    but child traps/ignores SIGTERM (exitCode=null, signalCode=null) -> must STILL escalate to SIGKILL!
  const killSignals = [];
  let gracefulCalls = 0;
  const stubbornChild = new EventEmitter();
  stubbornChild.pid = 61001;
  stubbornChild.exitCode = null;
  stubbornChild.signalCode = null;
  stubbornChild.killed = false;
  stubbornChild.stdout = new PassThrough();
  stubbornChild.stderr = new PassThrough();
  stubbornChild.kill = (sig) => {
    const signal = sig ?? "SIGTERM";
    killSignals.push(signal);
    stubbornChild.killed = true;
    if (signal === "SIGKILL") {
      stubbornChild.signalCode = "SIGKILL";
      queueMicrotask(() => stubbornChild.emit("exit", null, "SIGKILL"));
    }
    return true;
  };

  const mgr1 = new CompanionWorkerManager({
    repoRoot,
    stopTimeoutMs: 60,
    spawnImpl: () => stubbornChild,
    killTreeImpl: async (child) => {
      gracefulCalls += 1;
      // Simulates Node's child.kill("SIGTERM") setting child.killed = true while process ignores SIGTERM
      child.kill("SIGTERM");
    }
  });
  await mgr1.ensureStarted(workspaceDir);
  const afterStop = await mgr1.stop(workspaceDir);
  assert.equal(gracefulCalls, 1);
  assert.ok(killSignals.includes("SIGTERM"));
  assert.ok(
    killSignals.includes("SIGKILL"),
    `must escalate to SIGKILL even when child.killed is already true after SIGTERM (signals=${JSON.stringify(killSignals)})`
  );
  assert.equal(afterStop.running, false);

  // 1b) Real OS child process that ignores graceful stop -> forceTerminateWorkerTree kills the live OS PID
  const realScript = path.join(workspaceDir, "stubborn-worker.mjs");
  fs.writeFileSync(realScript, "setTimeout(() => {}, 60000);\n", "utf8");
  const mgrReal = new CompanionWorkerManager({
    repoRoot,
    scriptPath: realScript,
    stopTimeoutMs: 60,
    killTreeImpl: async () => {
      // Simulate graceful stop failing to terminate the OS worker
    }
  });
  const realStarted = await mgrReal.ensureStarted(workspaceDir);
  assert.equal(realStarted.running, true);
  assert.ok(realStarted.pid > 0);
  try {
    const realStopped = await mgrReal.stop(workspaceDir);
    assert.equal(realStopped.running, false);
    assert.equal(workerMgrMod.defaultIsPidAlive(realStarted.pid), false, "real stubborn OS worker PID must be dead after stop()");
  } finally {
    try {
      process.kill(realStarted.pid, "SIGKILL");
    } catch {
      // catch-ok: cleanup if force-kill failed pre-fix
    }
  }

  // 2) Concurrent ensureStarted() + dispose() must still stop and reap the spawned worker
  const killed = [];
  const mgr2 = new CompanionWorkerManager({
    repoRoot,
    spawnImpl: () => createFakeChild(61002),
    killTreeImpl: async (child) => {
      killed.push(child.pid);
      child.exitCode = 0;
      child.emit("exit", 0, "SIGTERM");
    }
  });
  const startPromise = mgr2.ensureStarted(workspaceDir);
  // Trigger dispose while ensureStarted is still inside STARTUP_SETTLE_MS
  await new Promise((r) => setTimeout(r, 10));
  await mgr2.dispose();
  await Promise.allSettled([startPromise]);
  assert.deepEqual(killed, [61002], "dispose() racing with in-flight ensureStarted() must stop the spawned worker");
  assert.equal(mgr2.getStatus(workspaceDir).running, false);
});

test("CompanionWorkerManager 覆盖宿主 EQUAXIS_AGENT_DIR 与 EQUAXIS_HOME 以严格隔离 piAgentHomeDir", async () => {
  const { workerMgrMod } = await loadModules();
  const { CompanionWorkerManager } = workerMgrMod;

  const workspaceDir = makeTempWorkspace("equaxis-cwm-env-ws-");
  const isolatedHome = makeTempWorkspace("equaxis-cwm-env-home-");
  const companionDir = path.join(workspaceDir, ".pi", "companion");
  const cStore = CompanionStore.open(companionDir);
  cStore.createTeammate({ name: "doc-writer", persona: "Docs", workspace: "." });

  const prevAgentDir = process.env.EQUAXIS_AGENT_DIR;
  const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEqHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_AGENT_DIR = path.join(os.tmpdir(), "host-poison-agent-dir");
  process.env.PI_CODING_AGENT_DIR = path.join(os.tmpdir(), "host-poison-pi-dir");
  process.env.EQUAXIS_HOME = path.join(os.tmpdir(), "host-poison-home");

  const capturedEnvs = [];
  const mgr = new CompanionWorkerManager({
    repoRoot,
    piAgentHomeDir: isolatedHome,
    spawnImpl: (_cmd, _args, opts) => {
      capturedEnvs.push(opts.env);
      return createFakeChild(61009);
    },
    killTreeImpl: async (child) => {
      child.exitCode = 0;
      child.emit("exit", 0, "SIGTERM");
    }
  });

  try {
    await mgr.ensureStarted(workspaceDir);
    assert.equal(capturedEnvs.length, 1);
    const expectedAgentDir = path.join(path.resolve(isolatedHome), ".equaxis", "agent");
    assert.equal(capturedEnvs[0].PI_CODING_AGENT_DIR, expectedAgentDir);
    assert.equal(
      capturedEnvs[0].EQUAXIS_AGENT_DIR,
      expectedAgentDir,
      "EQUAXIS_AGENT_DIR must override host env when piAgentHomeDir is configured"
    );
    assert.equal(
      capturedEnvs[0].EQUAXIS_HOME,
      path.resolve(isolatedHome),
      "EQUAXIS_HOME must override host env when piAgentHomeDir is configured"
    );
  } finally {
    await mgr.dispose();
    if (prevAgentDir === undefined) delete process.env.EQUAXIS_AGENT_DIR;
    else process.env.EQUAXIS_AGENT_DIR = prevAgentDir;
    if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
    if (prevEqHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqHome;
  }
});
