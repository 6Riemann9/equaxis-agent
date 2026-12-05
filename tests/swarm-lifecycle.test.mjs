import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { decodeWorkspaceEvent } from "#protocol/workspace-events";
import { diffWorktree, mergeWorktreeBranch } from "#sandbox/worktree";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { SubagentRuntime } from "../src/subagent-runtime.mjs";
import { SubagentStateStore } from "../src/subagent-state-store.mjs";
import { createPiJsonExecutor } from "../src/subagent-executor.mjs";
import { extractBoardMentions, forkPiSessionFile } from "../src/swarm/board-store.mjs";
import { createSwarmClient } from "../src/swarm/swarm-client.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";

const execFileAsync = promisify(execFile);
const RETRYABLE_RM = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

async function rmRetry(target) {
  if (!target) return;
  for (let i = 0; i < 12; i += 1) {
    try {
      await fs.promises.rm(target, { recursive: true, force: true });
      return;
    } catch (err) {
      if (err?.code === "ENOENT" || !RETRYABLE_RM.has(err?.code) || i === 11) return;
      await new Promise((r) => setTimeout(r, 30 * (i + 1)));
    }
  }
}

function makeTempDir(t, prefix = "equaxis-swarm-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await rmRetry(dir);
  });
  return dir;
}

async function git(cwd, args) {
  return await execFileAsync("git", args, { cwd, windowsHide: true });
}

