import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-hub-w3-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { encodeWorkspaceEvent } from "#protocol/workspace-events";
import { createWorktree } from "#sandbox/worktree";
import { createDaemonLifecycleOps } from "../src/hub-daemon/daemon-lifecycle.mjs";
import { createManagedEventBuffer } from "../src/hub-daemon/event-buffer.mjs";
import { createManagedSessionRegistry } from "../src/hub-daemon/managed-sessions.mjs";
import { createBackendTurnWatchdog, parseEquaxisStatusPayload } from "../src/hub-daemon/rpc-helpers.mjs";
import { prepareScheduleWorktree } from "../src/hub-daemon/schedule-loop.mjs";
import { createHubStorage } from "../src/hub-daemon/state-storage.mjs";
import { createWarmStandbyPool } from "../src/hub-daemon/warm-pool.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
  return dir;
}

function createFakeBackend(overrides = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const calls = [];
  let alive = false;
  let boundSessionId = overrides.sessionId ?? "";

  return {
    calls,
    getBoundSessionId: () => boundSessionId,
    pid: overrides.pid ?? null,
    isAlive: () => alive,
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onExit: (fn) => {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    },
    emitEvent: (ev) => {
      for (const fn of [...eventListeners]) fn(ev);
    },
    setSessionId: (sid) => {
      boundSessionId = sid;
      calls.push({ op: "setSessionId", sid });
    },
    setTraceContext: async (traceContext) => {
      calls.push({ op: "setTraceContext", traceContext });
      if (overrides.onSetTraceContext) return await overrides.onSetTraceContext(traceContext);
      return true;
    },
    start: async (opts) => {
      calls.push({ op: "start", opts });
      if (overrides.onStart) await overrides.onStart(opts);
      alive = true;
    },
    stop: async () => {
      calls.push({ op: "stop" });
      alive = false;
      if (overrides.onStop) await overrides.onStop();
    },
    setMode: async (mode) => {
      calls.push({ op: "setMode", mode });
      if (overrides.onSetMode) return await overrides.onSetMode(mode);
      return true;
    },
    setModel: async (provider, modelId) => {
      calls.push({ op: "setModel", provider, modelId });
      if (overrides.onSetModel) return await overrides.onSetModel(provider, modelId);
      return { provider, id: modelId };
    },
    setThinkingLevel: async (level) => {
      calls.push({ op: "setThinkingLevel", level });
      if (overrides.onSetThinkingLevel) return await overrides.onSetThinkingLevel(level);
      return level;
    },
    getPendingApprovals: () => []
  };
}

test("P0-4: managed-sessions canReuse 比对 env/unsetEnv/args 指纹，凭据/代理/离线变更触发重建，纯续连与动态权限模式仍复用", async (t) => {
  const cwd = makeTempDir(t, "eq-w3-env-fp-");
  const created = [];
  const registry = createManagedSessionRegistry({
    sessionBackendFactory: async (ctx) => {
      const b = createFakeBackend({ sessionId: ctx.sessionId });
      created.push(b);
      return b;
    },
    eventBuffer: createManagedEventBuffer(),
    runtimeState: { detachedSessions: [] },
    storage: { appendLog() {} },
    token: "tok-test",
    isSandboxed: () => false
  });
  t.after(() => registry.stopAllManagedSessions());

  // 1) 初次创建带凭据 + 自定义代理 + 工具参数
  const r1 = await registry.ensureManagedSession({
    sessionId: "s-fp",
    cwd,
    permissionMode: "default",
    env: {
      OPENAI_API_KEY: "sk-old-key",
      HTTP_PROXY: "http://127.0.0.1:7890",
      EQUAXIS_NETWORK_PROFILE: "online",
      EQUAXIS_DESKTOP_PERMISSION_MODE: "default"
    },
    args: ["--tools", "+grep"]
  });
  assert.equal(r1.created, true);
  assert.equal(created.length, 1);

  // 2) 相同指纹（即使动态 EQUAXIS_DESKTOP_PERMISSION_MODE 变化）应复用并热切模式
  const r2 = await registry.ensureManagedSession({
    sessionId: "s-fp",
    cwd,
    permissionMode: "acceptEdits",
    env: {
      OPENAI_API_KEY: "sk-old-key",
      HTTP_PROXY: "http://127.0.0.1:7890",
      EQUAXIS_NETWORK_PROFILE: "online",
      EQUAXIS_DESKTOP_PERMISSION_MODE: "acceptEdits"
    },
    args: ["--tools", "+grep"]
  });
  assert.equal(r2.reused, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].calls.some((c) => c.op === "setMode" && c.mode === "acceptEdits"), true);

  // 3) 纯续连（省略 env/unsetEnv/args）应复用
  const r3 = await registry.ensureManagedSession({ sessionId: "s-fp", cwd });
  assert.equal(r3.reused, true);
  assert.equal(created.length, 1);

  // 4) 凭据变更 -> 停旧建新
  const r4 = await registry.ensureManagedSession({
    sessionId: "s-fp",
    cwd,
    permissionMode: "acceptEdits",
    env: {
      OPENAI_API_KEY: "sk-new-key",
      HTTP_PROXY: "http://127.0.0.1:7890",
      EQUAXIS_NETWORK_PROFILE: "online"
    },
    args: ["--tools", "+grep"]
  });
  assert.equal(r4.reused, false);
  assert.equal(r4.created, true);
  assert.equal(created.length, 2);
  assert.equal(created[0].isAlive(), false);

  // 5) 代理切直连（unsetEnv 变化）-> 停旧建新
  const r5 = await registry.ensureManagedSession({
    sessionId: "s-fp",
    cwd,
    permissionMode: "acceptEdits",
    env: {
      OPENAI_API_KEY: "sk-new-key",
      EQUAXIS_NETWORK_PROFILE: "online"
    },
    unsetEnv: ["HTTP_PROXY", "HTTPS_PROXY"],
    args: ["--tools", "+grep"]
  });
  assert.equal(r5.reused, false);
  assert.equal(created.length, 3);
  assert.equal(created[1].isAlive(), false);

  // 6) 离线模式变化 -> 停旧建新
  const r6 = await registry.ensureManagedSession({
    sessionId: "s-fp",
    cwd,
    permissionMode: "acceptEdits",
    env: {
      OPENAI_API_KEY: "sk-new-key",
      EQUAXIS_NETWORK_PROFILE: "offline"
    },
    unsetEnv: ["HTTP_PROXY", "HTTPS_PROXY"],
    args: ["--tools", "+grep"]
  });
  assert.equal(r6.reused, false);
  assert.equal(created.length, 4);

  // 7) args 变化 -> 停旧建新
  const r7 = await registry.ensureManagedSession({
    sessionId: "s-fp",
    cwd,
    permissionMode: "acceptEdits",
    env: {
      OPENAI_API_KEY: "sk-new-key",
      EQUAXIS_NETWORK_PROFILE: "offline"
    },
    unsetEnv: ["HTTP_PROXY", "HTTPS_PROXY"],
    args: ["--tools", "-bash"]
  });
  assert.equal(r7.reused, false);
  assert.equal(created.length, 5);
});

test("P1-1: Warm Pool 认领失败立即停机防孤儿、自动补热固定 default、省略模式仍强制降级同步、并发 prewarm 不漏槽且传递真实 sessionId", async (t) => {
  const cwdA = makeTempDir(t, "eq-w3-warm-a-");
  const cwdB = makeTempDir(t, "eq-w3-warm-b-");
  const cwdC = makeTempDir(t, "eq-w3-warm-c-");

  // 1) 并发 prewarm 跨 3 个 cwd 时 while(warmingPromise) 串行化，绝不泄漏任何未回收的中间后端
  const poolBackends = [];
  const pool = createWarmStandbyPool({
    createBackend: (ctx) => {
      const b = createFakeBackend({
        sessionId: ctx.sessionId,
        onStart: async () => {
          await new Promise((r) => setTimeout(r, 25));
        }
      });
      b.warmCtx = ctx;
      poolBackends.push(b);
      return b;
    }
  });
  t.after(() => pool.dispose());

  await Promise.all([
    pool.prewarm({ cwd: cwdA, permissionMode: "default" }),
    pool.prewarm({ cwd: cwdB, permissionMode: "default" }),
    pool.prewarm({ cwd: cwdC, permissionMode: "default" })
  ]);
  const alivePoolBackends = poolBackends.filter((b) => b.isAlive());
  assert.equal(alivePoolBackends.length, 1, "并发 prewarm 后只能有且仅有 1 个存活槽位，不得泄漏孤儿进程");

  // 2) 自动补热必须固定用 "default"，不沿用上一会话的 "zen"
  await pool.prewarm({ cwd: cwdA, permissionMode: "default" });
  const beforeCount = poolBackends.length;
  const claimed = pool.claim({ sessionId: "real-s-zen", cwd: cwdA, permissionMode: "zen", autoRefill: true });
  assert.ok(claimed);
  assert.equal(claimed.sessionId, "real-s-zen");
  await new Promise((r) => setTimeout(r, 80));
  const refilled = poolBackends.slice(beforeCount);
  assert.ok(refilled.length >= 1, "认领后应触发自动补热");
  assert.equal(refilled.at(-1).warmCtx.permissionMode, "default", "自动补热必须固定使用 default 权限模式");

  // 3) Registry 集成：a) 槽位预热为 zen，调用方省略 permissionMode 时仍强制调用 setMode('default')；
  //    b) 认领后调用 setSessionId(realSessionId)；
  //    c) setModel 失败时必须立即 stop() 已认领槽位，防止孤儿进程泄漏
  let failSetModel = false;
  const regBackends = [];
  const registry = createManagedSessionRegistry({
    sessionBackendFactory: async (ctx) => {
      const b = createFakeBackend({
        sessionId: ctx.sessionId,
        onSetModel: async () => {
          if (failSetModel) throw new Error("model rejected");
        }
      });
      regBackends.push(b);
      return b;
    },
    eventBuffer: createManagedEventBuffer(),
    runtimeState: { detachedSessions: [] },
    storage: { appendLog() {} },
    token: "tok-warm",
    isSandboxed: () => false
  });
  t.after(() => registry.stopAllManagedSessions());

  // 3a) 槽位预热为 zen -> 调用方省略 permissionMode（解析为 default）-> 必须强制同步 setMode('default') + setSessionId
  await registry.prewarmSession({ cwd: cwdA, permissionMode: "zen" });
  const warmClaimed = await registry.ensureManagedSession({ sessionId: "sess-default-implicit", cwd: cwdA });
  assert.equal(warmClaimed.warmHit, true);
  assert.equal(warmClaimed.session.permissionMode, "default");
  assert.equal(regBackends[0].getBoundSessionId(), "sess-default-implicit");
  assert.equal(
    regBackends[0].calls.some((c) => c.op === "setMode" && c.mode === "default"),
    true,
    "省略 permissionMode 认领非 default 槽位时必须强制同步 setMode('default')"
  );

  // 3b) 认领后 setModel 抛错 -> 必须立即 stop() 槽位进程
  await new Promise((r) => setTimeout(r, 40));
  await registry.prewarmSession({ cwd: cwdB, permissionMode: "default" });
  const failingSlotBackend = regBackends.at(-1);
  assert.equal(failingSlotBackend.isAlive(), true);
  failSetModel = true;
  await assert.rejects(
    () =>
      registry.ensureManagedSession({
        sessionId: "sess-warm-fail-model",
        cwd: cwdB,
        model: { provider: "openai", modelId: "bad-model" }
      }),
    /model rejected/
  );
  assert.equal(failingSlotBackend.isAlive(), false, "认领后 setModel 失败必须立即 stop() 槽位防孤儿进程");
  assert.equal(failingSlotBackend.calls.some((c) => c.op === "stop"), true);
});

