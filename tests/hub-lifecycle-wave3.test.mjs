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