async function initGitRepo(t, prefix = "equaxis-swarm-git-") {
  const dir = makeTempDir(t, prefix);
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Equaxis Test"]);
  await git(dir, ["config", "user.email", "test@equaxis.local"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(dir, "README.md"), "base line\n", "utf8");
  fs.writeFileSync(path.join(dir, "shared.txt"), "line1\nline2\n", "utf8");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init base"]);
  return dir;
}

function createFakeSessionsRegistry() {
  const map = new Map();
  const promptCalls = [];
  const modelCalls = [];
  const ensureCalls = [];
  const stopCalls = [];
  let managerRef = null;

  const sessions = {
    bindManager(mgr) {
      managerRef = mgr;
    },
    setRunning(sessionId, isRunning) {
      const s = map.get(sessionId);
      if (s) s.isRunning = isRunning;
      managerRef?.handleSessionEvent({ sessionId, type: "status", isRunning });
    },
    crashExit(sessionId, code = 1) {
      const s = map.get(sessionId);
      if (s) {
        s.isRunning = false;
        s.status = code === 0 ? "exited" : "error";
      }
      managerRef?.handleSessionExit(sessionId, { code });
    },
    promptCalls,
    modelCalls,
    ensureCalls,
    stopCalls,
    map,
    async ensureManagedSession(params) {
      ensureCalls.push(params);
      const prev = map.get(params.sessionId);
      const sessionFile = params.sessionFile ?? prev?.sessionFile ?? path.join(params.cwd, `${params.sessionId}.jsonl`);
      const entry = {
        sessionId: params.sessionId,
        cwd: params.cwd,
        sessionFile,
        model: params.model ?? prev?.model ?? null,
        status: "idle",
        isRunning: false,
        env: params.env
      };
      map.set(params.sessionId, entry);
      return { ok: true, session: entry };
    },
    listManagedSessions({ sessionId } = {}) {
      if (sessionId) return map.has(sessionId) ? [map.get(sessionId)] : [];
      return [...map.values()];
    },
    async promptManagedSession(params) {
      promptCalls.push(params);
      const entry = map.get(params.sessionId);
      if (!entry) throw new Error(`Missing session ${params.sessionId}`);
      entry.isRunning = true;
      entry.status = "running";
      return { ok: true, disposition: "started" };
    },
    async abortManagedSession({ sessionId }) {
      const entry = map.get(sessionId);
      if (entry) {
        entry.isRunning = false;
        entry.status = "idle";
      }
      return { ok: true, aborted: true };
    },
    async setManagedSessionModel({ sessionId, provider, modelId }) {
      modelCalls.push({ sessionId, provider, modelId });
      const entry = map.get(sessionId);
      if (entry) entry.model = { provider, modelId };
      return { ok: true, model: { provider, modelId } };
    },
    async stopManagedSession({ sessionId }) {
      stopCalls.push(sessionId);
      map.delete(sessionId);
      return { ok: true, stopped: true };
    }
  };
  return sessions;
}

function createFakeCatalogLoader() {
  return () =>
    new Map([
      ["anthropic", new Map([["claude-sonnet-4", { id: "claude-sonnet-4" }], ["claude-opus-4", { id: "claude-opus-4" }]])],
      ["openai", new Map([["gpt-5", { id: "gpt-5" }]])]
    ]);
}

function createFakeHubBackendFactory() {
  const records = [];
  const factory = async (context) => {
    const eventListeners = new Set();
    const exitListeners = new Set();
    let alive = false;
    const rec = {
      context,
      prompts: [],
      models: [],
      emitEvent: (ev) => {
        for (const cb of [...eventListeners]) cb({ sessionId: context.sessionId, ...ev });
      },
      emitExit: (info) => {
        alive = false;
        for (const cb of [...exitListeners]) cb(info);
      }
    };
    const backend = {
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
      onExit(cb) {
        exitListeners.add(cb);
        return () => exitListeners.delete(cb);
      },
      async prompt(message) {
        rec.prompts.push(message);
        rec.emitEvent({ type: "status", isRunning: true });
        return { disposition: "started" };
      },
      async abort() {
        rec.emitEvent({ type: "status", isRunning: false });
      },
      async setModel(provider, modelId) {
        rec.models.push({ provider, modelId });
        return { provider, id: modelId };
      },
      getPendingApprovals() {
        return [];
      },
      getState() {
        return { sessionId: context.sessionId, isRunning: false };
      }
    };
    rec.backend = backend;
    records.push(rec);
    return backend;
  };
  return { records, factory };
}

test("worktree diffWorktree 与 mergeWorktreeBranch 支持 merge-tree 无副作用冲突预检和清洁合并", async (t) => {
  const repo = await initGitRepo(t, "equaxis-wt-merge-");
  const { createWorktree } = await import("#sandbox/worktree");

  const wtClean = await createWorktree(repo, "worker-ok", { branch: "swarm/default/worker-ok" });
  fs.writeFileSync(path.join(wtClean, "feature.txt"), "hello swarm\n", "utf8");
  fs.writeFileSync(path.join(wtClean, "shared.txt"), "line1\nline2\nfrom-worker\n", "utf8");

  const diff = await diffWorktree(repo, wtClean, { baseBranch: "main" });
  assert.equal(diff.dirty, true);
  assert.equal(diff.hasChanges, true);
  assert.ok(diff.untrackedFiles.includes("feature.txt"));
  assert.ok(diff.files.some((f) => f.path === "shared.txt"));

  // dryRun 无副作用冲突预检：在无冲突情况下预检通过且不改动 main
  const dryOk = await mergeWorktreeBranch(repo, {
    id: "worker-ok",
    branch: "swarm/default/worker-ok",
    targetBranch: "main",
    dryRun: true,
    autoCommit: true
  });
  assert.equal(dryOk.ok, true);
  assert.equal(dryOk.precheckPassed, true);
  assert.equal(dryOk.conflicted, false);
  assert.equal(dryOk.merged, false);
  assert.equal(fs.existsSync(path.join(repo, "feature.txt")), false, "dryRun must not mutate main working tree");

  // 创建同文件同位置冲突分支
  const wtConflict = await createWorktree(repo, "worker-conflict", { branch: "swarm/default/worker-conflict" });
  await git(repo, ["checkout", "main"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "MAIN_CONFLICT\nline2\n", "utf8");
  await git(repo, ["add", "shared.txt"]);
  await git(repo, ["commit", "-m", "main edit"]);

  fs.writeFileSync(path.join(wtConflict, "shared.txt"), "WORKER_CONFLICT\nline2\n", "utf8");
  const conflictRes = await mergeWorktreeBranch(repo, {
    id: "worker-conflict",
    branch: "swarm/default/worker-conflict",
    targetBranch: "main",
    dryRun: false,
    autoCommit: true
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.precheckPassed, false);
  assert.equal(conflictRes.conflicted, true);
  assert.equal(conflictRes.merged, false);
  assert.ok(conflictRes.conflictedFiles.includes("shared.txt"));
  assert.match(fs.readFileSync(path.join(repo, "shared.txt"), "utf8"), /MAIN_CONFLICT/);

  // 无冲突分支仍能成功合入 main
  const mergedOk = await mergeWorktreeBranch(repo, {
    id: "worker-ok",
    branch: "swarm/default/worker-ok",
    targetBranch: "main",
    mode: "merge",
    autoCommit: true
  });
  assert.equal(mergedOk.ok, true);
  assert.equal(mergedOk.merged, true);
  assert.equal(fs.readFileSync(path.join(repo, "feature.txt"), "utf8").trim(), "hello swarm");
});

test("board-store 支持真实 SessionManager.forkFrom 分支会话与 @mention 过滤", async (t) => {
  const dir = makeTempDir(t, "equaxis-fork-");
  const sourceDir = path.join(dir, "src-sessions");
  const targetDir = path.join(dir, "fork-sessions");
  fs.mkdirSync(sourceDir, { recursive: true });
  const srcFile = path.join(sourceDir, "coord.jsonl");
  const header = { type: "session", version: 3, id: "coord-1", timestamp: new Date().toISOString(), cwd: dir };
  const msg1 = { type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "context seed" }] } };
  fs.writeFileSync(srcFile, `${JSON.stringify(header)}\n${JSON.stringify(msg1)}\n`, "utf8");

  const forked = await forkPiSessionFile(srcFile, dir, targetDir, "swarm-default-alpha");
  assert.ok(fs.existsSync(forked.sessionFile));
  const lines = fs.readFileSync(forked.sessionFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "session");
  assert.equal(lines[0].id, "swarm-default-alpha");
  assert.equal(lines[1].message.content[0].text, "context seed");

  assert.deepEqual(extractBoardMentions("@Alpha hi @beta-2 and @all (cc @alpha)", "alpha"), ["beta-2", "all"]);
  assert.deepEqual(extractBoardMentions("mail foo@bar.com @real-peer", "coordinator"), ["real-peer"]);
});