test("P1-2 + P2-3: Watchdog onTtftStall 在 await abort() 后检查中止代际防复活，parseEquaxisStatusPayload 支持 notification.dispatch", async () => {
  // 1) P2-3: notification.dispatch 路由
  const encodedNotice = encodeWorkspaceEvent({
    kind: "notification.dispatch",
    title: "Build Finished",
    body: "All 42 checks passed."
  });
  const parsed = parseEquaxisStatusPayload("equaxis.event", encodedNotice);
  assert.deepEqual(parsed, {
    kind: "notification_dispatch",
    title: "Build Finished",
    body: "All 42 checks passed."
  });

  // 2) P1-2: onTtftStall 在 await sendRpc(abort) 期间发生用户中止（epoch 推进 / endTurn），绝不调用 retryPrompt 复活任务
  let abortEpoch = 0;
  let retryCount = 0;
  const emitted = [];
  let resolveAbortRpc;
  const abortStarted = new Promise((resolve) => {
    resolveAbortRpc = resolve;
  });
  let finishAbortRpc;

  const watchdog = createBackendTurnWatchdog({
    sessionId: "sess-wd-abort",
    startOpts: { ttftTimeoutMs: 25, streamIdleTimeoutMs: 200 },
    sendRpc: async (cmd) => {
      if (cmd.type === "abort") {
        resolveAbortRpc();
        await new Promise((r) => {
          finishAbortRpc = r;
        });
      }
      return { success: true };
    },
    emit: (ev) => emitted.push(ev),
    hasRetried: () => false,
    markRetried: () => {},
    hasTurnTools: () => false,
    getLastPromptParams: () => ({ message: "do not resurrect" }),
    retryPrompt: async () => {
      retryCount += 1;
    },
    onForceIdle: () => {},
    getAbortEpoch: () => abortEpoch
  });

  watchdog.startTurn();
  await abortStarted;
  // 模拟用户在 await abort 期间点 Stop：推进 abortEpoch 并结束回合
  abortEpoch += 1;
  watchdog.markAborted();
  finishAbortRpc();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(retryCount, 0, "已中止回合绝不得被 onTtftStall 复活重发");
  assert.equal(
    emitted.some((e) => e.type === "system_notice" && /自动重试/.test(e.message)),
    false
  );
});

test("P0-16: persistentWorktree 第 2 轮复用已有 worktree 且目录缺失但分支存在时重挂已有分支", async (t) => {
  const repo = makeTempDir(t, "eq-w3-pwt-");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["init"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["add", "."], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });

  const task = {
    id: "nightly-audit",
    cwd: repo,
    isolatedWorktree: true,
    persistentWorktree: true
  };

  // 第 1 轮创建持久 worktree 与分支
  const round1 = await prepareScheduleWorktree(task, { linkDependencies: false });
  assert.equal(round1.branch, "schedule-persistent-nightly-audit");
  assert.equal(fs.existsSync(round1.cwd), true);
  fs.writeFileSync(path.join(round1.cwd, "round1.txt"), "state-1\n", "utf8");
  execFileSync("git", ["add", "round1.txt"], { cwd: round1.cwd, windowsHide: true });
  execFileSync("git", ["commit", "-m", "round 1"], { cwd: round1.cwd, windowsHide: true });

  // 第 2 轮复用已有 worktree，不再因 git worktree add -b 报错，且保留第 1 轮成果
  const round2 = await prepareScheduleWorktree(task, { linkDependencies: false });
  assert.equal(round2.cwd, round1.cwd);
  assert.equal(round2.branch, round1.branch);
  assert.equal(fs.readFileSync(path.join(round2.cwd, "round1.txt"), "utf8"), "state-1\n");

  // 第 3 轮模拟 worktree 目录被清但分支仍在：应 prune 并重挂已有分支而非 -b 冲突
  fs.rmSync(round2.cwd, { recursive: true, force: true });
  const round3 = await createWorktree(repo, round1.branch, {
    branch: round1.branch,
    reuseExisting: true,
    linkDependencies: false
  });
  assert.equal(round3, round1.cwd);
  assert.equal(fs.readFileSync(path.join(round3, "round1.txt"), "utf8").trim(), "state-1");
});

test("P2-1: EventBuffer 同 ID 会话重启产生新事件时复位 part.exited = false，避免优先被全局淘汰", () => {
  const buf = createManagedEventBuffer(4, () => "", { maxTotalEntries: 6 });

  // 会话 A 退出（exited = true），随后重启产生 2 条新事件（应复位 exited = false）
  buf.push({ sessionId: "sess-a", type: "session_exit", status: "exited" });
  buf.push({ sessionId: "sess-a", type: "status", isRunning: true });
  buf.push({ sessionId: "sess-a", type: "text_delta", delta: "restarted-alive" });

  // 会话 B 退出（保持 exited = true）
  buf.push({ sessionId: "sess-b", type: "text_delta", delta: "old-b" });
  buf.push({ sessionId: "sess-b", type: "session_exit", status: "exited" });

  // 会话 C 推入 3 条事件触发全局 maxTotalEntries=6 溢出淘汰：应优先淘汰已退出的 sess-b，保留已重启活跃的 sess-a
  buf.push({ sessionId: "sess-c", type: "text_delta", delta: "c1" });
  buf.push({ sessionId: "sess-c", type: "text_delta", delta: "c2" });
  buf.push({ sessionId: "sess-c", type: "text_delta", delta: "c3" });

  const qA = buf.query({ sessionId: "sess-a", since: 0 });
  const qB = buf.query({ sessionId: "sess-b", since: 0 });
  assert.equal(
    qA.events.some((e) => e.type === "text_delta" && e.delta === "restarted-alive"),
    true,
    "重启后的活跃会话 sess-a 新事件不应被当作 exited 分区优先淘汰"
  );
  assert.equal(
    qB.events.some((e) => e.type === "text_delta" && e.delta === "old-b"),
    false,
    "真正处于 exited 状态的 sess-b 应优先被全局溢出淘汰"
  );
});

test("P2-3: handoffLockToCurrentProcess 读空锁文件 fail-closed 不跳过校验，启动超时强杀后清理 hub.pid 与 hub.state.json", async (t) => {
  const stateDir = makeTempDir(t, "eq-w3-lock-");
  const files = {
    tokenFile: path.join(stateDir, "hub.token"),
    logFile: path.join(stateDir, "hub.log"),
    lockFile: path.join(stateDir, "hub.lock"),
    pidFile: path.join(stateDir, "hub.pid"),
    stateFile: path.join(stateDir, "hub.state.json")
  };
  const storage = createHubStorage({
    stateDir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    maxLogBytes: 64 * 1024,
    maxLogFiles: 2
  });

  // 1) 空/损坏锁文件不得绕过归属校验直接覆写
  fs.writeFileSync(files.lockFile, "", "utf8");
  assert.throws(
    () => storage.handoffLockToCurrentProcess("expected-launch-tok", "daemon-tok-1", 31234),
    (err) => err?.code === "EALREADYRUNNING"
  );
  assert.equal(fs.readFileSync(files.lockFile, "utf8"), "", "拒绝覆写后锁文件必须原封不动");

  // 正确归属时交接成功
  fs.writeFileSync(
    files.lockFile,
    JSON.stringify({ pid: process.pid, lockToken: "expected-launch-tok" }),
    "utf8"
  );
  storage.handoffLockToCurrentProcess("expected-launch-tok", "daemon-tok-1", 31234);
  assert.equal(JSON.parse(fs.readFileSync(files.lockFile, "utf8")).lockToken, "daemon-tok-1");
  storage.releaseLock("daemon-tok-1");

  // 2) 启动超时强杀后清理残留 hub.pid 与 hub.state.json
  const fakeDaemonScript = path.join(stateDir, "hang-daemon.mjs");
  fs.writeFileSync(
    fakeDaemonScript,
    `import fs from "node:fs";
import path from "node:path";
const idx = process.argv.indexOf("--state-dir");
const dir = process.argv[idx + 1];
fs.writeFileSync(path.join(dir, "hub.pid"), String(process.pid) + "\\n", "utf8");
fs.writeFileSync(path.join(dir, "hub.state.json"), JSON.stringify({ pid: process.pid, status: "starting", port: 0 }), "utf8");
setInterval(() => {}, 1000);
`,
    "utf8"
  );

  const lifecycle = createDaemonLifecycleOps({
    stateDir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    version: "0.0.0-test",
    maxLogBytes: 64 * 1024,
    maxLogFiles: 2,
    allowNonLoopback: false,
    containerBridge: false,
    allowPortFallback: false,
    daemonEntry: fakeDaemonScript,
    spawnImpl: spawn,
    storage,
    getOwnedServer: () => null,
    startControlPlane: async () => {
      throw new Error("unused");
    }
  });

  await assert.rejects(
    () => lifecycle.startDetached({ startTimeoutMs: 300 }),
    (err) => err?.code === "ESTARTTIMEOUT"
  );
  assert.equal(fs.existsSync(files.pidFile), false, "启动超时强杀后必须清理 hub.pid");
  assert.equal(fs.existsSync(files.stateFile), false, "启动超时强杀后必须清理 hub.state.json");
  assert.equal(fs.existsSync(files.lockFile), false, "启动超时强杀后必须释放 hub.lock");
});

