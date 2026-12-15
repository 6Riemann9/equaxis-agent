import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-swarm-worktree-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import {
  DEFAULT_MAX_WORKERS,
  SWARM_WORKER_STATES,
  atomicWriteJson,
  createMemberRecord,
  createRosterStore,
  expandWorkerSpecs,
  listCatalogModels,
  parseModelSpec,
  validateWorkerName
} from "../src/swarm/roster-store.mjs";
import {
  assertMemberKillableWorktree,
  cleanupSwarmWorktree,
  createSwarmWorktree,
  diffSwarmWorktree,
  guardWorktreeBeforeKill,
  mergeSwarmWorktree,
  requireWorktreeMember
} from "../src/swarm/worktree-ops.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@equaxis.local"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Swarm Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src.txt"), "base-line\n", "utf8");
  execFileSync("git", ["add", "README.md", "src.txt"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "chore: initial commit"], { cwd: repoDir, windowsHide: true });
}

test("roster-store 命名校验、分片展开、模型解析与成员工厂", () => {
  assert.deepEqual(SWARM_WORKER_STATES, ["working", "waiting", "stopped", "killed"]);
  assert.equal(validateWorkerName("worker_01"), "worker_01");
  assert.throws(() => validateWorkerName("Worker_01"), /Invalid worker name/i);
  assert.throws(() => validateWorkerName(""), /Invalid worker name/i);
  assert.throws(() => validateWorkerName("coordinator"), /reserved/i);
  assert.throws(() => validateWorkerName("coordinator-helper"), /reserved/i);
  assert.throws(() => validateWorkerName("all"), /reserved/i);
  assert.throws(() => validateWorkerName("bad name!"), /Invalid worker name/i);
  assert.throws(() => validateWorkerName("a".repeat(25)), /Invalid worker name/i);

  const single = expandWorkerSpecs({ name: "parser", brief: "parse AST" });
  assert.deepEqual(single, [{ name: "parser", group: null, brief: "parse AST", sliceTask: null }]);

  const hom = expandWorkerSpecs({ name: "audit", brief: "audit slice", n: 2 });
  assert.deepEqual(
    hom.map((item) => item.name),
    ["audit-1", "audit-2"]
  );

  const sharded = expandWorkerSpecs({
    name: "fix",
    brief: "fix bug",
    tasks: ["auth.ts", "rpc.ts"]
  });
  assert.equal(sharded.length, 2);
  assert.equal(sharded[0].name, "fix-1");
  assert.match(sharded[0].brief, /\[Assigned Slice \(fix-1\)\]: auth\.ts/);
  assert.equal(sharded[1].sliceTask, "rpc.ts");

  assert.throws(() => expandWorkerSpecs({ name: "x", brief: "   " }), /brief/i);
  assert.throws(() => expandWorkerSpecs({ name: "x", brief: "ok", n: 0 }), /Invalid worker pool count/i);
  assert.equal(expandWorkerSpecs({ name: "solo", brief: "ok", tasks: [] })[0].name, "solo");
  assert.throws(() => expandWorkerSpecs({ name: "x", brief: "ok", tasks: ["ok", " "] }), /non-empty string/i);
  assert.throws(
    () => expandWorkerSpecs({ name: "a".repeat(23), brief: "ok", n: 2 }),
    /Invalid worker name/i
  );

  const fakeCatalog = new Map([
    ["openai", new Map([["gpt-5", { name: "GPT-5", reasoning: false }]])],
    ["anthropic", new Map([["claude-sonnet", { name: "Sonnet", reasoning: true }]])]
  ]);
  assert.equal(parseModelSpec("", fakeCatalog), null);
  assert.deepEqual(parseModelSpec("openai/gpt-5", fakeCatalog), {
    provider: "openai",
    modelId: "gpt-5",
    modelLabel: "openai/gpt-5"
  });
  assert.deepEqual(parseModelSpec("claude-sonnet", fakeCatalog), {
    provider: "anthropic",
    modelId: "claude-sonnet",
    modelLabel: "anthropic/claude-sonnet"
  });
  assert.deepEqual(parseModelSpec({ provider: "custom", modelId: "m1" }, fakeCatalog), {
    provider: "custom",
    modelId: "m1",
    modelLabel: "custom/m1"
  });
  assert.throws(() => parseModelSpec("missing-model", fakeCatalog), /not in the model catalog/i);

  const listed = listCatalogModels(fakeCatalog);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 2);
  assert.equal(listed.models[0].modelLabel, "anthropic/claude-sonnet");
  assert.equal(listed.models[0].reasoning, true);

  const rec = createMemberRecord({ name: "dev", brief: "implement feature", depth: 1 });
  assert.equal(rec.name, "dev");
  assert.equal(rec.state, "working");
  assert.equal(rec.workspaceMode, "inherit");
});