test("SwarmManager 覆盖 n 池、tasks 分片、fork、四态唤醒、热切模型、Cost Brake 与 depth<=2 权限", async (t) => {
  const dir = makeTempDir(t, "equaxis-swarm-mgr-");
  const sessions = createFakeSessionsRegistry();
  const events = [];
  const srcFile = path.join(dir, "coord.jsonl");
  fs.writeFileSync(srcFile, "{}\n", "utf8");

  const mgr = createSwarmManager({
    projectRoot: dir,
    sessions,
    maxWorkers: 8,
    maxDepth: 2,
    maxCostUsd: 1.5,
    modelCatalogLoader: createFakeCatalogLoader(),
    forkSessionImpl: async (sourcePath, targetCwd, sessionDir, sessionId) => ({
      sessionFile: path.join(sessionDir, `${sessionId}.jsonl`),
      sourcePath,
      targetCwd
    }),
    onEvent: (ev) => events.push(ev)
  });
  sessions.bindManager(mgr);

  // 非法名与保留名拒收
  await assert.rejects(() => mgr.add({ name: "coordinator", brief: "x" }), /Reserved worker name|Invalid worker name/);
  await assert.rejects(() => mgr.add({ name: "coordinator-sub", brief: "x" }), /Reserved worker name|Invalid worker name/);
  await assert.rejects(() => mgr.add({ name: "all", brief: "x" }), /Reserved worker name|Invalid worker name/);

  // n 同构池 + fork coordinator + tasks 分片
  const poolRes = await mgr.add({
    swarmId: "alpha",
    name: "scout",
    brief: "audit repo",
    n: 2,
    fork: "coordinator",
    callerSessionFile: srcFile,
    model: "anthropic/claude-sonnet-4",
    title: "Wave 2 Swarm"
  });
  assert.equal(poolRes.added.length, 2);
  assert.deepEqual(poolRes.added.map((w) => w.name), ["scout-1", "scout-2"]);
  assert.ok(poolRes.added[0].sessionFile.endsWith("swarm-alpha-scout-1.jsonl"));

  const taskRes = await mgr.add({
    swarmId: "alpha",
    name: "shard",
    brief: "implement modules",
    tasks: ["modA", "modB"]
  });
  assert.equal(taskRes.added.length, 2);
  assert.ok(taskRes.added[0].taskSummary.includes("modA"));
  assert.ok(taskRes.added[1].taskSummary.includes("modB"));

  // depth=2 允许 worker-1 拉起 helper，禁止第 3 层
  const helperRes = await mgr.add({ swarmId: "alpha", callerAgent: "scout-1", name: "sublint", brief: "run lint" });
  assert.equal(helperRes.added[0].depth, 2);
  assert.equal(helperRes.added[0].parent, "scout-1");
  await assert.rejects(
    () => mgr.add({ swarmId: "alpha", callerAgent: "sublint", name: "deep", brief: "nope" }),
    /nesting depth limit exceeded/
  );
  // worker 不可 kill/切他人拉起的 worker
  await assert.rejects(() => mgr.killWorker({ swarmId: "alpha", callerAgent: "scout-2", name: "sublint" }), /Permission denied/);
  await assert.rejects(() => mgr.setTitle({ swarmId: "alpha", callerAgent: "scout-1", title: "hijack" }), /Only coordinator/);

  // working 期 @mention 暂存 -> 回合结束自动唤醒投递
  const queued = await mgr.postMessage({ swarmId: "alpha", agent: "coordinator", text: "@scout-1 check edge case" });
  assert.ok(queued.queuedAgents.includes("scout-1"));
  const promptsBeforeEnd = sessions.promptCalls.length;
  sessions.setRunning("swarm-alpha-scout-1", false);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sessions.promptCalls.length > promptsBeforeEnd, "deferred @mention must flush at turn end");
  assert.match(sessions.promptCalls.at(-1).message, /check edge case/);

  // blocking swarm_wait 同步防漏唤醒 + 非阻塞 park 后 @mention 门铃唤醒
  const waitP = mgr.swarmWait({ swarmId: "alpha", agent: "scout-2", since: queued.message.seq, mentionsOnly: true, block: true, timeoutMs: 2000 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(mgr.getOverview("alpha").workers.find((w) => w.name === "scout-2").state, "waiting");
  const blockPost = await mgr.postMessage({ swarmId: "alpha", agent: "coordinator", text: "@scout-2 inline wait" });
  const waitOutcome = await waitP;
  assert.equal(waitOutcome.woke, true);
  assert.match(waitOutcome.messages[0].text, /inline wait/);

  // 结束回合停驻到 idle waiting，再次 @mention 应经由 promptManagedSession 触发门铃唤醒
  await mgr.swarmWait({ swarmId: "alpha", agent: "scout-2", since: blockPost.message.seq, block: false });
  sessions.setRunning("swarm-alpha-scout-2", false);
  const postWoke = await mgr.postMessage({ swarmId: "alpha", agent: "coordinator", text: "@scout-2 wake now" });
  assert.ok(postWoke.wokeAgents.includes("scout-2"));
  assert.match(sessions.promptCalls.at(-1).message, /wake now/);

  // model 热切：waiting 状态原地切模型保留 sessionId & 上下文，working 拒绝切他人模型
  await assert.rejects(
    () => mgr.switchModel({ swarmId: "alpha", callerAgent: "coordinator", name: "scout-2", model: "openai/gpt-5" }),
    /currently working/
  );
  await mgr.swarmWait({ swarmId: "alpha", agent: "scout-2", since: postWoke.message.seq, block: false });
  sessions.setRunning("swarm-alpha-scout-2", false);
  assert.equal(mgr.getOverview("alpha").workers.find((w) => w.name === "scout-2").state, "waiting");
  const modelCallsBefore = sessions.modelCalls.length;
  const switched = await mgr.switchModel({ swarmId: "alpha", callerAgent: "coordinator", name: "scout-2", model: "openai/gpt-5", reason: "quota" });
  assert.equal(switched.model.modelId, "gpt-5");
  assert.equal(sessions.modelCalls.length, modelCallsBefore + 1);
  assert.equal(sessions.stopCalls.includes("swarm-alpha-scout-2"), false, "hot switch must NOT kill+add worker");
  assert.match(sessions.promptCalls.at(-1).message, /switched in-place to openai\/gpt-5/);

  // stopped -> @mention 热复活
  sessions.crashExit("swarm-alpha-scout-1", 1);
  assert.equal(mgr.getOverview("alpha").workers.find((w) => w.name === "scout-1").state, "stopped");
  const ensuresBefore = sessions.ensureCalls.length;
  await mgr.postMessage({ swarmId: "alpha", agent: "coordinator", text: "@scout-1 revive please" });
  assert.ok(sessions.ensureCalls.length > ensuresBefore, "stopped worker must hot-revive via ensureManagedSession");
  assert.equal(mgr.getOverview("alpha").workers.find((w) => w.name === "scout-1").state, "working");

  // killed 状态不可再唤醒且忽略 @mention
  await mgr.killWorker({ swarmId: "alpha", callerAgent: "scout-1", name: "sublint" });
  assert.equal(mgr.getOverview("alpha").workers.find((w) => w.name === "sublint").state, "killed");
  const postToKilled = await mgr.postMessage({ swarmId: "alpha", agent: "coordinator", text: "@sublint ping" });
  assert.equal(postToKilled.wokeAgents.includes("sublint"), false);

  // maxWorkers=8 校验（当前 4 个活跃 worker: scout-1, scout-2, shard-1, shard-2）
  await assert.rejects(
    () => mgr.add({ swarmId: "alpha", name: "pool", brief: "many", n: 5 }),
    /worker limit exceeded/
  );

  // Cost Brake 触限熔断
  const usage = mgr.recordUsage({ swarmId: "alpha", agent: "scout-1", costUsd: 1.6 });
  assert.equal(usage.triggered, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mgr.getOverview("alpha").costBrakeTriggered, true);
  await assert.rejects(() => mgr.add({ swarmId: "alpha", name: "afterbrake", brief: "x" }), /cost brake/i);
  assert.ok(events.some((e) => e.kind === "swarm.update"));
  assert.ok(events.some((e) => e.kind === "swarm.board_message"));

  await mgr.dispose();
});

test("SwarmManager worktree 脏区防 kill 守卫 + diff + conflict-precheck merge + 清理", async (t) => {
  const repo = await initGitRepo(t, "equaxis-swarm-wt-guard-");
  const sessions = createFakeSessionsRegistry();
  const mgr = createSwarmManager({ projectRoot: repo, sessions, modelCatalogLoader: createFakeCatalogLoader() });
  sessions.bindManager(mgr);

  const added = await mgr.add({ swarmId: "wt", name: "coder", brief: "edit file", workspace: "worktree" });
  const wtPath = added.added[0].worktreePath;
  assert.ok(fs.existsSync(wtPath));
  fs.writeFileSync(path.join(wtPath, "new-module.mjs"), "export const v = 1;\n", "utf8");

  // 有未提交变更时拒绝普通 kill
  await assert.rejects(() => mgr.killWorker({ swarmId: "wt", name: "coder" }), /uncommitted|unmerged/i);

  const diff = await mgr.worktreeDiff({ swarmId: "wt", name: "coder" });
  assert.equal(diff.dirty, true);
  assert.ok(diff.untrackedFiles.includes("new-module.mjs"));

  // 合入 main 后允许清理 kill
  const merged = await mgr.worktreeMerge({ swarmId: "wt", name: "coder", targetBranch: "main", autoCommit: true });
  assert.equal(merged.merged, true);
  assert.equal(fs.readFileSync(path.join(repo, "new-module.mjs"), "utf8").trim(), "export const v = 1;");

  const killed = await mgr.killWorker({ swarmId: "wt", name: "coder" });
  assert.equal(killed.killed, true);
  assert.equal(fs.existsSync(wtPath), false);
  await mgr.dispose();
});

test("Hub HTTP /swarms/*、SwarmClient CLI 惰性自托管与 .pi/extensions/swarm.ts 扩展全链路", async (t) => {
  const projectDir = makeTempDir(t, "equaxis-hub-swarm-");
  const stateDir = makeTempDir(t, "equaxis-hub-state-");
  const { records, factory } = createFakeHubBackendFactory();

  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: factory
  });
  await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  // 连接外部运行中 Hub
  const client = createSwarmClient({ projectRoot: projectDir, stateDir });
  const conn = await client.ensure();
  assert.equal(conn.mode, "external");

  const addRes = await client.add({ name: "builder", brief: "build tests", title: "Hub Swarm" });
  assert.equal(addRes.added[0].name, "builder");
  assert.equal(records.length, 1);

  const posted = await client.post({ agent: "coordinator", text: "@builder status check" });
  assert.equal(posted.message.mentions[0], "builder");
  const board = await client.readBoard({ swarmId: "default", since: 0 });
  assert.ok(board.messages.length >= 2);
  const ov = await client.overview("default");
  assert.equal(ov.overview.title, "Hub Swarm");
  const list = await client.listSwarms();
  assert.equal(list.swarms.length, 1);
  await client.dispose();

  // 测试 .pi/extensions/swarm.ts 扩展 + 广播 decodeWorkspaceEvent + 纯 CLI 惰性 Hub 回退与销毁
  const cliRoot = makeTempDir(t, "equaxis-cli-swarm-");
  const prevHubEnv = process.env.EQUAXIS_HUB_STATE_DIR;
  delete process.env.EQUAXIS_HUB_STATE_DIR;
  const cliClient = createSwarmClient({ projectRoot: cliRoot, preferExternal: false, sessionBackendFactory: factory });
  const cliConn = await cliClient.ensure();
  assert.equal(cliConn.mode, "in-process");
  await cliClient.add({ name: "solo", brief: "work in cli hub" });
  await cliClient.dispose();
  assert.equal(fs.existsSync(cliConn.stateDir), false, "CLI in-process stateDir must be cleaned on dispose");

  if (prevHubEnv !== undefined) process.env.EQUAXIS_HUB_STATE_DIR = prevHubEnv;
  process.env.EQUAXIS_HUB_STATE_DIR = stateDir;
  t.after(() => {
    if (prevHubEnv === undefined) delete process.env.EQUAXIS_HUB_STATE_DIR;
    else process.env.EQUAXIS_HUB_STATE_DIR = prevHubEnv;
  });

  const { default: swarmExt } = await import("../.pi/extensions/swarm.ts");
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const statusCalls = [];
  const notifyCalls = [];
  swarmExt({
    registerTool(def) { tools.set(def.name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    setModel: async () => true
  });
  for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    assert.ok(tools.has(name), `missing tool ${name}`);
  }
  assert.ok(commands.has("swarm"), "missing /swarm command");
  const fakeCtx = {
    cwd: projectDir,
    ui: {
      setStatus: (k, v) => statusCalls.push({ k, v }),
      notify: (msg, level) => notifyCalls.push({ msg, level })
    },
    sessionManager: { getSessionId: () => "coord-sess", getSessionFile: () => undefined }
  };
  await commands.get("swarm").handler("status", fakeCtx);
  assert.ok(notifyCalls.some((n) => n.msg.includes("Swarm")), "/swarm handler must emit status summary");
  await tools.get("swarm").execute("tc1", { action: "status" }, undefined, undefined, fakeCtx);
  await tools.get("post_message").execute("tc2", { text: "@builder update" }, undefined, undefined, fakeCtx);
  const decoded = statusCalls.map((s) => decodeWorkspaceEvent(s.v));
  assert.ok(decoded.some((e) => e?.kind === "swarm.update"));
  assert.ok(decoded.some((e) => e?.kind === "swarm.board_message"));

  for (const fn of handlers.get("session_shutdown") ?? []) {
    await fn();
  }
});