test("P2-4: scripts/equaxis.mjs 单传 --model 不强注默认 --provider，且 --continue/-c/--resume/-r/--session 不覆盖历史模型", (t) => {
  const workDir = makeTempDir(t, "eq-w3-cli-model-");
  const homeDir = path.join(workDir, "home");
  const piDir = path.join(workDir, ".pi");
  fs.mkdirSync(piDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "openai",
      defaultModel: "gpt-5",
      defaultThinkingLevel: "high"
    }),
    "utf8"
  );

  const probeEntry = path.join(workDir, "probe-pi-entry.mjs");
  fs.writeFileSync(probeEntry, `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`, "utf8");

  const runCli = (extraArgs) => {
    const out = execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "equaxis.mjs"), "--no-banner", "--mode", "json", ...extraArgs],
      {
        cwd: workDir,
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          EQUAXIS_HOME: path.join(homeDir, ".equaxis"),
          EQUAXIS_PI_ENTRY: probeEntry
        },
        encoding: "utf8",
        windowsHide: true
      }
    );
    return JSON.parse(out);
  };

  // 1) 未传模型与续会标志 -> 正常注入默认 provider/model/thinking
  const normalArgs = runCli([]);
  assert.ok(normalArgs.includes("--provider") && normalArgs[normalArgs.indexOf("--provider") + 1] === "openai");
  assert.ok(normalArgs.includes("--model") && normalArgs[normalArgs.indexOf("--model") + 1] === "gpt-5");
  assert.ok(normalArgs.includes("--thinking") && normalArgs[normalArgs.indexOf("--thinking") + 1] === "high");

  // 2) 单传 --model 时不强行注入默认 --provider
  const modelOnlyArgs = runCli(["--model", "anthropic/claude-sonnet-4-6"]);
  assert.equal(modelOnlyArgs.includes("--provider"), false, "单传 --model 时不得强行注入默认 --provider");
  assert.equal(modelOnlyArgs.filter((a) => a === "--model").length, 1);

  // 3) 续会标志 (--continue, -c, --resume, -r, --session) 均不得注入默认模型或思考深度覆盖历史会话
  for (const resumeArgs of [["--continue"], ["-c"], ["--resume"], ["-r"], ["--session", "hist.jsonl"]]) {
    const forwarded = runCli(resumeArgs);
    assert.equal(
      forwarded.includes("--provider"),
      false,
      `${resumeArgs.join(" ")} 不得注入默认 --provider`
    );
    assert.equal(
      forwarded.includes("--model"),
      false,
      `${resumeArgs.join(" ")} 不得注入默认 --model`
    );
    assert.equal(
      forwarded.includes("--thinking"),
      false,
      `${resumeArgs.join(" ")} 不得注入默认 --thinking`
    );
  }
});