test("roster-store 持久化、状态迁移、预算熔断与总览视图", (t) => {
  const repoDir = makeTempDir("equaxis-swarm-roster-");
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const jsonTarget = path.join(repoDir, "nested", "payload.json");
  atomicWriteJson(jsonTarget, { ok: true, n: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonTarget, "utf8")), { ok: true, n: 1 });

  const store = createRosterStore({
    projectRoot: repoDir,
    swarmId: "alpha-1",
    title: "Alpha Swarm",
    maxWorkers: 2,
    maxCostUsd: 1.5
  });

  const initial = store.getRoster();
  assert.equal(initial.title, "Alpha Swarm");
  assert.equal(initial.maxWorkers, 2);
  assert.equal(initial.maxCostUsd, 1.5);

  store.setCoordinatorContext({
    sessionId: "coord-sess",
    sessionFile: "/tmp/coord.jsonl",
    model: { provider: "openai", modelId: "gpt-5" },
    permissionMode: "auto"
  });
  const w1 = store.upsertMember(
    createMemberRecord({
      name: "worker-a",
      parent: "coordinator",
      brief: "task a",
      state: "working",
      workspaceMode: "worktree",
      worktreeBranch: "swarm/alpha-1/worker-a"
    })
  );
  assert.equal(w1.state, "working");

  // killed 状态不可复活（除非显式 _allowRecreate）
  store.upsertMember(createMemberRecord({ name: "worker-b", brief: "task b", state: "waiting" }));
  assert.equal(store.activeWorkerCount(), 2);

  assert.throws(() => store.setMemberState("missing", "waiting"), /Unknown swarm member/i);
  assert.throws(() => store.setMemberState("worker-a", "bad-state"), /Invalid swarm member state/i);

  const parked = store.setMemberState("worker-a", "waiting", { taskSummary: "idle check" });
  assert.equal(parked.state, "waiting");

  store.updateTitleAndPlan({
    title: "Alpha Renamed",
    plan: {
      objective: "Complete all modules",
      threads: [{ title: "Core", status: "done", assignee: "worker-a", summary: "ok" }]
    }
  });
  const cost1 = store.addMemberCost("worker-a", 1.2);
  assert.equal(cost1.totalCostUsd, 1.2);
  assert.equal(cost1.triggered, false);
  const cost2 = store.addMemberCost("worker-b", 0.4);
  assert.equal(cost2.triggered, true);
  assert.equal(store.addMemberCost("worker-a", 0).triggered, true);
  assert.equal(store.setMaxCostUsd(0), null);
  assert.equal(store.setMaxCostUsd(1.0), 1.0);

  const killed = store.setMemberState("worker-b", "killed", {
    killedAt: new Date().toISOString()
  });
  assert.equal(killed.state, "killed");
  assert.throws(() => store.setMemberState("worker-b", "waiting"), /Cannot revive/i);
  assert.throws(
    () => store.upsertMember({ name: "worker-b", state: "waiting", brief: "revive" }),
    /is killed and cannot transition/i
  );
  store.upsertMember({ name: "worker-b", state: "waiting", brief: "reborn", _allowRecreate: true });
  store.setMemberState("worker-b", "killed");

  assert.equal(store.activeWorkerCount(), 1);
  assert.equal(store.listWorkers({ includeKilled: true }).length, 2);
  assert.equal(store.listWorkers({ includeKilled: false }).length, 1);

  const overview = store.buildOverview({ headSeq: 9, recentBoard: [{ seq: 1, text: "hi" }] });
  assert.equal(overview.swarmId, "alpha-1");
  assert.equal(overview.title, "Alpha Renamed");
  assert.equal(overview.headSeq, 9);
  assert.equal(overview.plan.threads.length, 1);
  assert.equal(overview.workers.length, 2);

  const wsEv = store.toWorkspaceUpdateEvent();
  assert.equal(wsEv.kind, "swarm.update");
  assert.equal(wsEv.status, "paused");

  // 从磁盘重新恢复完整状态
  const reloaded = createRosterStore({ projectRoot: repoDir, swarmId: "alpha-1" });
  assert.equal(reloaded.getRoster().title, "Alpha Renamed");
  assert.equal(reloaded.getMember("coordinator")?.modelLabel, "openai/gpt-5");
  assert.equal(reloaded.getPlan().objective, "Complete all modules");
  assert.equal(DEFAULT_MAX_WORKERS, 8);
});