test("legacy subagent-executor/runtime 透传 --provider/--model 并保留未合并脏 worktree", async (t) => {
  // 1) --provider / --model 参数透传
  const calls = [];
  const executorArgsOnly = createPiJsonExecutor({
    piEntry: "/pi/cli.js",
    modelCatalog: createFakeCatalogLoader()(),
    spawnImpl: (command, args, options) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      calls.push({ command, args, options, child });
      return child;
    }
  });
  const p = executorArgsOnly({ id: "t-model", label: "t-model", prompt: "hi", model: "anthropic/claude-sonnet-4" });
  await new Promise((r) => setImmediate(r));
  const args = calls[0].args;
  const provIdx = args.indexOf("--provider");
  const modIdx = args.indexOf("--model");
  assert.ok(provIdx >= 0 && args[provIdx + 1] === "anthropic");
  assert.ok(modIdx >= 0 && args[modIdx + 1] === "claude-sonnet-4");
  calls[0].child.stdout.emit("data", Buffer.from("ok"));
  calls[0].child.emit("close", 0);
  await p;

  // 2) 脏 worktree 保留与干净 worktree 自动清理
  const repo = await initGitRepo(t, "equaxis-subagent-wt-");
  const store = new SubagentStateStore({ projectRoot: repo, rootDir: ".pi/runtime/subagents" });
  const helperScript = path.join(repo, "write-dirty.mjs");
  fs.writeFileSync(
    helperScript,
    "import fs from 'node:fs'; fs.writeFileSync('worker-out.txt', 'kept\\n'); console.log('done');\n",
    "utf8"
  );
  await git(repo, ["add", "write-dirty.mjs"]);
  await git(repo, ["commit", "-m", "add helper"]);

  const dirtyRuntime = new SubagentRuntime({
    stateStore: store,
    executor: createPiJsonExecutor({
      projectRoot: repo,
      piEntry: helperScript,
      isolation: { enabled: false, worktree: true }
    })
  });
  dirtyRuntime.spawn({ id: "wt-dirty", prompt: "create file", workspace: "worktree" });
  const doneDirty = await dirtyRuntime.wait("wt-dirty");
  assert.equal(doneDirty.status, "completed");
  assert.equal(doneDirty.worktree.retained, true);
  assert.equal(doneDirty.worktree.dirty, true);
  assert.equal(doneDirty.worktree.branch, "subagent/wt-dirty");
  assert.ok(fs.existsSync(doneDirty.worktree.worktreePath), "dirty subagent worktree must NOT be deleted in finally");
  assert.equal(fs.readFileSync(path.join(doneDirty.worktree.worktreePath, "worker-out.txt"), "utf8"), "kept\n");

  const cleanScript = path.join(repo, "noop.mjs");
  fs.writeFileSync(cleanScript, "console.log('clean');\n", "utf8");
  await git(repo, ["add", "noop.mjs"]);
  await git(repo, ["commit", "-m", "add clean helper"]);

  const cleanRuntime = new SubagentRuntime({
    stateStore: store,
    executor: createPiJsonExecutor({
      projectRoot: repo,
      piEntry: cleanScript,
      isolation: { enabled: false, worktree: true }
    })
  });
  cleanRuntime.spawn({ id: "wt-clean", prompt: "noop", workspace: "worktree" });
  const doneClean = await cleanRuntime.wait("wt-clean");
  assert.equal(doneClean.status, "completed");
  assert.equal(doneClean.worktree.retained, false);
  assert.equal(fs.existsSync(doneClean.worktree.worktreePath), false, "clean empty subagent worktree should be cleaned up");
});