test("P1-2: 常驻 Pi RPC 逐轮同步 traceContext、warmPool.claim 热认领同步，以及 TelemetryHub + equaxis-trace 真实双轮落盘验证", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { createDefaultPiRpcSessionBackend } = await import("../src/hub-daemon/pi-rpc-backend.mjs");
  const { registerHarnessCommands } = await import("../src/harness/session-state.mjs");
  const { createExtensionRuntimeServices, resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");

  const traceA = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
  const spanP1 = "1111111111111111";
  const traceB = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
  const spanP2 = "2222222222222222";
  const warmTrace = "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3";
  const warmSpan = "3333333333333333";

  // 1) PiRpcBackend 常驻进程连续两轮发送：每轮 prompt 前发送 /equaxis-trace context，不污染实际 prompt 报文
  const tmpDir = makeTempDir(t, "eq-trace-prop-");
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");
  fs.writeFileSync(fakeCli, "// fake\n", "utf8");
  const sentPrompts = [];
  let getCommandsCount = 0;

  const backend = createDefaultPiRpcSessionBackend({
    cliPath: fakeCli,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 777777;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.writable = true;
      child.stdin.write = (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const cmd = JSON.parse(trimmed);
          const emitStdout = (obj) =>
            queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify(obj)}\n`));
          if (cmd.type === "get_state") {
            emitStdout({ id: cmd.id, type: "response", command: "get_state", success: true, data: {} });
          } else if (cmd.type === "get_commands") {
            getCommandsCount += 1;
            emitStdout({
              id: cmd.id,
              type: "response",
              command: "get_commands",
              success: true,
              data: { commands: [{ name: "equaxis-trace", source: "extension" }, { name: "mode", source: "extension" }] }
            });
          } else if (cmd.type === "prompt") {
            sentPrompts.push(cmd);
            if (cmd.message.startsWith("/equaxis-trace ")) {
              emitStdout({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "handled" }
              });
            } else {
              emitStdout({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "started" }
              });
              queueMicrotask(() => {
                child.stdout.emit("data", `${JSON.stringify({ type: "agent_start" })}\n`);
                child.stdout.emit("data", `${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
                child.stdout.emit("data", `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
              });
            }
          }
        }
        return true;
      };
      child.stdin.end = () => {};
      child.stdin.destroy = () => {};
      child.kill = () => {
        child.exitCode = 0;
        queueMicrotask(() => child.emit("exit", 0, null));
        return true;
      };
      return child;
    }
  });
  t.after(() => backend.stop());

  await backend.start({
    cwd: tmpDir,
    sessionId: "sess-trace-prop",
    traceContext: { traceId: traceA, parentSpanId: spanP1 }
  });

  // 首轮上下文与启动环境变量一致，不重复下发冗余同步
  await backend.prompt({
    message: "第一轮请求",
    traceContext: { traceId: traceA, parentSpanId: spanP1 }
  });
  await new Promise((r) => setTimeout(r, 25));

  // 第二轮切换到新 traceId / parentSpanId，同一常驻进程必须热同步 /equaxis-trace context，且相同 key 后不重复发
  await backend.prompt({
    message: "第二轮请求",
    traceContext: { traceId: traceB, parentSpanId: spanP2 }
  });
  await new Promise((r) => setTimeout(r, 25));
  await backend.prompt({
    message: "第三轮复用同上下文",
    traceContext: { traceId: traceB, parentSpanId: spanP2 }
  });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(getCommandsCount, 1, "get_commands 探测结果应缓存，不每轮重复探测");
  const syncCmds = sentPrompts.filter((p) => p.message.startsWith("/equaxis-trace context"));
  assert.deepEqual(
    syncCmds.map((c) => c.message),
    [`/equaxis-trace context ${traceB} ${spanP2}`]
  );
  const userPrompts = sentPrompts.filter((p) => !p.message.startsWith("/equaxis-trace "));
  assert.deepEqual(
    userPrompts.map((p) => ({ type: p.type, message: p.message, hasTraceContext: "traceContext" in p })),
    [
      { type: "prompt", message: "第一轮请求", hasTraceContext: false },
      { type: "prompt", message: "第二轮请求", hasTraceContext: false },
      { type: "prompt", message: "第三轮复用同上下文", hasTraceContext: false }
    ]
  );

  // 2) warmPool.claim 命中预热会话时，managed-sessions 必须立即把认领方 reqTrace 同步给预热后端
  const warmCwd = makeTempDir(t, "eq-warm-trace-");
  const warmBackends = [];
  const registry = createManagedSessionRegistry({
    sessionBackendFactory: async (ctx) => {
      const b = createFakeBackend({ sessionId: ctx.sessionId || "warm-slot" });
      warmBackends.push(b);
      return b;
    },
    eventBuffer: createManagedEventBuffer(),
    runtimeState: { detachedSessions: [] },
    storage: { appendLog() {} },
    token: "tok-warm-trace",
    isSandboxed: () => false
  });
  t.after(() => registry.stopAllManagedSessions());

  const warmed = await registry.prewarmSession({ cwd: warmCwd, permissionMode: "default" });
  assert.equal(warmed, true);
  assert.equal(warmBackends.length, 1);

  await registry.ensureManagedSession({
    sessionId: "claimed-sess-1",
    cwd: warmCwd,
    permissionMode: "default",
    traceContext: { traceId: warmTrace, parentSpanId: warmSpan }
  });
  const syncCall = warmBackends[0].calls.find((c) => c.op === "setTraceContext");
  assert.deepEqual(syncCall?.traceContext, { traceId: warmTrace, parentSpanId: warmSpan });

  // 3) 真实 TelemetryHub + registerHarnessCommands(/equaxis-trace context) 双轮 JSONL 落盘与 env 继承验证
  const rtWorkspace = makeTempDir(t, "eq-rt-trace-sync-");
  fs.mkdirSync(path.join(rtWorkspace, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(rtWorkspace, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );
  const prevEnvTrace = process.env.EQUAXIS_TRACE_ID;
  const prevEnvParent = process.env.EQUAXIS_PARENT_SPAN_ID;
  t.after(async () => {
    if (prevEnvTrace === undefined) delete process.env.EQUAXIS_TRACE_ID;
    else process.env.EQUAXIS_TRACE_ID = prevEnvTrace;
    if (prevEnvParent === undefined) delete process.env.EQUAXIS_PARENT_SPAN_ID;
    else process.env.EQUAXIS_PARENT_SPAN_ID = prevEnvParent;
    await resetTelemetryHubs();
  });

  const svc = createExtensionRuntimeServices({
    cwd: rtWorkspace,
    extensionId: "reliability",
    persist: true
  });
  svc.configure(rtWorkspace);
  const cmds = new Map();
  const cmdNotices = [];
  registerHarnessCommands(
    { registerCommand: (name, def) => cmds.set(name, def) },
    {
      getState: () => ({ mode: "enforce", mission: {} }),
      getConfig: () => svc.config,
      getTraceFile: () => svc.paths.telemetryFile,
      getTelemetry: () => svc.telemetry,
      getWorkspace: () => rtWorkspace,
      saveState: () => {},
      trace: svc.trace.record,
      updateStatus: () => {}
    }
  );
  const cmdCtx = {
    cwd: rtWorkspace,
    sessionManager: { getSessionId: () => "sess-live-sync" },
    ui: { notify: (m) => cmdNotices.push(m) }
  };

  await cmds.get("equaxis-trace").handler(`context ${traceA} ${spanP1}`, cmdCtx);
  assert.equal(process.env.EQUAXIS_TRACE_ID, traceA);
  assert.equal(process.env.EQUAXIS_PARENT_SPAN_ID, spanP1);
  const span1 = svc.telemetry.startSpan({ name: "turn 1" });
  span1.end();
  svc.trace.record(cmdCtx, "turn_end", { kind: "llm", spanId: span1.spanId, turnIndex: 1 });

  await cmds.get("equaxis-trace").handler(`context ${traceB} ${spanP2}`, cmdCtx);
  assert.equal(process.env.EQUAXIS_TRACE_ID, traceB);
  assert.equal(process.env.EQUAXIS_PARENT_SPAN_ID, spanP2);
  const span2 = svc.telemetry.startSpan({ name: "turn 2" });
  span2.end();
  svc.trace.record(cmdCtx, "turn_end", { kind: "llm", spanId: span2.spanId, turnIndex: 2 });

  assert.equal(cmdNotices.length, 0, "内部 context 同步指令不得弹出桌面 UI notify");
  const lines = fs
    .readFileSync(svc.paths.telemetryFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].traceId, traceA);
  assert.equal(lines[0].parentSpanId, spanP1);
  assert.equal(lines[1].traceId, traceB);
  assert.equal(lines[1].parentSpanId, spanP2);
});

test("R6: RPC 命令探测失败可恢复、校验 source=extension 与 disposition=handled、/tmp 路径不跳过且多条排队按 FIFO 保序不串台", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { createDefaultPiRpcSessionBackend } = await import("../src/hub-daemon/pi-rpc-backend.mjs");
  const { syncTraceContextViaRpc, isLeadingSlashCommand } = await import("../src/hub-daemon/rpc-helpers.mjs");

  assert.equal(isLeadingSlashCommand("/help"), true);
  assert.equal(isLeadingSlashCommand("/equaxis-trace context abc"), true);
  assert.equal(isLeadingSlashCommand("/tmp/report.txt"), false);
  assert.equal(isLeadingSlashCommand("/etc/hosts check"), false);

  // 1) syncTraceContextViaRpc: 超时不固化否定缓存；prompt 模板不误判；disposition=started 不确认成功
  let cmdStep = 0;
  let promptDisp = "started";
  const calls = [];
  const fakeSendRpc = async (payload) => {
    calls.push(payload);
    if (payload.type === "get_commands") {
      cmdStep += 1;
      if (cmdStep === 1) return null; // 首次超时
      if (cmdStep === 2) {
        return {
          success: true,
          data: { commands: [{ name: "equaxis-trace", source: "prompt" }] }
        };
      }
      return {
        success: true,
        data: { commands: [{ name: "equaxis-trace", source: "extension" }] }
      };
    }
    return { success: true, data: { disposition: promptDisp } };
  };

  const t1 = "10101010101010101010101010101010";
  const s1 = "0101010101010101";
  const probeTimeout = await syncTraceContextViaRpc({
    sendRpc: fakeSendRpc,
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: null,
    syncedTraceKey: ""
  });
  assert.equal(probeTimeout.synced, false);
  assert.equal(probeTimeout.supportsTraceCommand, null, "探测超时不得永久缓存不支持");

  const promptTemplateOnly = await syncTraceContextViaRpc({
    sendRpc: fakeSendRpc,
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: probeTimeout.supportsTraceCommand,
    syncedTraceKey: probeTimeout.traceKey
  });
  assert.equal(promptTemplateOnly.synced, false);
  assert.equal(promptTemplateOnly.supportsTraceCommand, false, "source=prompt 模板不得误判为扩展命令");

  // 重置再探测到 source=extension，但 disposition=started 仍不得误判同步成功
  // 先确认缺少 source 字段也不能误判为 extension
  const noSourceCmdResp = await syncTraceContextViaRpc({
    sendRpc: async (p) => (p.type === "get_commands" ? { success: true, data: { commands: [{ name: "equaxis-trace" }] } } : { success: true, data: { disposition: "handled" } }),
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: null,
    syncedTraceKey: ""
  });
  assert.equal(noSourceCmdResp.synced, false);
  assert.equal(noSourceCmdResp.supportsTraceCommand, false, "缺少 source 字段的命令不得误判为扩展命令");

  const arraySourceCmdResp = await syncTraceContextViaRpc({
    sendRpc: async (p) => (p.type === "get_commands" ? { success: true, data: { commands: [{ name: "equaxis-trace", source: ["extension"] }] } } : { success: true, data: { disposition: "handled" } }),
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: null,
    syncedTraceKey: ""
  });
  assert.equal(arraySourceCmdResp.synced, false);
  assert.equal(arraySourceCmdResp.supportsTraceCommand, false, "数组类型 source=['extension'] 不得借 String() 强转误通过");

  const missingDispResp = await syncTraceContextViaRpc({
    sendRpc: async (p) => (p.type === "get_commands" ? { success: true, data: { commands: [{ name: "equaxis-trace", source: "extension" }] } } : { success: true, data: {} }),
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: null,
    syncedTraceKey: ""
  });
  assert.equal(missingDispResp.synced, false, "缺失 disposition 字段时不得误判为 handled");

  const startedOnly = await syncTraceContextViaRpc({
    sendRpc: fakeSendRpc,
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: null,
    syncedTraceKey: ""
  });
  assert.equal(startedOnly.synced, false, "disposition=started 时不得认为命令已 handled 生效");
  assert.equal(startedOnly.traceKey, "");

  promptDisp = "handled";
  const handledOk = await syncTraceContextViaRpc({
    sendRpc: fakeSendRpc,
    traceContext: { traceId: t1, parentSpanId: s1 },
    supportsTraceCommand: startedOnly.supportsTraceCommand,
    syncedTraceKey: startedOnly.traceKey
  });
  assert.equal(handledOk.synced, true);
  assert.equal(handledOk.traceKey, `${t1}:${s1}`);

  // 2) PiRpcBackend: 空闲 /tmp/ 路径立即同步、无 traceContext 不继承残留、运行中多条排队 FIFO 消费
  const tmpDir = makeTempDir(t, "eq-trace-r6-");
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");
  fs.writeFileSync(fakeCli, "// fake\n", "utf8");
  const prompts = [];
  let activeChild = null;
  let holdInitialTurn = false;

  const backend = createDefaultPiRpcSessionBackend({
    cliPath: fakeCli,
    spawnImpl: () => {
      const child = new EventEmitter();
      activeChild = child;
      child.pid = 888888;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.writable = true;
      child.stdin.write = (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const cmd = JSON.parse(trimmed);
          const emitStdout = (obj) =>
            queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify(obj)}\n`));
          if (cmd.type === "get_state") {
            emitStdout({ id: cmd.id, type: "response", command: "get_state", success: true, data: {} });
          } else if (cmd.type === "get_commands") {
            emitStdout({
              id: cmd.id,
              type: "response",
              command: "get_commands",
              success: true,
              data: { commands: [{ name: "equaxis-trace", source: "extension" }] }
            });
          } else if (cmd.type === "prompt") {
            prompts.push(cmd.message);
            if (cmd.message.startsWith("/equaxis-trace ")) {
              emitStdout({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
            } else if (holdInitialTurn) {
              if (cmd.streamingBehavior) {
                emitStdout({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "queued" } });
              } else {
                emitStdout({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
                queueMicrotask(() => {
                  child.stdout.emit("data", `${JSON.stringify({ type: "agent_start" })}\n`);
                  child.stdout.emit("data", `${JSON.stringify({ type: "message_start", message: { role: "user" } })}\n`);
                });
              }
            } else {
              emitStdout({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
              queueMicrotask(() => {
                child.stdout.emit("data", `${JSON.stringify({ type: "agent_start" })}\n`);
                child.stdout.emit("data", `${JSON.stringify({ type: "message_start", message: { role: "user" } })}\n`);
                child.stdout.emit("data", `${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
                child.stdout.emit("data", `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
              });
            }
          }
        }
        return true;
      };
      child.stdin.end = () => {};
      child.stdin.destroy = () => {};
      child.kill = () => {
        child.exitCode = 0;
        queueMicrotask(() => child.emit("exit", 0, null));
        return true;
      };
      return child;
    }
  });
  t.after(() => backend.stop());

  const tP1 = "aaaa1111aaaa1111aaaa1111aaaa1111";
  const tP2 = "bbbb2222bbbb2222bbbb2222bbbb2222";
  const tP3 = "cccc3333cccc3333cccc3333cccc3333";
  const tP4 = "dddd4444dddd4444dddd4444dddd4444";

  await backend.start({ cwd: tmpDir, sessionId: "sess-r6", traceContext: { traceId: tP1, parentSpanId: "1111111111111111" } });

  // 空闲发 /tmp/ 开头的普通路径文本：必须立即同步 P4（不得当作 /command 推迟）
  await backend.prompt({
    message: "/tmp/check.log read it",
    traceContext: { traceId: tP4, parentSpanId: "4444444444444444" }
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(
    prompts.slice(0, 2),
    [`/equaxis-trace context ${tP4} 4444444444444444`, "/tmp/check.log read it"],
    "/tmp/ 路径请求在空闲时必须先于消息同步上下文"
  );

  // 随后发送不带 traceContext 的普通请求：因为此前同步过 tP4，必须先发 /equaxis-trace clear 清理残留
  const countBeforeUnscoped = prompts.length;
  await backend.prompt({ message: "plain message without trace" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(
    prompts.slice(countBeforeUnscoped),
    ["/equaxis-trace clear", "plain message without trace"],
    "外部 trace 之后紧接无 trace 请求必须先发 /equaxis-trace clear"
  );

  // 再发送第二条无 traceContext 请求：已经 clear 过，不得重复发 /equaxis-trace clear
  const countBeforeSecondUnscoped = prompts.length;
  await backend.prompt({ message: "second plain message" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(prompts.slice(countBeforeSecondUnscoped), ["second plain message"]);

  // 运行中先后排队两条 followUp（P2、P3）与一条无 trace 默认 steer：
  // 必须发出 /equaxis-trace queue <behavior> <msgHash> <traceId|none>，绝不能在排队阶段发 /equaxis-trace context 覆写首轮 P1
  const { computeTraceMsgHash } = await import("../src/hub-daemon/rpc-helpers.mjs");
  holdInitialTurn = true;
  await backend.prompt({ message: "active turn", traceContext: { traceId: tP1, parentSpanId: "1111111111111111" } });
  await new Promise((r) => setTimeout(r, 20));
  const countDuringActive = prompts.length;
  await backend.prompt({
    message: "queued turn 1",
    streamingBehavior: "followUp",
    traceContext: { traceId: tP2, parentSpanId: "2222222222222222" }
  });
  await backend.prompt({
    message: "queued turn 2",
    streamingBehavior: "followUp",
    traceContext: { traceId: tP3, parentSpanId: "3333333333333333" }
  });
  await backend.prompt({
    message: "urgent steer without trace"
  });
  assert.equal(
    prompts.slice(countDuringActive).some((m) => m.startsWith("/equaxis-trace context")),
    false,
    "排队阶段不得提前发 /equaxis-trace context 覆写正在执行的首轮上下文"
  );
  assert.deepEqual(prompts.slice(countDuringActive), [
    `/equaxis-trace queue followUp ${computeTraceMsgHash("queued turn 1")} ${tP2} 2222222222222222`,
    "queued turn 1",
    `/equaxis-trace queue followUp ${computeTraceMsgHash("queued turn 2")} ${tP3} 3333333333333333`,
    "queued turn 2",
    `/equaxis-trace queue steer ${computeTraceMsgHash("urgent steer without trace")} none`,
    "urgent steer without trace"
  ]);

  // 运行中 abort 触发 clearQueue 时通知远端清理未消费队列
  await backend.abort();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prompts.includes("/equaxis-trace clear-queue"), true);

  activeChild.stdout.emit("data", `${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
  activeChild.stdout.emit("data", `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`);
});

test("Step 3 P1-A: 真实 Pi 1.8.0 runAgentLoop + reliabilityHarness 验证 steer 抢占 > followUp 与工具续跑零串台", async (t) => {
  const { runAgentLoop } = await import("@earendil-works/pi-agent-core");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { openProjectTelemetryReadOnly } = await import("#observability");
  const { getWorkspaceTelemetryHub, resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
  const { createRpcTraceCoordinator } = await import("../src/hub-daemon/rpc-helpers.mjs");

  const isolated = withIsolatedHome(t, "eq-step3-loop-");
  const workspace = path.join(isolated.root, "ws");
  const homeDir = isolated.homeDir;
  fs.mkdirSync(workspace, { recursive: true });

  const prevCwd = process.cwd();
  const prevTraceId = process.env.EQUAXIS_TRACE_ID;
  const prevParentSpanId = process.env.EQUAXIS_PARENT_SPAN_ID;
  process.chdir(workspace);
  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevTraceId === undefined) delete process.env.EQUAXIS_TRACE_ID;
    else process.env.EQUAXIS_TRACE_ID = prevTraceId;
    if (prevParentSpanId === undefined) delete process.env.EQUAXIS_PARENT_SPAN_ID;
    else process.env.EQUAXIS_PARENT_SPAN_ID = prevParentSpanId;
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const harness = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
  assert.ok(harness, "应成功加载 reliability-harness.ts");

  const mockCtx = {
    cwd: workspace,
    hasUI: false,
    model: { provider: "openai", id: "gpt-test" },
    sessionManager: {
      getSessionId: () => "sess-real-loop-p1a",
      getBranch: () => [],
      getEntries: () => []
    },
    ui: { notify() {}, setStatus() {} }
  };

  for (const h of harness.handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, mockCtx);
  }

  const traceCmdDef = harness.commands.get("equaxis-trace");
  assert.ok(traceCmdDef?.handler, "harness 必须注册 equaxis-trace 命令");

  const traceA = "aaaa1111aaaa1111aaaa1111aaaa1111";
  const spanA = "1111111111111111";
  const traceB = "bbbb2222bbbb2222bbbb2222bbbb2222";
  const spanB = "2222222222222222";

  const steeringQueue = [];
  const followUpQueue = [];
  const traceCtl = createRpcTraceCoordinator({
    getIsAlive: () => true,
    sendRpc: async (payload) => {
      if (payload.type === "get_commands") {
        return { success: true, data: { commands: [{ name: "equaxis-trace", source: "extension" }] } };
      }
      if (payload.type === "prompt" && String(payload.message ?? "").startsWith("/equaxis-trace ")) {
        const argStr = payload.message.slice("/equaxis-trace ".length);
        await traceCmdDef.handler(argStr, mockCtx);
        return { success: true, data: { disposition: "handled" } };
      }
      return { success: true, data: { disposition: "started" } };
    }
  });

  // 首轮启动前先绑定 traceA
  await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "msg A"
  });
  for (const h of harness.handlers.get("agent_start") ?? []) await h({}, mockCtx);

  let turnSeq = -1;
  let queuesEnqueued = false;
  let llmStep = 0;
  const userOrder = [];
  const toolInputEcho = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };

  const emitHarness = async (ev) => {
    if (ev.type === "agent_start") {
      return;
    }
    if (ev.type === "turn_start") {
      turnSeq += 1;
      for (const h of harness.handlers.get("turn_start") ?? []) {
        await h({ turnIndex: turnSeq }, mockCtx);
      }
      return;
    }
    if (ev.type === "message_start") {
      if (ev.message?.role === "user") {
        userOrder.push(ev.message.content);
        traceCtl.onUserMessageStart();
      }
      for (const h of harness.handlers.get("message_start") ?? []) {
        await h({ message: ev.message }, mockCtx);
      }
      return;
    }
    if (ev.type === "tool_execution_start") {
      for (const h of harness.handlers.get("tool_call") ?? []) {
        await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.args }, mockCtx);
      }
      for (const h of harness.handlers.get("tool_execution_start") ?? []) {
        await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args }, mockCtx);
      }
      return;
    }
    if (ev.type === "tool_execution_end") {
      for (const h of harness.handlers.get("tool_result") ?? []) {
        await h({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          input: ev.args,
          content: ev.result?.content ?? [],
          isError: Boolean(ev.isError)
        }, mockCtx);
      }
      return;
    }
    if (ev.type === "turn_end") {
      for (const h of harness.handlers.get("turn_end") ?? []) {
        await h({ turnIndex: turnSeq, message: ev.message, toolResults: ev.toolResults }, mockCtx);
      }
      return;
    }
    if (ev.type === "agent_end") {
      for (const h of harness.handlers.get("agent_end") ?? []) {
        await h({ messages: ev.messages }, mockCtx);
      }
      for (const h of harness.handlers.get("agent_settled") ?? []) {
        await h({ aborted: false }, mockCtx);
      }
    }
  };

  const makeAssistantMsg = (content, stopReason) => ({
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason,
    timestamp: Date.now()
  });

  const streamFn = () => {
    const stream = createAssistantMessageEventStream();
    llmStep += 1;
    let msg;
    if (llmStep === 1) {
      msg = makeAssistantMsg([{ type: "toolCall", id: "tc-1", name: "echo_step", arguments: { label: "step0" } }], "toolUse");
    } else if (llmStep === 2) {
      msg = makeAssistantMsg([{ type: "toolCall", id: "tc-2", name: "echo_step", arguments: { label: "step1" } }], "toolUse");
    } else {
      msg = makeAssistantMsg([{ type: "text", text: `done-${llmStep}` }], "stop");
    }
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...msg, content: [] } });
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    });
    return stream;
  };

  const echoTool = {
    name: "echo_step",
    label: "echo_step",
    description: "echo step",
    parameters: toolInputEcho,
    async execute(_id, params) {
      // 在首轮工具执行期间先入队 followUp C（无 trace），再入队 steer B（traceB）
      if (params.label === "step0" && !queuesEnqueued) {
        queuesEnqueued = true;
        await traceCtl.preparePrompt({
          isRunning: true,
          isSlashCmd: false,
          explicitTrace: null,
          message: "followup C",
          streamingBehavior: "followUp"
        });
        followUpQueue.push({ role: "user", content: "followup C", timestamp: Date.now() });

        await traceCtl.preparePrompt({
          isRunning: true,
          isSlashCmd: false,
          explicitTrace: { traceId: traceB, parentSpanId: spanB },
          message: "steer B"
        });
        steeringQueue.push({ role: "user", content: "steer B", timestamp: Date.now() });
      }
      return { content: [{ type: "text", text: `ok:${params.label}` }], details: {} };
    }
  };

  await runAgentLoop(
    [{ role: "user", content: "msg A", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [echoTool] },
    {
      model: { id: "gpt-test", api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      convertToLlm: (msgs) => msgs.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
      getSteeringMessages: async () => steeringQueue.splice(0, steeringQueue.length),
      getFollowUpMessages: async () => followUpQueue.splice(0, followUpQueue.length)
    },
    emitHarness,
    undefined,
    streamFn
  );

  for (const h of harness.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, mockCtx);

  assert.deepEqual(userOrder, ["msg A", "steer B", "followup C"], "steer 必须抢占 followUp 优先被 Pi 1.8.0 循环消费");

  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  assert.equal(ro.exists, true);
  const byTurn = new Map();
  for (const ev of ro.events) {
    if (typeof ev.data?.turnIndex === "number") {
      if (!byTurn.has(ev.data.turnIndex)) byTurn.set(ev.data.turnIndex, []);
      byTurn.get(ev.data.turnIndex).push(ev);
    }
  }
  const t0Events = [...(byTurn.get(0) ?? []), ...ro.events.filter((e) => e.data?.toolCallId === "tc-1")];
  const t1Events = [...(byTurn.get(1) ?? []), ...ro.events.filter((e) => e.data?.toolCallId === "tc-2")];
  const t2Events = byTurn.get(2) ?? [];
  const t3Events = byTurn.get(3) ?? [];

  assert.ok(t0Events.length >= 2 && t0Events.every((e) => e.traceId === traceA), "Turn 0（含工具调用）必须全程绑定 traceA");
  assert.ok(t1Events.length >= 2 && t1Events.every((e) => e.traceId === traceB), "Turn 1（steer 抢占含工具调用）必须全程绑定 traceB");
  assert.ok(t2Events.length >= 2 && t2Events.every((e) => e.traceId === traceB), "Turn 2（Turn 1 工具结果续跑）必须延续 traceB 且不得误耗 followUp 队列");

  const traceC = t3Events.find((e) => e.event === "turn_start")?.traceId;
  assert.ok(traceC && traceC !== traceA && traceC !== traceB, `Turn 3 followUp(无外部 trace)必须分配全新独立 traceId, 实际: ${traceC}`);
  assert.ok(t3Events.length >= 2 && t3Events.every((e) => e.traceId === traceC), "Turn 3 followUp 全程所有事件必须共享同一全新 traceC");

  // 验证真实关闭的 Turn / Tool Span 也 100% 绑定到各自正确的 Trace（无延迟漂移与父子错乱）
  const hub = getWorkspaceTelemetryHub(workspace);
  const spans = hub?.getRecentSpans?.(20) ?? [];
  const turn0Span = spans.find((s) => s.name === "turn 0");
  const turn1Span = spans.find((s) => s.name === "turn 1");
  const turn2Span = spans.find((s) => s.name === "turn 2");
  const turn3Span = spans.find((s) => s.name === "turn 3");
  const tool0Span = spans.find((s) => s.attributes?.toolCallId === "tc-1");
  const tool1Span = spans.find((s) => s.attributes?.toolCallId === "tc-2");
  assert.equal(turn0Span?.traceId, traceA);
  assert.equal(tool0Span?.traceId, traceA);
  assert.equal(tool0Span?.parentSpanId, turn0Span?.spanId);
  assert.equal(turn1Span?.traceId, traceB);
  assert.equal(tool1Span?.traceId, traceB);
  assert.equal(tool1Span?.parentSpanId, turn1Span?.spanId);
  assert.equal(turn2Span?.traceId, traceB);
  // 在真实 Pi 1.8.0 排队消费结束并回到空闲态后，紧接第 2 次 runAgentLoop 验证“重新请求 A 不沿用 C”
  await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "msg A again"
  });
  for (const h of harness.handlers.get("agent_start") ?? []) await h({}, mockCtx);
  llmStep = 10;
  await runAgentLoop(
    [{ role: "user", content: "msg A again", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [] },
    {
      model: { id: "gpt-test", api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      convertToLlm: (msgs) => msgs.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
      getSteeringMessages: async () => [],
      getFollowUpMessages: async () => []
    },
    emitHarness,
    undefined,
    streamFn
  );
  for (const h of harness.handlers.get("session_shutdown") ?? []) await h({ reason: "quit-after-2" }, mockCtx);
  const ro2 = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  const t4Evs = ro2.events.filter((e) => e.data?.turnIndex === 4);
  assert.ok(t4Evs.length >= 2 && t4Evs.every((e) => e.traceId === traceA), "排队结束回空闲重新请求 A 时必须重同步 traceA，绝不沿用 C");
  const spansAfter2 = hub?.getRecentSpans?.(30) ?? [];
  const turn4Span = spansAfter2.find((s) => s.name === "turn 4");
  assert.equal(turn4Span?.traceId, traceA);
  assert.equal(turn4Span?.parentSpanId, spanA, "排队结束回空闲重新请求 A 时必须恢复 A 的父 Span");
});

test("Step 3 P1-A-2: 无初始 Trace 排队 B 后回空闲无 Trace 请求必须 clear 并防止继承 B 父 Span，且空文本入队精确消费", async (t) => {
  const { runAgentLoop } = await import("@earendil-works/pi-agent-core");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { openProjectTelemetryReadOnly } = await import("#observability");
  const { getWorkspaceTelemetryHub, resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
  const { createRpcTraceCoordinator, computeTraceMsgHash } = await import("../src/hub-daemon/rpc-helpers.mjs");
  const { createTurnTraceRouter } = await import("../src/harness/trace-router.mjs");

  const isolated = withIsolatedHome(t, "eq-step3-clear-");
  const workspace = path.join(isolated.root, "ws");
  const homeDir = isolated.homeDir;
  fs.mkdirSync(workspace, { recursive: true });
  const prevCwd = process.cwd();
  const prevTraceId = process.env.EQUAXIS_TRACE_ID;
  const prevParentSpanId = process.env.EQUAXIS_PARENT_SPAN_ID;
  process.chdir(workspace);
  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevTraceId === undefined) delete process.env.EQUAXIS_TRACE_ID;
    else process.env.EQUAXIS_TRACE_ID = prevTraceId;
    if (prevParentSpanId === undefined) delete process.env.EQUAXIS_PARENT_SPAN_ID;
    else process.env.EQUAXIS_PARENT_SPAN_ID = prevParentSpanId;
  });

  // 1) 验证空文本/纯图片输入通过 computeTraceMsgHash("") 可被 trace-router 精确消费而不滞留队列
  const router = createTurnTraceRouter();
  const traceEmpty = "eeee5555eeee5555eeee5555eeee5555";
  router.enqueue("steer", { msgHash: computeTraceMsgHash(""), traceId: traceEmpty });
  assert.equal(router.hasPendingRoutes(), true);
  const matchedEmpty = router.consumeForUserText("");
  assert.equal(matchedEmpty?.traceId, traceEmpty);
  assert.equal(router.hasPendingRoutes(), false, "空文本（纯图片消息）排队后必须精准消费零滞留");

  // 2) 验证无初始 Trace -> 运行中 steer B -> 空闲紧接无外部 Trace 请求（必须发 /equaxis-trace clear，新轮不继承 B 的 traceId/parentSpanId）
  const loaded = await discoverAndLoadExtensions([path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")], workspace, path.join(repoRoot, ".pi", "agent"));
  const harness = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
  const mockCtx = {
    cwd: workspace,
    hasUI: false,
    model: { provider: "openai", id: "gpt-test" },
    sessionManager: { getSessionId: () => "sess-clear-2", getBranch: () => [], getEntries: () => [] },
    ui: { notify() {}, setStatus() {} }
  };
  for (const h of harness.handlers.get("session_start") ?? []) await h({ reason: "startup" }, mockCtx);
  const traceCmdDef = harness.commands.get("equaxis-trace");

  const traceB = "bbbb9999bbbb9999bbbb9999bbbb9999";
  const spanB = "9999999999999999";
  const sentCmds = [];
  const traceCtl = createRpcTraceCoordinator({
    getIsAlive: () => true,
    sendRpc: async (payload) => {
      if (payload.type === "get_commands") return { success: true, data: { commands: [{ name: "equaxis-trace", source: "extension" }] } };
      if (payload.type === "prompt" && String(payload.message ?? "").startsWith("/equaxis-trace ")) {
        sentCmds.push(payload.message);
        await traceCmdDef.handler(payload.message.slice("/equaxis-trace ".length), mockCtx);
        return { success: true, data: { disposition: "handled" } };
      }
      return { success: true, data: { disposition: "started" } };
    }
  });

  // 模拟进程冷启动本身带有旧初始上下文为空，Turn 0 无显式 trace；运行中 steer 切到 B
  traceCtl.resetOnStart(null);
  await traceCtl.preparePrompt({ isRunning: false, isSlashCmd: false, explicitTrace: null, message: "idle no trace 0" });
  for (const h of harness.handlers.get("agent_start") ?? []) await h({}, mockCtx);

  let turnSeq = -1;
  let steered = false;
  const steerQ = [];
  const emitHarness = async (ev) => {
    if (ev.type === "turn_start") {
      turnSeq += 1;
      for (const h of harness.handlers.get("turn_start") ?? []) await h({ turnIndex: turnSeq }, mockCtx);
    } else if (ev.type === "message_start") {
      if (ev.message?.role === "user") traceCtl.onUserMessageStart();
      for (const h of harness.handlers.get("message_start") ?? []) await h({ message: ev.message }, mockCtx);
    } else if (ev.type === "tool_execution_start") {
      for (const h of harness.handlers.get("tool_call") ?? []) await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.args }, mockCtx);
      for (const h of harness.handlers.get("tool_execution_start") ?? []) await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args }, mockCtx);
    } else if (ev.type === "tool_execution_end") {
      for (const h of harness.handlers.get("tool_result") ?? []) await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.args, content: ev.result?.content ?? [], isError: false }, mockCtx);
    } else if (ev.type === "turn_end") {
      for (const h of harness.handlers.get("turn_end") ?? []) await h({ turnIndex: turnSeq, message: ev.message, toolResults: ev.toolResults }, mockCtx);
    } else if (ev.type === "agent_end") {
      for (const h of harness.handlers.get("agent_end") ?? []) await h({ messages: ev.messages }, mockCtx);
      for (const h of harness.handlers.get("agent_settled") ?? []) await h({ aborted: false }, mockCtx);
    }
  };
  const makeMsg = (content, stopReason) => ({
    role: "assistant", content, api: "openai-responses", provider: "openai", model: "gpt-test",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: Date.now()
  });
  let step = 0;
  const streamFn = () => {
    const s = createAssistantMessageEventStream();
    step += 1;
    const m = step === 1
      ? makeMsg([{ type: "toolCall", id: "t-c", name: "echo_c", arguments: {} }], "toolUse")
      : makeMsg([{ type: "text", text: "done" }], "stop");
    queueMicrotask(() => { s.push({ type: "start", partial: { ...m, content: [] } }); s.push({ type: "done", reason: m.stopReason, message: m }); s.end(m); });
    return s;
  };
  const echoTool = {
    name: "echo_c", label: "echo_c", description: "echo", parameters: { type: "object", properties: {} },
    async execute() {
      if (!steered) {
        steered = true;
        await traceCtl.preparePrompt({ isRunning: true, isSlashCmd: false, explicitTrace: { traceId: traceB, parentSpanId: spanB }, message: "steer B" });
        steerQ.push({ role: "user", content: "steer B", timestamp: Date.now() });
      }
      return { content: [{ type: "text", text: "ok" }], details: {} };
    }
  };

  await runAgentLoop(
    [{ role: "user", content: "idle no trace 0", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [echoTool] },
    {
      model: { id: "gpt-test", api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      convertToLlm: (msgs) => msgs.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
      getSteeringMessages: async () => steerQ.splice(0, steerQ.length),
      getFollowUpMessages: async () => []
    },
    emitHarness, undefined, streamFn
  );

  // 空闲发下一轮仍不传 explicitTrace：必须发 /equaxis-trace clear！
  step = 10;
  await traceCtl.preparePrompt({ isRunning: false, isSlashCmd: false, explicitTrace: null, message: "idle no trace 2" });
  assert.equal(sentCmds.includes("/equaxis-trace clear"), true, "无初始 Trace 经过排队 B 后，下轮空闲无 Trace 必须发送 /equaxis-trace clear");
  for (const h of harness.handlers.get("agent_start") ?? []) await h({}, mockCtx);
  await runAgentLoop(
    [{ role: "user", content: "idle no trace 2", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [] },
    {
      model: { id: "gpt-test", api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      convertToLlm: (msgs) => msgs.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
      getSteeringMessages: async () => [],
      getFollowUpMessages: async () => []
    },
    emitHarness, undefined, streamFn
  );
  for (const h of harness.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, mockCtx);

  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  const t1Evs = ro.events.filter((e) => e.data?.turnIndex === 1);
  const t2Evs = ro.events.filter((e) => e.data?.turnIndex === 2);
  assert.ok(t1Evs.length >= 2 && t1Evs.every((e) => e.traceId === traceB));
  assert.ok(t2Evs.length >= 2 && t2Evs.every((e) => e.traceId && e.traceId !== traceB), "空闲下一轮绝不能沿用前一轮排队的 traceB");
  const spans = getWorkspaceTelemetryHub(workspace)?.getRecentSpans?.(20) ?? [];
  const turn2Span = spans.find((s) => s.name === "turn 2");
  assert.ok(turn2Span && turn2Span.traceId !== traceB);
  assert.equal(turn2Span.parentSpanId ?? "", "", "空闲下一轮无外部 Trace 绝不能继承 B 的 parentSpanId");
});

test("Step 3 F07: /equaxis-trace queue B 远端入队成功但 RPC 回执超时返回 false 后，回切空闲 Trace A 必须强制 clear-queue 并重同步 A（含 drop 超时恢复）", async (t) => {
  const { runAgentLoop } = await import("@earendil-works/pi-agent-core");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { openProjectTelemetryReadOnly } = await import("#observability");
  const { getWorkspaceTelemetryHub, resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
  const { createRpcTraceCoordinator } = await import("../src/hub-daemon/rpc-helpers.mjs");

  const isolated = withIsolatedHome(t, "eq-step3-f07-");
  const workspace = path.join(isolated.root, "ws");
  const homeDir = isolated.homeDir;
  fs.mkdirSync(workspace, { recursive: true });

  const prevCwd = process.cwd();
  const prevTraceId = process.env.EQUAXIS_TRACE_ID;
  const prevParentSpanId = process.env.EQUAXIS_PARENT_SPAN_ID;
  process.chdir(workspace);
  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevTraceId === undefined) delete process.env.EQUAXIS_TRACE_ID;
    else process.env.EQUAXIS_TRACE_ID = prevTraceId;
    if (prevParentSpanId === undefined) delete process.env.EQUAXIS_PARENT_SPAN_ID;
    else process.env.EQUAXIS_PARENT_SPAN_ID = prevParentSpanId;
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const harness = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
  assert.ok(harness, "应成功加载 reliability-harness.ts");

  const mockCtx = {
    cwd: workspace,
    hasUI: false,
    model: { provider: "openai", id: "gpt-test" },
    sessionManager: {
      getSessionId: () => "sess-f07-ack-timeout",
      getBranch: () => [],
      getEntries: () => []
    },
    ui: { notify() {}, setStatus() {} }
  };
  for (const h of harness.handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, mockCtx);
  }
  const traceCmdDef = harness.commands.get("equaxis-trace");
  assert.ok(traceCmdDef?.handler, "harness 必须注册 equaxis-trace 命令");

  const traceA = "aaaa7777aaaa7777aaaa7777aaaa7777";
  const spanA = "7777777777777771";
  const traceB = "bbbb8888bbbb8888bbbb8888bbbb8888";
  const spanB = "8888888888888882";

  const sentCmds = [];
  let failQueueAck = true;
  let failClearQueueOnce = false;
  let failContextOnce = false;
  let failDropAck = false;
  let resolveDropDone = null;

  const traceCtl = createRpcTraceCoordinator({
    getIsAlive: () => true,
    sendRpc: async (payload) => {
      if (payload.type === "get_commands") {
        return { success: true, data: { commands: [{ name: "equaxis-trace", source: "extension" }] } };
      }
      if (payload.type === "prompt" && String(payload.message ?? "").startsWith("/equaxis-trace ")) {
        const msg = String(payload.message);
        sentCmds.push(msg);
        if (msg.startsWith("/equaxis-trace clear-queue") && failClearQueueOnce) {
          failClearQueueOnce = false;
          return { success: false, error: "clear-queue timeout" };
        }
        if (msg.startsWith("/equaxis-trace context ") && failContextOnce) {
          failContextOnce = false;
          return { success: false, error: "context timeout" };
        }
        // 即使 RPC 回执超时丢包，Harness 侧依然已真实收到并执行该斜杠命令
        await traceCmdDef.handler(msg.slice("/equaxis-trace ".length), mockCtx);
        if (msg.startsWith("/equaxis-trace queue ") && failQueueAck) {
          return null;
        }
        if (msg.startsWith("/equaxis-trace drop ") && failDropAck) {
          resolveDropDone?.();
          return null;
        }
        if (msg.startsWith("/equaxis-trace drop ")) {
          resolveDropDone?.();
        }
        return { success: true, data: { disposition: "handled" } };
      }
      return { success: true, data: { disposition: "started" } };
    }
  });

  // 1) 首轮绑定 traceA 后在运行中排队 B，模拟 Harness 入队成功但 RPC 回执超时返回 false
  const prepA0 = await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "idle A0"
  });
  assert.equal(prepA0.countedInitialUser, true);
  assert.ok(sentCmds.some((c) => c === `/equaxis-trace context ${traceA} ${spanA}`));
  for (const h of harness.handlers.get("agent_start") ?? []) await h({}, mockCtx);

  let turnSeq = -1;
  let steered = false;
  let prepB = null;
  const steerQ = [];
  const emitHarness = async (ev) => {
    if (ev.type === "turn_start") {
      turnSeq += 1;
      for (const h of harness.handlers.get("turn_start") ?? []) await h({ turnIndex: turnSeq }, mockCtx);
    } else if (ev.type === "message_start") {
      if (ev.message?.role === "user") traceCtl.onUserMessageStart();
      for (const h of harness.handlers.get("message_start") ?? []) await h({ message: ev.message }, mockCtx);
    } else if (ev.type === "tool_execution_start") {
      for (const h of harness.handlers.get("tool_call") ?? []) await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.args }, mockCtx);
      for (const h of harness.handlers.get("tool_execution_start") ?? []) await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args }, mockCtx);
    } else if (ev.type === "tool_execution_end") {
      for (const h of harness.handlers.get("tool_result") ?? []) await h({ toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.args, content: ev.result?.content ?? [], isError: false }, mockCtx);
    } else if (ev.type === "turn_end") {
      for (const h of harness.handlers.get("turn_end") ?? []) await h({ turnIndex: turnSeq, message: ev.message, toolResults: ev.toolResults }, mockCtx);
    } else if (ev.type === "agent_end") {
      for (const h of harness.handlers.get("agent_end") ?? []) await h({ messages: ev.messages }, mockCtx);
      for (const h of harness.handlers.get("agent_settled") ?? []) await h({ aborted: false }, mockCtx);
    }
  };
  const makeMsg = (content, stopReason) => ({
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now()
  });
  let step = 0;
  const streamFn = () => {
    const s = createAssistantMessageEventStream();
    step += 1;
    const m = step === 1
      ? makeMsg([{ type: "toolCall", id: "t-f07", name: "echo_f07", arguments: {} }], "toolUse")
      : makeMsg([{ type: "text", text: "done" }], "stop");
    queueMicrotask(() => {
      s.push({ type: "start", partial: { ...m, content: [] } });
      s.push({ type: "done", reason: m.stopReason, message: m });
      s.end(m);
    });
    return s;
  };
  const echoTool = {
    name: "echo_f07",
    label: "echo_f07",
    description: "echo",
    parameters: { type: "object", properties: {} },
    async execute() {
      if (!steered) {
        steered = true;
        prepB = await traceCtl.preparePrompt({
          isRunning: true,
          isSlashCmd: false,
          explicitTrace: { traceId: traceB, parentSpanId: spanB },
          message: "steer B"
        });
        steerQ.push({ role: "user", content: "steer B", timestamp: Date.now() });
      }
      return { content: [{ type: "text", text: "ok" }], details: {} };
    }
  };

  await runAgentLoop(
    [{ role: "user", content: "idle A0", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [echoTool] },
    {
      model: { id: "gpt-test", api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      convertToLlm: (msgs) => msgs.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
      getSteeringMessages: async () => steerQ.splice(0, steerQ.length),
      getFollowUpMessages: async () => []
    },
    emitHarness,
    undefined,
    streamFn
  );

  // 回执超时时 prepB.remoteQueued 为 null，但 Harness 侧真实消费了 B
  assert.equal(prepB?.remoteQueued, null);

  // 2) 回切空闲 Trace A：必须发送 /equaxis-trace clear-queue 并强制重新同步 Trace A（不得命中过期 syncedTraceKey(A)）
  sentCmds.length = 0;
  await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "idle A2"
  });
  assert.equal(
    sentCmds.includes("/equaxis-trace clear-queue"),
    true,
    "queue B 回执超时后回切空闲 Trace A 必须强制发送 /equaxis-trace clear-queue"
  );
  assert.equal(
    sentCmds.includes(`/equaxis-trace context ${traceA} ${spanA}`),
    true,
    "queue B 回执超时后回切空闲 Trace A 必须重同步 A，不得命中过期缓存"
  );

  step = 10;
  for (const h of harness.handlers.get("agent_start") ?? []) await h({}, mockCtx);
  await runAgentLoop(
    [{ role: "user", content: "idle A2", timestamp: Date.now() }],
    { systemPrompt: "test", messages: [], tools: [] },
    {
      model: { id: "gpt-test", api: "openai-responses", provider: "openai", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 },
      convertToLlm: (msgs) => msgs.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
      getSteeringMessages: async () => [],
      getFollowUpMessages: async () => []
    },
    emitHarness,
    undefined,
    streamFn
  );

  // 3) 负向恢复校验：clear-queue 与 context 首轮均失败时，不得清零 remoteQueueUncertain 与 remoteTraceDirty；下轮空闲仍须补发
  sentCmds.length = 0;
  failQueueAck = true;
  await traceCtl.preparePrompt({
    isRunning: true,
    isSlashCmd: false,
    explicitTrace: { traceId: traceB, parentSpanId: spanB },
    message: "unconsumed B"
  });
  sentCmds.length = 0;
  failClearQueueOnce = true;
  failContextOnce = true;
  await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "idle A3 retry-needed"
  });
  assert.deepEqual(sentCmds, [
    "/equaxis-trace clear-queue",
    `/equaxis-trace context ${traceA} ${spanA}`
  ]);

  sentCmds.length = 0;
  await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "idle A4 recovered"
  });
  assert.deepEqual(
    sentCmds,
    [
      "/equaxis-trace clear-queue",
      `/equaxis-trace context ${traceA} ${spanA}`
    ],
    "clear-queue 与 context 失败后不得误清脏状态，下次空闲必须继续清队列并重同步 A"
  );

  // 4) dropRemote 回执超时同样必须保持 remoteQueueUncertain 与 remoteTraceDirty
  failQueueAck = false;
  failDropAck = true;
  const prepDrop = await traceCtl.preparePrompt({
    isRunning: true,
    isSlashCmd: false,
    explicitTrace: { traceId: traceB, parentSpanId: spanB },
    message: "drop timeout B"
  });
  assert.ok(prepDrop.remoteQueued, "queue 成功时应返回 remoteQueued");
  const dropDone = new Promise((resolve) => {
    resolveDropDone = resolve;
  });
  traceCtl.rollbackPromptStart(prepDrop);
  await dropDone;

  sentCmds.length = 0;
  await traceCtl.preparePrompt({
    isRunning: false,
    isSlashCmd: false,
    explicitTrace: { traceId: traceA, parentSpanId: spanA },
    message: "idle A5 after drop timeout"
  });
  assert.deepEqual(
    sentCmds,
    [
      "/equaxis-trace clear-queue",
      `/equaxis-trace context ${traceA} ${spanA}`
    ],
    "dropRemote 回执超时后下轮空闲必须清队列并重同步 Trace A"
  );

  for (const h of harness.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, mockCtx);

  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "project-global", homeDir });
  const t0Evs = ro.events.filter((e) => e.data?.turnIndex === 0);
  const t1Evs = ro.events.filter((e) => e.data?.turnIndex === 1);
  const t2Evs = ro.events.filter((e) => e.data?.turnIndex === 2);
  assert.ok(t0Evs.length >= 2 && t0Evs.every((e) => e.traceId === traceA));
  assert.ok(t1Evs.length >= 2 && t1Evs.every((e) => e.traceId === traceB), "尽管 queue 回执超时，Harness 消费 B 后 Turn 1 仍应归属 B");
  assert.ok(t2Evs.length >= 2 && t2Evs.every((e) => e.traceId === traceA), "回切空闲 Trace A 后 Turn 2 必须重新归属 A 而非滞留 B");
  const spans = getWorkspaceTelemetryHub(workspace)?.getRecentSpans?.(20) ?? [];
  const turn2Span = spans.find((s) => s.name === "turn 2");
  assert.ok(turn2Span && turn2Span.traceId === traceA);
  assert.equal(turn2Span.parentSpanId, spanA, "回切空闲 Trace A 后 Turn 2 Span 必须重新继承 spanA");
});

test("Wave2 regressions: warm-pool sync/async create failure clears warming state, prewarmSession validates inputs, notification_dispatch forwards, and backend exposes setSessionId", async (t) => {
  const { applyEquaxisStatusEvent } = await import("../src/hub-daemon/rpc-helpers.mjs");
  const { createDefaultPiRpcSessionBackend } = await import("../src/hub-daemon/pi-rpc-backend.mjs");

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eq-wave2-hub-"));
  let pool = null;
  let reg = null;
  let backend = null;
  t.after(async () => {
    if (backend) await backend.stop().catch(() => { /* catch-ok: 测试收尾忽略已退出子进程 */ });
    if (reg) await reg.stopAllManagedSessions().catch(() => { /* catch-ok: 测试收尾忽略已清理会话 */ });
    if (pool) await pool.dispose().catch(() => { /* catch-ok: 测试收尾忽略已释放热池 */ });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1) warm-pool: both synchronous throw and async rejection in createBackend must clear warming state
  let mode = "sync-throw";
  pool = createWarmStandbyPool({
    createBackend: (ctx) => {
      if (mode === "sync-throw") throw new Error("sync boom");
      if (mode === "async-reject") return Promise.reject(new Error("async boom"));
      return createFakeBackend({ sessionId: ctx.sessionId });
    }
  });

  assert.equal(await pool.prewarm({ cwd }), false);
  assert.equal(pool.status().warming, false);
  assert.equal(pool.status().cwd, null);

  mode = "async-reject";
  assert.equal(await pool.prewarm({ cwd }), false);
  assert.equal(pool.status().warming, false);
  assert.equal(pool.status().cwd, null);

  mode = "ok";
  assert.equal(await pool.prewarm({ cwd }), true);
  assert.equal(pool.status().ready, true);

  // 2) prewarmSession validates cwd, executionEnv, and permissionMode (while preserving zen)
  reg = createManagedSessionRegistry({
    sessionBackendFactory: async (ctx) => createFakeBackend({ sessionId: ctx.sessionId }),
    eventBuffer: createManagedEventBuffer(),
    runtimeState: { detachedSessions: [] },
    storage: { appendLog() {} },
    token: "tok-validate",
    isSandboxed: () => false
  });

  await assert.rejects(() => reg.prewarmSession({ cwd: "" }), (err) => err?.statusCode === 400);
  await assert.rejects(() => reg.prewarmSession({ cwd, executionEnv: "invalid-env" }), (err) => err?.statusCode === 400);
  await assert.rejects(() => reg.prewarmSession({ cwd, permissionMode: "bogus" }), (err) => err?.statusCode === 400);
  await assert.rejects(
    () => reg.prewarmSession({ cwd, permissionMode: "bypass" }),
    (err) => err?.statusCode === 403 && err?.code === "EFORBIDDENMODE"
  );
  assert.equal(await reg.prewarmSession({ cwd, permissionMode: "zen" }), true);

  // 3) applyEquaxisStatusEvent forwards notification_dispatch
  const forwarded = [];
  applyEquaxisStatusEvent({
    statusKey: "equaxis.event",
    statusText: encodeWorkspaceEvent({ kind: "notification.dispatch", title: "Hi", body: "Ready" }),
    stagedStructuredApprovals: [],
    pendingApprovalDialogs: new Map(),
    sessionApprovalRules: [],
    sessionId: "sess-notif",
    syncWatchdogHold() {},
    emit: (ev) => forwarded.push(ev)
  });
  assert.deepEqual(forwarded, [{ sessionId: "sess-notif", type: "notification_dispatch", title: "Hi", body: "Ready" }]);

  // 4) createDefaultPiRpcSessionBackend exposes mutable setSessionId(nextId)
  const fakeCli = path.join(cwd, "fake-cli.mjs");
  fs.writeFileSync(
    fakeCli,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { isRunning: false } }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );
  backend = createDefaultPiRpcSessionBackend({ cliPath: fakeCli });
  assert.equal(typeof backend.setSessionId, "function");
  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({ cwd, sessionId: "warm-orig" });
  backend.setSessionId("claimed-real-42");
  await backend.prompt("ping");
  assert.ok(events.some((ev) => ev.sessionId === "claimed-real-42"), "events after setSessionId must carry new sessionId");
  assert.equal(events.some((ev) => ev.sessionId === "warm-orig"), false);
});

test("RUN-01: createDefaultPiRpcSessionBackend abort 不重复发射 status:false 且屏蔽迟到 agent_settled 避免吞并下轮回复", async (t) => {
  const { createDefaultPiRpcSessionBackend } = await import("../src/hub-daemon/pi-rpc-backend.mjs");
  const cwd = makeTempDir(t, "equaxis-abort-race-");
  const fakeCli = path.join(cwd, "fake-abort-race.mjs");
  fs.writeFileSync(
    fakeCli,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let promptCount = 0;
let pendingAbortId = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { isStreaming: false } }) + "\\n");
  } else if (msg.type === "prompt") {
    promptCount += 1;
    const seq = promptCount;
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    if (seq === 1) {
      // Scenario A: agent_settled arrives BEFORE abort RPC response
      process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "turn1-chunk" } }) + "\\n");
    } else if (seq === 2) {
      // Scenario B: delayed turn1 settle arrives while turn2 runs; turn2 must still complete cleanly
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "TURN2_OK" } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      }, 40);
    } else if (seq === 3) {
      process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "turn3-chunk" } }) + "\\n");
    } else if (seq === 4) {
      // Emit delayed turn3 agent_settled BEFORE turn4 agent_start!
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: true }) + "\\n");
      }, 10);
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "TURN4_OK" } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      }, 50);
    }
  } else if (msg.type === "abort") {
    pendingAbortId = msg.id;
    if (promptCount === 1) {
      // Emit agent_settled BEFORE abort response -> backend must NOT emit a duplicate status:false
      process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: true }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: pendingAbortId, type: "response", command: "abort", success: true, data: {} }) + "\\n");
      }, 20);
    } else {
      // Respond to abort immediately, leaving agent_settled delayed until after next prompt!
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "abort", success: true, data: {} }) + "\\n");
    }
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});
rl.on("close", () => process.exit(0));
    `.trim(),
    "utf8"
  );

  const backend = createDefaultPiRpcSessionBackend({ cliPath: fakeCli });
  try {
    await backend.start({ cwd, sessionId: "abort-race-s1" });

    // Case A: agent_settled before abort response -> exactly ONE status:false
    let idleCountA = 0;
    const unsubA = backend.onEvent((ev) => {
      if (ev.type === "status" && ev.isRunning === false) idleCountA += 1;
    });
    await backend.prompt({ message: "turn1" });
    await new Promise((r) => setTimeout(r, 30));
    await backend.abort();
    await new Promise((r) => setTimeout(r, 40));
    unsubA();
    assert.equal(idleCountA, 1, "agent_settled 已发出 status:false 时，abort() 不得重复发射第二次 status:false");

    // Follow-up turn2 completes cleanly
    let turn2Text = "";
    const turn2Done = new Promise((resolve) => {
      const u = backend.onEvent((ev) => {
        if (ev.type === "text_delta") turn2Text += ev.delta;
        if (ev.type === "status" && ev.isRunning === false) { u(); resolve(); }
      });
    });
    await backend.prompt({ message: "turn2" });
    await turn2Done;
    assert.equal(turn2Text, "TURN2_OK");

    // Case B: abort responds immediately, turn3 agent_settled arrives AFTER turn4 prompt starts -> turn4 must NOT be prematurely closed
    await backend.prompt({ message: "turn3" });
    await new Promise((r) => setTimeout(r, 30));
    await backend.abort();
    let turn4Text = "";
    const turn4Done = new Promise((resolve) => {
      const u = backend.onEvent((ev) => {
        if (ev.type === "text_delta") turn4Text += ev.delta;
        if (ev.type === "status" && ev.isRunning === false) { u(); resolve(); }
      });
    });
    await backend.prompt({ message: "turn4" });
    await turn4Done;
    assert.equal(turn4Text, "TURN4_OK", "turn3 迟到的 agent_settled 不得提前终止 turn4");
  } finally {
    await backend.stop().catch(() => {});
  }

  // Case C (RUN-02): abort 超时强杀顽固子进程时，必须仍发射一次 status:false 解锁调用方
  const hungCli = path.join(cwd, "fake-hung-abort.mjs");
  fs.writeFileSync(
    hungCli,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { isStreaming: false } }) + "\\n");
  else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
  } else if (msg.type !== "abort") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});`,
    "utf8"
  );
  const hungBackend = createDefaultPiRpcSessionBackend({ cliPath: hungCli, abortTimeoutMs: 250 });
  try {
    let hungIdle = 0;
    hungBackend.onEvent((ev) => {
      if (ev.type === "status" && ev.isRunning === false) hungIdle += 1;
    });
    await hungBackend.start({ cwd, sessionId: "abort-hung-s1" });
    await hungBackend.prompt({ message: "hang" });
    await hungBackend.abort();
    assert.equal(hungIdle, 1, "abort 超时强杀顽固子进程后必须发射 1 次 status:false 解锁 UI");
  } finally {
    await hungBackend.stop().catch(() => {});
  }
});

test("Swarm HTTP 控制面同时允许 GET 与 POST 调用 /swarms/worktree/diff 和 /swarms/worktree/conflicts（不误返 405）", async (t) => {
  const { createHubDaemonManager } = await import("../src/hub-daemon.mjs");
  const stateDir = makeTempDir(t, "equaxis-swarm-route-http-");
  const manager = createHubDaemonManager({ stateDir, port: 0 });
  const started = await manager.startForeground({ handleSignals: false });
  try {
    const token = manager.readToken();
    for (const pathname of ["/swarms/worktree/diff", "/swarms/worktree/conflicts"]) {
      const res = await fetch(`http://127.0.0.1:${started.port}${pathname}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Equaxis-Token": token
        },
        body: JSON.stringify({ projectRoot: stateDir, swarmId: "missing", name: "ghost" })
      });
      assert.notEqual(res.status, 405, `POST ${pathname} 不应被 SWARM_GET_ROUTES 误拦截为 405`);
      assert.ok(res.status === 404 || res.status === 400, `POST ${pathname} 预期进入路由返回 404/400，实际 ${res.status}`);
    }
  } finally {
    await manager.stop().catch(() => {});
  }
});