test("worktree-ops 隔离创建、差异对比、kill 守卫、合并/冲突处理与清理", async (t) => {
  const repoDir = makeTempDir("equaxis-swarm-wt-");
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir);

  const store = createRosterStore({ projectRoot: repoDir, swarmId: "wt-test" });
  store.upsertMember(createMemberRecord({ name: "reader", brief: "read only", workspaceMode: "inherit" }));
  assert.throws(() => requireWorktreeMember(store, "missing"), /Unknown swarm worker/i);
  assert.throws(() => requireWorktreeMember(store, "reader"), /does not use an isolated worktree/i);
  assert.equal(await assertMemberKillableWorktree(repoDir, store.getMember("reader")), undefined);

  // .worktreeinclude 配置下的未提交文件应自动同步到隔离 worktree
  fs.writeFileSync(path.join(repoDir, ".worktreeinclude"), "dirty-sync.txt\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "dirty-sync.txt"), "synced-content\n", "utf8");
  const wt = await createSwarmWorktree({
    projectRoot: repoDir,
    swarmId: "wt-test",
    memberName: "coder",
    includeSync: true
  });
  t.after(async () => {
    await cleanupSwarmWorktree({
      projectRoot: repoDir,
      worktreeId: wt.worktreeId,
      branch: wt.branch,
      deleteBranch: true
    }).catch(() => {});
  });

  assert.equal(fs.existsSync(path.join(wt.worktreePath, "dirty-sync.txt")), true);
  assert.equal(wt.branch, "swarm/wt-test/coder");

  store.upsertMember(
    createMemberRecord({
      name: "coder",
      brief: "edit src",
      workspaceMode: "worktree",
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branch
    })
  );
  assert.equal(requireWorktreeMember(store, "coder").name, "coder");

  // 清理同步测试文件以保证后续合并清晰
  fs.rmSync(path.join(repoDir, ".worktreeinclude"), { force: true });
  fs.rmSync(path.join(repoDir, "dirty-sync.txt"), { force: true });
  fs.rmSync(path.join(wt.worktreePath, "dirty-sync.txt"), { force: true });

  // worktree 有未提交改动时 kill guard 返回 allowed=false，assertMemberKillableWorktree 拦截，force=true 放行
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "worker-change\n", "utf8");
  const dirtyGuard = await guardWorktreeBeforeKill({
    projectRoot: repoDir,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    baseBranch: "main"
  });
  assert.equal(dirtyGuard.allowed, false);
  assert.equal(dirtyGuard.dirty, true);
  assert.match(dirtyGuard.reason, /uncommitted changes/i);

  await assert.rejects(
    () => assertMemberKillableWorktree(repoDir, store.getMember("coder"), { force: false }),
    /uncommitted changes/i
  );

  // dryRun 仅预演不改动 main
  const dryRes = await mergeSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    targetBranch: "main",
    dryRun: true
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(fs.existsSync(path.join(repoDir, "feature.txt")), false);

  // 真实 merge（autoCommit 自动提交 worker worktree 改动后合并）
  const mergeRes = await mergeSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    targetBranch: "main",
    mode: "merge",
    autoCommit: true
  });
  assert.equal(mergeRes.merged, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "feature.txt"), "utf8").trim(), "worker-change");

  const guardOk = await guardWorktreeBeforeKill({
    projectRoot: repoDir,
    worktreeId: wt.worktreeId,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    baseBranch: "main"
  });
  assert.equal(guardOk.allowed, true);
  assert.equal(guardOk.dirty, false);

  // 第二个 worktree 测试未合并提交守卫、diffSwarmWorktree、合并冲突
  const wt2 = await createSwarmWorktree({
    projectRoot: repoDir,
    swarmId: "wt-test",
    memberName: "squasher",
    includeSync: false
  });
  fs.writeFileSync(path.join(wt2.worktreePath, "src.txt"), "worker-line\n", "utf8");
  execFileSync("git", ["add", "src.txt"], { cwd: wt2.worktreePath, windowsHide: true });
  execFileSync("git", ["commit", "-m", "feat: update src"], { cwd: wt2.worktreePath, windowsHide: true });

  const diffRes = await diffSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt2.worktreeId,
    worktreePath: wt2.worktreePath,
    baseBranch: "main"
  });
  assert.match(diffRes.stat, /src\.txt/);
  assert.match(diffRes.patch, /worker-line/);

  const unmergedGuard = await guardWorktreeBeforeKill({
    projectRoot: repoDir,
    worktreeId: wt2.worktreeId,
    worktreePath: wt2.worktreePath,
    branch: wt2.branch,
    baseBranch: "main"
  });
  assert.equal(unmergedGuard.allowed, false);
  assert.equal(unmergedGuard.hasUnmergedCommits, true);
  assert.match(unmergedGuard.reason, /unmerged commit/i);

  const forcedGuard = await guardWorktreeBeforeKill({
    projectRoot: repoDir,
    worktreeId: wt2.worktreeId,
    worktreePath: wt2.worktreePath,
    branch: wt2.branch,
    baseBranch: "main",
    force: true
  });
  assert.equal(forcedGuard.forced, true);
  assert.equal(forcedGuard.allowed, true);

  fs.writeFileSync(path.join(repoDir, "src.txt"), "main-conflict-line\n", "utf8");
  execFileSync("git", ["add", "src.txt"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "chore: conflict on main"], { cwd: repoDir, windowsHide: true });

  const conflictRes = await mergeSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt2.worktreeId,
    worktreePath: wt2.worktreePath,
    branch: wt2.branch,
    targetBranch: "main",
    mode: "merge"
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.merged, false);
  assert.equal(conflictRes.conflicted, true);
  assert.ok(conflictRes.conflictedFiles.includes("src.txt"));

  // 第三个 worktree 测试 squash 模式与 beforeMerge 抛错拦截
  const wt3 = await createSwarmWorktree({
    projectRoot: repoDir,
    swarmId: "wt-test",
    memberName: "sq2",
    includeSync: false
  });
  fs.writeFileSync(path.join(wt3.worktreePath, "squash.txt"), "squashed\n", "utf8");
  execFileSync("git", ["add", "squash.txt"], { cwd: wt3.worktreePath, windowsHide: true });
  execFileSync("git", ["commit", "-m", "feat: squash piece"], { cwd: wt3.worktreePath, windowsHide: true });

  await assert.rejects(
    () =>
      mergeSwarmWorktree({
        projectRoot: repoDir,
        worktreeId: wt3.worktreeId,
        worktreePath: wt3.worktreePath,
        branch: wt3.branch,
        beforeMerge: () => {
          throw new Error("dirty target rejected");
        }
      }),
    /dirty target rejected/
  );

  const sqRes = await mergeSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt3.worktreeId,
    worktreePath: wt3.worktreePath,
    branch: wt3.branch,
    targetBranch: "main",
    mode: "squash",
    commitMessage: "feat: squash merged wt3"
  });
  assert.equal(sqRes.merged, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "squash.txt"), "utf8").trim(), "squashed");

  await cleanupSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt.worktreeId,
    branch: wt.branch,
    deleteBranch: true
  });
  assert.equal(fs.existsSync(wt.worktreePath), false);
  await cleanupSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt2.worktreeId,
    branch: wt2.branch,
    deleteBranch: true
  });
  await cleanupSwarmWorktree({
    projectRoot: repoDir,
    worktreeId: wt3.worktreeId,
    branch: wt3.branch,
    deleteBranch: true
  });

  await assert.rejects(
    () =>
      createSwarmWorktree({
        projectRoot: repoDir,
        swarmId: "wt-test",
        memberName: "bad",
        execImpl: () => {
          throw new Error("git binary missing");
        }
      }),
    /requires a Git repository/i
  );
  await assert.rejects(
    () =>
      mergeSwarmWorktree({
        projectRoot: repoDir,
        worktreeId: "nonexistent",
        branch: ""
      }),
    /source|branch|worktree|missing/i
  );
});
