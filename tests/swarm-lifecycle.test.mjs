import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-swarm-lifecycle-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { promisify } from "node:util";
import { decodeWorkspaceEvent } from "#protocol/workspace-events";
import { diffWorktree, mergeWorktreeBranch } from "#sandbox/worktree";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { SubagentRuntime } from "../src/subagent-runtime.mjs";
import { SubagentStateStore } from "../src/subagent-state-store.mjs";
import { createPiJsonExecutor } from "../src/subagent-executor.mjs";
import { extractBoardMentions, forkPiSessionFile, formatWorkerBriefPrompt } from "../src/swarm/board-store.mjs";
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
    emitEvent(ev) {
      managerRef?.handleSessionEvent(ev);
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

test("ownership strict blocks before dispatch, warning mode audits real worktrees, killed peers are excluded",async t=>{
  const repo=await initGitRepo(t,"eq-ownership-");
  const sessions=createFakeSessionsRegistry();
  const mgr=createSwarmManager({projectRoot:repo,sessions,modelCatalogLoader:createFakeCatalogLoader()});
  sessions.bindManager(mgr);
  t.after(()=>mgr.dispose());
  const ctx={swarmId:"own",name:"writer",brief:"edit",workspace:"worktree",ownedPaths:["lib/"]};
  const first=await mgr.add(ctx);
  const second={...ctx,name:"reader",ownedPaths:["lib/**/*.ts","shared.txt"]};
  const before=mgr.getOverview(ctx.swarmId);
  await assert.rejects(()=>mgr.add({...second,ownershipPolicy:"strict"}),e=>e.statusCode===409&&e.code==="EOWNERSHIPCONFLICT"&&e.conflicts.length>0);
  assert.deepEqual(mgr.getOverview(ctx.swarmId).workers,before.workers);
  const result=await mgr.add(second);
  assert.ok(result.ownershipConflicts[0].existingPeer);
  const dir=first.added[0].worktreePath;
  fs.writeFileSync(path.join(dir,"shared.txt"),"outside");
  const status=await mgr.getStatusWithOwnershipAudit("own");
  const diff=await mgr.worktreeDiff(ctx);
  const preview=await mgr.worktreeMerge({...ctx,dryRun:true,targetBranch:"main"});
  for(const check of [status.workers.find(w=>w.name==="writer"),diff,preview]) {
    assert.ok(check.outOfBoundsFiles.includes("shared.txt"));
    assert.ok(check.peerConflictFiles.includes("shared.txt"));
  }
  await mgr.killWorker({...second,force:true});
  await mgr.killWorker({...ctx,force:true});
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
  await tools.get("swarm").execute("tc1", { action: "status", swarmId: "default" }, undefined, undefined, fakeCtx);
  await tools.get("post_message").execute("tc2", { swarmId: "default", text: "@builder update" }, undefined, undefined, fakeCtx);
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

test("Worktree Worker 扩展绑定 EQUAXIS_SWARM_PROJECT_ROOT 主公告板、预激活板工具且 Coordinator 不受影响", async (t) => {
  // 1. formatWorkerBriefPrompt 仅在 worktree 模式追加沙箱免 git commit 指引
  const wtPrompt = formatWorkerBriefPrompt({
    swarmId: "default",
    member: { name: "math-worker", depth: 1, workspaceMode: "worktree", worktreeBranch: "swarm/default/math-worker" },
    parentName: "coordinator",
    brief: "implement subtract",
    seq: 1,
    headSeq: 1
  });
  assert.match(wtPrompt, /autoCommit:\s*true/);
  assert.match(wtPrompt, /"\.git\/" is read-only inside the OS sandbox/);
  assert.match(wtPrompt, /Do NOT attempt "git add" or "git commit"/);
  assert.match(wtPrompt, /post_message.*@coordinator/);
  assert.doesNotMatch(wtPrompt, /if blocked/);

  const inheritPrompt = formatWorkerBriefPrompt({
    swarmId: "default",
    member: { name: "reader", depth: 1, workspaceMode: "inherit" },
    parentName: "coordinator",
    brief: "inspect files",
    seq: 1,
    headSeq: 1
  });
  assert.equal(inheritPrompt.includes("Worktree note:"), false);
  assert.doesNotMatch(inheritPrompt, /autoCommit|git add|git commit/);

  // 2. 启动外部 Hub 并在主项目公告板写入 Coordinator #1 号消息
  const mainRepo = makeTempDir(t, "equaxis-swarm-main-");
  const worktreeDir = path.join(mainRepo, ".pi", "runtime", "worktrees", "default-math-worker");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const stateDir = makeTempDir(t, "equaxis-swarm-hub-");
  const { factory } = createFakeHubBackendFactory();

  const daemon = createHubDaemonManager({ stateDir, port: 0, sessionBackendFactory: factory });
  await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const coordClient = createSwarmClient({ projectRoot: mainRepo, stateDir });
  await coordClient.ensure();
  const post1 = await coordClient.post({ agent: "coordinator", text: "@math-worker 请实现 subtract" });
  assert.equal(post1.message.seq, 1);
  await coordClient.dispose();

  const prevEnv = {
    EQUAXIS_HUB_STATE_DIR: process.env.EQUAXIS_HUB_STATE_DIR,
    EQUAXIS_SWARM_AGENT: process.env.EQUAXIS_SWARM_AGENT,
    EQUAXIS_SWARM_ID: process.env.EQUAXIS_SWARM_ID,
    EQUAXIS_SWARM_PROJECT_ROOT: process.env.EQUAXIS_SWARM_PROJECT_ROOT
  };
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  process.env.EQUAXIS_HUB_STATE_DIR = stateDir;
  delete process.env.EQUAXIS_SWARM_AGENT;
  delete process.env.EQUAXIS_SWARM_ID;
  delete process.env.EQUAXIS_SWARM_PROJECT_ROOT;

  const { default: swarmExt } = await import("../.pi/extensions/swarm.ts");

  // 3. Coordinator 启动不应修改 activeTools（保持 KV 前缀稳定）
  const coordHandlers = new Map();
  const coordSetActiveCalls = [];
  swarmExt({
    registerTool() {},
    registerCommand() {},
    getActiveTools: () => ["read", "bash"],
    setActiveTools: (names) => coordSetActiveCalls.push(names),
    on(ev, fn) {
      if (!coordHandlers.has(ev)) coordHandlers.set(ev, []);
      coordHandlers.get(ev).push(fn);
    },
    setModel: async () => true
  });
  for (const fn of coordHandlers.get("session_start") ?? []) {
    await fn({ reason: "startup" }, { cwd: mainRepo });
  }
  assert.equal(coordSetActiveCalls.length, 0, "Coordinator session_start 不得篡改 activeTools");
  for (const fn of coordHandlers.get("session_shutdown") ?? []) {
    await fn();
  }

  // 4. Worktree Worker 启动预激活板工具，并绑定到 EQUAXIS_SWARM_PROJECT_ROOT 主公告板
  process.env.EQUAXIS_SWARM_AGENT = "math-worker";
  process.env.EQUAXIS_SWARM_ID = "default";
  process.env.EQUAXIS_SWARM_PROJECT_ROOT = mainRepo;

  const workerTools = new Map();
  const workerHandlers = new Map();
  const workerSetActiveCalls = [];
  swarmExt({
    registerTool(def) { workerTools.set(def.name, def); },
    registerCommand() {},
    getActiveTools: () => ["read", "bash"],
    setActiveTools: (names) => workerSetActiveCalls.push(names),
    on(ev, fn) {
      if (!workerHandlers.has(ev)) workerHandlers.set(ev, []);
      workerHandlers.get(ev).push(fn);
    },
    setModel: async () => true
  });

  const workerCtx = {
    cwd: worktreeDir,
    ui: { setStatus() {}, notify() {} },
    sessionManager: { getSessionId: () => "wt-worker-sess", getSessionFile: () => undefined }
  };
  for (const fn of workerHandlers.get("session_start") ?? []) {
    await fn({ reason: "startup" }, workerCtx);
  }
  assert.equal(workerSetActiveCalls.length, 1);
  assert.deepEqual(workerSetActiveCalls[0], ["read", "bash", "post_message", "read_board", "swarm_wait"]);

  const boardReadRes = await workerTools.get("read_board").execute("rb-1", { since: 0 }, undefined, undefined, workerCtx);
  const readPayload = JSON.parse(boardReadRes.content[0].text);
  assert.equal(readPayload.messages.length, 1, "worktree worker 必须能读到主项目 Coordinator 的 #1 消息");
  assert.equal(readPayload.messages[0].seq, 1);

  const post2Res = await workerTools.get("post_message").execute(
    "pm-2",
    { text: "@coordinator [done] subtract completed in worktree" },
    undefined,
    undefined,
    workerCtx
  );
  const post2Payload = JSON.parse(post2Res.content[0].text);
  assert.equal(post2Payload.message.seq, 2, "worktree worker 的回复必须写入主项目共享公告板 seq=2（而非 worktree 脑裂板 seq=1）");
  assert.equal(
    fs.existsSync(path.join(worktreeDir, ".pi", "runtime", "swarms")),
    false,
    "worktree 内绝不能初始化第二套独立 Swarm board"
  );

  for (const fn of workerHandlers.get("session_shutdown") ?? []) {
    await fn();
  }
});

test("SwarmManager 对 Worker 流假死自动续跑一次，二次失败或静默/崩溃结束即时唤醒 Coordinator，且 swarm add 后自动激活板工具", async (t) => {
  const dir = makeTempDir(t, "equaxis-swarm-rec-");
  const sessions = createFakeSessionsRegistry();
  const mgr = createSwarmManager({
    projectRoot: dir,
    sessions,
    modelCatalogLoader: createFakeCatalogLoader()
  });
  sessions.bindManager(mgr);

  await mgr.add({ swarmId: "rec", name: "bee-1", brief: "do task" });
  const bee1Sid = "swarm-rec-bee-1";

  // 1) 首次 stream_stalled -> 自动续跑 1 次，保持 working 且不发误告警
  const promptsBeforeRec = sessions.promptCalls.length;
  sessions.emitEvent({ sessionId: bee1Sid, type: "error", message: "stream_stalled: stream idle timeout (90000ms)" });
  sessions.emitEvent({ sessionId: bee1Sid, type: "message_end", aborted: true });
  sessions.setRunning(bee1Sid, false);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(sessions.promptCalls.length, promptsBeforeRec + 1);
  assert.match(sessions.promptCalls.at(-1).message, /Swarm Auto-Recovery/);
  assert.equal(mgr.getOverview("rec").workers.find((w) => w.name === "bee-1").state, "working");
  assert.equal(
    mgr.readBoard({ swarmId: "rec", since: 0 }).messages.some((m) => /worker-interrupted/.test(m.text)),
    false
  );

  // 2) 第二次 stream_stalled -> 切 waiting 并通过 [worker-interrupted] 立即唤醒阻塞中的 Coordinator swarm_wait
  const headBeforeSecondStall = mgr.readBoard({ swarmId: "rec", since: 0 }).head;
  const waitP = mgr.swarmWait({ swarmId: "rec", agent: "coordinator", since: headBeforeSecondStall, block: true, timeoutMs: 2000 });
  sessions.emitEvent({ sessionId: bee1Sid, type: "error", message: "stream_stalled: stream idle timeout (90000ms)" });
  sessions.setRunning(bee1Sid, false);
  const wokeSecond = await waitP;
  assert.equal(wokeSecond.woke, true);
  assert.match(wokeSecond.messages[0].text, /\[worker-interrupted\]/);
  assert.equal(mgr.getOverview("rec").workers.find((w) => w.name === "bee-1").state, "waiting");

  // 3) 未调 post_message 直接回复文本结束回合 -> 发 [worker-idle] 附带末句摘要唤醒 Coordinator
  const wakePost = await mgr.postMessage({ swarmId: "rec", agent: "coordinator", text: "@bee-1 retry now" });
  assert.ok(wakePost.wokeAgents.includes("bee-1"));
  sessions.emitEvent({ sessionId: bee1Sid, type: "text_delta", delta: "all edits verified locally" });
  sessions.setRunning(bee1Sid, false);
  const afterIdle = mgr.readBoard({ swarmId: "rec", since: wakePost.message.seq });
  assert.ok(
    afterIdle.messages.some((m) => /\[worker-idle\]/.test(m.text) && m.text.includes("all edits verified locally")),
    "静默回合结束应立即向 coordinator 发 [worker-idle]"
  );

  // 4) 运行中进程异常退出 -> 发 [worker-exited] 唤醒 Coordinator
  const wakeBeforeCrash = await mgr.postMessage({ swarmId: "rec", agent: "coordinator", text: "@bee-1 run check" });
  sessions.crashExit(bee1Sid, 1);
  const afterCrash = mgr.readBoard({ swarmId: "rec", since: wakeBeforeCrash.message.seq });
  assert.ok(afterCrash.messages.some((m) => /\[worker-exited\]/.test(m.text)));

  // 5) 正常调用过 post_message 或已主动调用 swarm_wait 的 Worker 结束回合不产生多余告警
  await mgr.add({ swarmId: "rec", name: "bee-good", brief: "report properly" });
  const doneMsg = await mgr.postMessage({ swarmId: "rec", agent: "bee-good", text: "@coordinator [done] finished" });
  sessions.setRunning("swarm-rec-bee-good", false);
  const afterGood = mgr.readBoard({ swarmId: "rec", since: doneMsg.message.seq });
  assert.equal(afterGood.messages.length, 0);

  await mgr.add({ swarmId: "rec", name: "bee-park", brief: "park cleanly" });
  const parkHead = mgr.readBoard({ swarmId: "rec", since: 0 }).head;
  await mgr.swarmWait({ swarmId: "rec", agent: "bee-park", since: parkHead, block: false });
  sessions.setRunning("swarm-rec-bee-park", false);
  assert.equal(mgr.readBoard({ swarmId: "rec", since: parkHead }).messages.length, 0);

  await mgr.dispose();

  // 6) Coordinator 调用 swarm({ action: "add" }) 后自动激活 post_message / read_board / swarm_wait
  const projDir = makeTempDir(t, "equaxis-coord-activate-");
  const stateDir = makeTempDir(t, "equaxis-coord-hub-");
  const { factory } = createFakeHubBackendFactory();
  const daemon = createHubDaemonManager({ stateDir, port: 0, sessionBackendFactory: factory });
  await daemon.startDetached({ inProcess: true });
  t.after(async () => await daemon.stop().catch(() => null));

  const prevEnv = {
    EQUAXIS_HUB_STATE_DIR: process.env.EQUAXIS_HUB_STATE_DIR,
    EQUAXIS_SWARM_AGENT: process.env.EQUAXIS_SWARM_AGENT,
    EQUAXIS_SWARM_ID: process.env.EQUAXIS_SWARM_ID,
    EQUAXIS_SWARM_PROJECT_ROOT: process.env.EQUAXIS_SWARM_PROJECT_ROOT
  };
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.EQUAXIS_HUB_STATE_DIR = stateDir;
  delete process.env.EQUAXIS_SWARM_AGENT;
  delete process.env.EQUAXIS_SWARM_ID;
  delete process.env.EQUAXIS_SWARM_PROJECT_ROOT;

  const { default: swarmExt } = await import("../.pi/extensions/swarm.ts");
  const tools = new Map();
  const handlers = new Map();
  let active = ["read", "bash", "swarm"];
  const activeHistory = [];
  swarmExt({
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    getActiveTools: () => [...active],
    setActiveTools: (next) => {
      active = [...next];
      activeHistory.push([...next]);
    },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    setModel: async () => true
  });
  const ctx = { cwd: projDir, ui: { setStatus() {}, notify() {} }, sessionManager: { getSessionId: () => "c1", getSessionFile: () => undefined } };
  for (const fn of handlers.get("session_start") ?? []) await fn({ reason: "startup" }, ctx);
  assert.equal(activeHistory.length, 0, "Coordinator session_start 保持零激活改动");

  await tools.get("swarm").execute("add-1", { action: "add", name: "helper-a", brief: "do work" }, undefined, undefined, ctx);
  assert.equal(activeHistory.length, 1);
  assert.deepEqual(activeHistory[0], ["read", "bash", "swarm", "post_message", "read_board", "swarm_wait"]);
  for (const fn of handlers.get("session_shutdown") ?? []) await fn();
});

test("B-P2-1: 并发唤醒互斥合流防重入且单成员唤醒抛错不中断同批广播", async (t) => {
  const dir = makeTempDir(t, "equaxis-swarm-bp21-");
  const sessions = createFakeSessionsRegistry();
  let delayEnsureMs = 0;
  let ensureFailForSession = null;
  const origEnsure = sessions.ensureManagedSession;
  sessions.ensureManagedSession = async (params) => {
    if (delayEnsureMs > 0) {
      await new Promise((r) => setTimeout(r, delayEnsureMs));
    }
    if (ensureFailForSession && params.sessionId === ensureFailForSession) {
      throw new Error(`simulated ensure failure for ${params.sessionId}`);
    }
    return await origEnsure(params);
  };

  const mgr = createSwarmManager({
    projectRoot: dir,
    sessions,
    modelCatalogLoader: createFakeCatalogLoader()
  });
  sessions.bindManager(mgr);

  await mgr.add({ swarmId: "bp21", name: "w-a", brief: "task a" });
  await mgr.add({ swarmId: "bp21", name: "w-b", brief: "task b" });
  sessions.crashExit("swarm-bp21-w-a", 1);
  sessions.crashExit("swarm-bp21-w-b", 1);

  // 1) 单成员唤醒失败（w-a ensure 抛错）时，广播仍继续唤醒 w-b 且 postMessage 不中断
  ensureFailForSession = "swarm-bp21-w-a";
  const promptsBeforeBroadcast = sessions.promptCalls.length;
  const bcRes = await mgr.postMessage({
    swarmId: "bp21",
    agent: "coordinator",
    text: "@w-a @w-b broadcast step 1"
  });
  assert.equal(bcRes.ok, true);
  assert.equal(bcRes.wokeAgents.includes("w-a"), false);
  assert.equal(bcRes.wokeAgents.includes("w-b"), true);
  const newPrompts = sessions.promptCalls.slice(promptsBeforeBroadcast);
  assert.equal(newPrompts.filter((c) => c.sessionId === "swarm-bp21-w-b").length, 1);

  // 2) 并发唤醒同一 stopped 成员 w-a：ensure 异步窗口内第二次仅排队合流，确保仅 spawn/prompt 1 次且不丢第二条消息
  ensureFailForSession = null;
  delayEnsureMs = 30;
  const promptsBeforeConcurrent = sessions.promptCalls.length;
  const ensuresBeforeConcurrent = sessions.ensureCalls.filter((c) => c.sessionId === "swarm-bp21-w-a").length;
  const [p1, p2] = await Promise.all([
    mgr.postMessage({ swarmId: "bp21", agent: "coordinator", text: "@w-a first wake" }),
    mgr.postMessage({ swarmId: "bp21", agent: "coordinator", text: "@w-a second wake" })
  ]);
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  const ensuresForA = sessions.ensureCalls.filter((c) => c.sessionId === "swarm-bp21-w-a").length - ensuresBeforeConcurrent;
  const promptsForA = sessions.promptCalls.slice(promptsBeforeConcurrent).filter((c) => c.sessionId === "swarm-bp21-w-a");
  assert.equal(ensuresForA, 1, "并发唤醒同一成员只允许触发 1 次 ensureManagedSession");
  assert.equal(promptsForA.length, 1, "并发唤醒合流只允许发送 1 次 prompt");
  assert.match(promptsForA[0].message, /first wake/);
  assert.match(promptsForA[0].message, /second wake/);
});

test("SwarmManager 去重 @name brief、截断工具返回 recentBoard 并在协调方退出时自动回收 worker 与挂起 wait", async (t) => {
  const dir = makeTempDir(t, "equaxis-swarm-reclaim-");
  const sessions = createFakeSessionsRegistry();
  const mgr = createSwarmManager({
    projectRoot: dir,
    sessions,
    modelCatalogLoader: createFakeCatalogLoader()
  });
  sessions.bindManager(mgr);

  // 1) brief 已带 @name 前缀时不再重复拼接 @nodup @nodup
  const nodupRes = await mgr.add({
    swarmId: "coord-exit",
    callerSessionId: "coord-main-1",
    name: "nodup",
    brief: "@nodup implement feature",
    title: "Reclaim Test"
  });
  assert.equal(nodupRes.overview.sessionId, "coord-main-1");
  const firstBrief = nodupRes.overview.recentBoard.find((m) => m.agent === "coordinator");
  assert.ok(firstBrief, "应记录首条 brief 消息");
  assert.equal(firstBrief.text.startsWith("@nodup implement"), true);
  assert.equal(firstBrief.text.includes("@nodup @nodup"), false);

  // 2) 超过 10 条 / 超 400 字消息后，add()/setTitle()/killWorker() 返回值中 recentBoard 有界裁剪，getOverview() 保留完整公告
  const longText = `详情：${"x".repeat(520)}`;
  for (let i = 0; i < 12; i += 1) {
    await mgr.postMessage({ swarmId: "coord-exit", agent: "coordinator", text: `${longText}-${i}` });
  }
  const secondAdd = await mgr.add({
    swarmId: "coord-exit",
    callerSessionId: "coord-main-1",
    name: "w-live",
    brief: "run work"
  });
  assert.ok(secondAdd.overview.recentBoard.length <= 10, "工具返回的 recentBoard 应最多 10 条");
  assert.ok(
    secondAdd.overview.recentBoard.every((m) => m.text.length <= 401),
    "工具返回的每条公告正文应裁剪到 <= 401 字符"
  );
  assert.ok(mgr.getOverview("coord-exit").recentBoard.length > 10, "getOverview 供 UI 查看仍返回完整历史公告");

  // 3) 协调方退出时自动取消阻塞中的 swarm_wait 并停止未终止的 worker
  const headSeq = mgr.readBoard({ swarmId: "coord-exit", since: 0 }).head;
  const blockedWait = mgr.swarmWait({
    swarmId: "coord-exit",
    agent: "w-live",
    since: headSeq,
    block: true,
    timeoutMs: 10_000
  });
  await new Promise((r) => setTimeout(r, 15));

  mgr.handleSessionExit("coord-main-1", { reason: "stopped" });
  const waitRes = await blockedWait;
  assert.equal(waitRes.woke, false, "协调方退出后挂起 swarm_wait 必须立刻解除阻塞");
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(sessions.stopCalls.includes("swarm-coord-exit-nodup"), true);
  assert.equal(sessions.stopCalls.includes("swarm-coord-exit-w-live"), true);

  const afterExit = mgr.getOverview("coord-exit");
  assert.equal(afterExit.status, "stopped");
  assert.equal(afterExit.workers.find((w) => w.name === "nodup")?.state, "stopped");
  assert.equal(afterExit.workers.find((w) => w.name === "nodup")?.stoppedReason, "coordinator_exited");
  assert.equal(afterExit.workers.find((w) => w.name === "w-live")?.stoppedReason, "coordinator_exited");

  await mgr.dispose();
});

test("Wave2 swarm regressions: pendingStart switchModel/sync, killWorker completed preservation & cascade-stop, canonical manager key", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { createSwarmRoutes } = await import("../src/hub-daemon/swarm-routes.mjs");
  const { isDependencySatisfied } = await import("../src/swarm/swarm-manager-helpers.mjs");

  const root = makeTempDir(t);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  const linkedWt = path.join(path.dirname(root), `${path.basename(root)}-linked-wt`);
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-canon", linkedWt], { cwd: root });
  t.after(() => {
    try { execFileSync("git", ["worktree", "remove", "--force", linkedWt], { cwd: root }); } catch { /* catch-ok: test cleanup */ }
  });

  const sessions = createFakeSessionsRegistry();
  const mgr = createSwarmManager({
    projectRoot: root,
    sessions,
    modelCatalogLoader: () => [
      { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
      { provider: "openai", id: "gpt-4.1", name: "GPT-4.1" }
    ]
  });
  t.after(() => mgr.dispose());

  // 1) Add chain: a -> b -> c; b and c are pendingStart with no sessionId
  await mgr.add({ swarmId: "dag-kill", name: "a", brief: "step a", model: "openai/gpt-4o" });
  await mgr.add({ swarmId: "dag-kill", name: "b", brief: "step b", dependsOn: ["a"], model: "openai/gpt-4o" });
  await mgr.add({ swarmId: "dag-kill", name: "c", brief: "step c", dependsOn: ["b"], model: "openai/gpt-4o" });
  const bBefore = mgr.getOverview("dag-kill").workers.find((w) => w.name === "b");
  assert.equal(bBefore.pendingStart, true);

  // switchModel on pendingStart worker updates roster model without calling setManagedSessionModel
  const modelCallsBefore = sessions.modelCalls?.length ?? 0;
  const sw = await mgr.switchModel({ swarmId: "dag-kill", name: "b", model: "openai/gpt-4.1" });
  assert.equal(sw.ok, true);
  assert.equal(mgr.getOverview("dag-kill").workers.find((w) => w.name === "b").model, "openai/gpt-4.1");
  assert.equal(mgr.getOverview("dag-kill").workers.find((w) => w.name === "b").modelRef.modelId, "gpt-4.1");
  assert.equal(sessions.modelCalls?.length ?? 0, modelCallsBefore);

  // kill incomplete `a` -> transitively stops `b` and `c` with stoppedReason=dependency_killed
  await mgr.killWorker({ swarmId: "dag-kill", name: "a" });
  const afterKill = mgr.getOverview("dag-kill").workers;
  assert.equal(afterKill.find((w) => w.name === "b").state, "stopped");
  assert.equal(Boolean(afterKill.find((w) => w.name === "b").pendingStart), false);
  assert.equal(afterKill.find((w) => w.name === "b").stoppedReason, "dependency_killed");
  assert.equal(afterKill.find((w) => w.name === "c").state, "stopped");
  assert.equal(Boolean(afterKill.find((w) => w.name === "c").pendingStart), false);
  assert.equal(afterKill.find((w) => w.name === "c").stoppedReason, "dependency_killed");

  // 2) Completed dependency remains satisfied after killWorker
  await mgr.add({ swarmId: "dag-done", name: "done-a", brief: "finish" });
  await mgr.postMessage({ swarmId: "dag-done", agent: "done-a", text: "finished", kind: "done" });
  await mgr.killWorker({ swarmId: "dag-done", name: "done-a" });
  const doneA = mgr.getOverview("dag-done").workers.find((w) => w.name === "done-a");
  assert.equal(doneA.state, "killed");
  assert.equal(doneA.completed, true);
  assert.equal(
    isDependencySatisfied({ store: { getMember: (n) => (n === "done-a" ? doneA : null) } }, "done-a"),
    true
  );

  // 3) swarm-routes keys managers by canonical project root (linked worktree == main repo)
  const routes = createSwarmRoutes({ sessions });
  t.after(() => routes.dispose());
  await routes.handlePost("/swarms/title", { projectRoot: root, swarmId: "canon", title: "Shared Title" });
  const fromWt = await routes.handleGet("/swarms/overview", new URL(`http://127.0.0.1/swarms/overview?projectRoot=${encodeURIComponent(linkedWt)}&swarmId=canon`));
  assert.equal(fromWt.overview?.title, "Shared Title");
});