test("Campaign P1: PiRpcSessionBackend stop() kills full Windows process tree before destroying stdin", { skip: process.platform !== "win32" }, async (t) => {
  const { createDefaultPiRpcSessionBackend } = await import("../src/hub-daemon/pi-rpc-backend.mjs");
  const cwd = makeTempDir(t, "equaxis-hub-tree-kill-");
  const gcPidFile = path.join(cwd, "gc.pid");
  const fakeCli = path.join(cwd, "fake-cli-tree.mjs");
  fs.writeFileSync(
    fakeCli,
    `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: true });
gc.unref();
fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
});
`.trim(),
    "utf8"
  );

  let gcPid = null;
  const isAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const backend = createDefaultPiRpcSessionBackend({ cliPath: fakeCli });
  t.after(async () => {
    await backend.stop().catch(() => {});
    if (gcPid && isAlive(gcPid)) {
      try { process.kill(gcPid, "SIGKILL"); } catch { /* catch-ok: cleanup fallback */ }
    }
  });

  await backend.start({ cwd, sessionId: "hub-tree-kill-s1" });
  for (let i = 0; i < 40 && !fs.existsSync(gcPidFile); i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
  assert.equal(isAlive(gcPid), true, "grandchild should be alive before backend.stop()");

  await backend.stop();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(isAlive(gcPid), false, "backend.stop() must kill full Windows process tree before closing stdin");
});
