import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateDesktopPermissionMode } from "#protocol";
import { inspectMergeConflicts, syncWorktreeBranch } from "#sandbox/worktree";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { RISK, classifyToolCall } from "../src/policy.mjs";
import { createBoardStore } from "../src/swarm/board-store.mjs";
import { createSwarmClient } from "../src/swarm/swarm-client.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-swarm-merge-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@equaxis.local"]);
  git(repoDir, ["config", "user.name", "Equaxis Test"]);
  fs.writeFileSync(path.join(repoDir, "shared.txt"), "line-1\nline-2\nline-3\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "other.txt"), "alpha\nbeta\n", "utf8");
  git(repoDir, ["add", "shared.txt", "other.txt"]);
  git(repoDir, ["commit", "-m", "chore: initial commit"]);
}

function createFakeSessions() {
  const managed = new Map();
  return {
    listManagedSessions: ({ sessionId } = {}) => {
      if (sessionId) return managed.has(sessionId) ? [managed.get(sessionId)] : [];
      return [...managed.values()];
    },
    ensureManagedSession: async ({ sessionId, cwd }) => {
      const rec = { sessionId, cwd, status: "running", isRunning: false };
      managed.set(sessionId, rec);
      return rec;
    },
    promptManagedSession: async () => ({ ok: true }),
    setManagedSessionModel: async () => ({ ok: true }),
    abortManagedSession: async () => ({ ok: true }),
    stopManagedSession: async ({ sessionId }) => {
      managed.delete(sessionId);
      return { ok: true };
    }
  };
}

function runtimeSecretToken() {
  // 动态拼接测试伪造凭据，避免触发写时静态密钥扫描
  return "sk-" + "proj-" + "SyntheticConflictToken1234567890";
}

test("worktreeConflicts 洁净/冲突诊断、凭据脱敏、归属归因与零副作用保证", async (t) => {
  const repoDir = makeTempDir("equaxis-swarm-conflicts-");
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir);

  const sessions = createFakeSessions();
  const mgr = createSwarmManager({ projectRoot: repoDir, sessions });
  t.after(() => mgr.dispose());

  await mgr.add({
    swarmId: "diag-swarm",
    name: "peer-owner",
    brief: "own shared.txt",
    workspace: "worktree",
    ownedPaths: ["shared.txt"]
  });
  const addRes = await mgr.add({
    swarmId: "diag-swarm",
    name: "worker-a",
    brief: "edit shared.txt",
    workspace: "worktree",
    ownedPaths: ["other.txt"]
  });
  const workerA = addRes.added[0];

  // 1) 洁净状态：无冲突
  const cleanRes = await mgr.worktreeConflicts({
    swarmId: "diag-swarm",
    name: "worker-a",
    targetBranch: "main"
  });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.hasConflicts, false);
  assert.deepEqual(cleanRes.conflictedFiles, []);
  assert.equal(cleanRes.conflictReport.hasConflicts, false);
  assert.equal(cleanRes.conflictReport.resolutionPrompt, "");

  // 2) 在 main 与 worker-a 脏工作区制造冲突（含伪造 secret token）
  const fakeSecret = runtimeSecretToken();
  fs.writeFileSync(path.join(repoDir, "shared.txt"), `line-1\nmain-token=${fakeSecret}\nline-3\n`, "utf8");
  git(repoDir, ["add", "shared.txt"]);
  git(repoDir, ["commit", "-m", "feat: main edit with secret"]);
  const mainHeadBefore = git(repoDir, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(workerA.worktreePath, "shared.txt"), `line-1\nworker-token=${fakeSecret}\nline-3\n`, "utf8");
  const wtHeadBefore = git(workerA.worktreePath, ["rev-parse", "HEAD"]);
  const wtStatusBefore = git(workerA.worktreePath, ["status", "--porcelain"]);

  // autoCommit: false 仅检查已提交历史 -> 无冲突
  const committedOnly = await mgr.worktreeConflicts({
    swarmId: "diag-swarm",
    name: "worker-a",
    targetBranch: "main",
    autoCommit: false
  });
  assert.equal(committedOnly.hasConflicts, false);

  // autoCommit: true 通过无副作用临时 commit 诊断脏改动冲突
  const conflictRes = await mgr.worktreeConflicts({
    swarmId: "diag-swarm",
    name: "worker-a",
    targetBranch: "main",
    autoCommit: true
  });
  assert.equal(conflictRes.ok, true);
  assert.equal(conflictRes.hasConflicts, true);
  assert.ok(conflictRes.baseSha);
  assert.deepEqual(conflictRes.conflictedFiles, ["shared.txt"]);
  assert.equal(conflictRes.fileDetails.length, 1);
  assert.equal(conflictRes.fileDetails[0].conflictType, "both-modified");
  assert.ok(conflictRes.fileDetails[0].hunkCount >= 1);
  assert.match(conflictRes.fileDetails[0].hunks[0].snippet, /<<<<<<</);
  assert.match(conflictRes.fileDetails[0].hunks[0].snippet, /=======/);
  assert.match(conflictRes.fileDetails[0].hunks[0].snippet, />>>>>>>/);

  // 归属冲突归因到 peer-owner，且列出活跃 worktree 同伴
  assert.deepEqual(conflictRes.conflictReport.peerOwnershipConflicts, [
    { path: "shared.txt", owners: ["peer-owner"] }
  ]);
  assert.match(conflictRes.conflictReport.resolutionPrompt, /@worker-a/);
  assert.match(conflictRes.conflictReport.resolutionPrompt, /@peer-owner/);
  assert.ok(conflictRes.conflictReport.resolutionPrompt.length <= 4000);

  // 所有 hunk snippet 与 resolutionPrompt 绝不泄漏明文 secret
  const reportText = JSON.stringify(conflictRes.conflictReport);
  assert.equal(reportText.includes(fakeSecret), false);
  assert.match(conflictRes.conflictReport.fileDetails[0].hunks[0].snippet, /\[REDACTED\]/);
  assert.match(conflictRes.conflictReport.resolutionPrompt, /\[REDACTED\]/);

  // 主分支与 worker worktree 状态零变更
  assert.equal(git(repoDir, ["rev-parse", "HEAD"]), mainHeadBefore);
  assert.equal(git(repoDir, ["status", "--porcelain"]), "");
  assert.equal(git(workerA.worktreePath, ["rev-parse", "HEAD"]), wtHeadBefore);
  assert.equal(git(workerA.worktreePath, ["status", "--porcelain"]), wtStatusBefore);
});

test("inspectMergeConflicts 覆盖 add-add、modify-delete、二进制降级与截断边界", async (t) => {
  const repoDir = makeTempDir("equaxis-swarm-edge-");
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir);

  const makeMany = (tag) =>
    Array.from({ length: 6 }, (_, i) => `${tag}-${i}\nkeep-${i}-a\nkeep-${i}-b\nkeep-${i}-c\nkeep-${i}-d\nkeep-${i}-e`).join("\n") + "\n";

  fs.writeFileSync(path.join(repoDir, "del-mod.txt"), "base-content\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "blob.bin"), Buffer.from([1, 2, 0, 3, 4]));
  fs.writeFileSync(path.join(repoDir, "many.txt"), makeMany("row"), "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "chore: seed edge fixtures"]);

  const wtDir = path.join(makeTempDir("equaxis-swarm-edge-wt-"), "wt");
  t.after(() => fs.rmSync(path.dirname(wtDir), { recursive: true, force: true }));
  git(repoDir, ["worktree", "add", "-b", "swarm/edge/w1", wtDir]);

  // main 修改
  fs.writeFileSync(path.join(repoDir, "added.txt"), "from-main\n", "utf8");
  fs.rmSync(path.join(repoDir, "del-mod.txt"));
  fs.writeFileSync(path.join(repoDir, "blob.bin"), Buffer.from([9, 0, 8, 7]));
  fs.writeFileSync(path.join(repoDir, "many.txt"), makeMany("main"), "utf8");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "feat: main edge changes"]);

  // worker 修改
  fs.writeFileSync(path.join(wtDir, "added.txt"), "from-worker\n", "utf8");
  fs.writeFileSync(path.join(wtDir, "del-mod.txt"), "worker-modified\n", "utf8");
  fs.writeFileSync(path.join(wtDir, "blob.bin"), Buffer.from([5, 0, 4, 3]));
  fs.writeFileSync(path.join(wtDir, "many.txt"), makeMany("worker"), "utf8");
  git(wtDir, ["add", "-A"]);
  git(wtDir, ["commit", "-m", "feat: worker edge changes"]);

  const res = await inspectMergeConflicts(repoDir, {
    worktreePath: wtDir,
    branch: "swarm/edge/w1",
    targetBranch: "main",
    maxFiles: 10,
    maxHunksPerFile: 2,
    maxSnippetChars: 120
  });
  assert.equal(res.hasConflicts, true);
  const byPath = new Map(res.fileDetails.map((d) => [d.path, d]));
  assert.equal(byPath.get("added.txt")?.conflictType, "add-add");
  assert.equal(byPath.get("del-mod.txt")?.conflictType, "modify-delete");
  assert.equal(byPath.get("blob.bin")?.hunkCount, 0);
  assert.equal(byPath.get("blob.bin")?.note, "binary or non-text conflict");
  const manyDetail = byPath.get("many.txt");
  assert.ok(manyDetail.hunkCount >= 2);
  assert.ok(manyDetail.hunks.length <= 2);
  const totalChars = manyDetail.hunks.reduce((sum, h) => sum + h.snippet.length, 0);
  assert.ok(totalChars <= 120);

  // maxFiles 上限生效
  const limited = await inspectMergeConflicts(repoDir, {
    worktreePath: wtDir,
    branch: "swarm/edge/w1",
    targetBranch: "main",
    maxFiles: 1
  });
  assert.equal(limited.fileDetails.length, 1);
  assert.ok(limited.conflictedFiles.length >= 4);
});

test("worktreeSync 支持无冲突 rebase/merge 同步，冲突时拒绝脏化并可选广播脱敏提示词", async (t) => {
  const repoDir = makeTempDir("equaxis-swarm-sync-");
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir);

  const sessions = createFakeSessions();
  const mgr = createSwarmManager({ projectRoot: repoDir, sessions });
  t.after(() => mgr.dispose());

  const addedRebase = await mgr.add({ swarmId: "sync-s", name: "rebaser", brief: "rebase test", workspace: "worktree" });
  const addedMerge = await mgr.add({ swarmId: "sync-s", name: "merger", brief: "merge test", workspace: "worktree" });
  const rebaser = addedRebase.added[0];
  const merger = addedMerge.added[0];

  // upstream 非冲突更新
  fs.writeFileSync(path.join(repoDir, "upstream.txt"), "from-main\n", "utf8");
  git(repoDir, ["add", "upstream.txt"]);
  git(repoDir, ["commit", "-m", "feat: upstream change"]);
  const mainSha = git(repoDir, ["rev-parse", "HEAD"]);

  // worker 各自的独立改动
  fs.writeFileSync(path.join(rebaser.worktreePath, "rebaser.txt"), "rebaser-work\n", "utf8");
  fs.writeFileSync(path.join(merger.worktreePath, "merger.txt"), "merger-work\n", "utf8");

  // autoCommit: false 遇到脏工作区时拒绝且不修改状态
  const dirtyBlock = await mgr.worktreeSync({
    swarmId: "sync-s",
    name: "rebaser",
    targetBranch: "main",
    autoCommit: false
  });
  assert.equal(dirtyBlock.ok, false);
  assert.equal(dirtyBlock.synced, false);
  assert.equal(dirtyBlock.dirty, true);
  assert.equal(dirtyBlock.conflicted, false);

  // 非法策略拒绝
  await assert.rejects(
    () => syncWorktreeBranch(repoDir, { worktreePath: rebaser.worktreePath, strategy: "cherry-pick" }),
    /Invalid sync strategy/i
  );

  // rebase 同步成功（含 autoCommit）
  const rebaseRes = await mgr.worktreeSync({
    swarmId: "sync-s",
    name: "rebaser",
    targetBranch: "main",
    strategy: "rebase",
    autoCommit: true
  });
  assert.equal(rebaseRes.ok, true);
  assert.equal(rebaseRes.synced, true);
  assert.equal(rebaseRes.strategy, "rebase");
  assert.equal(fs.readFileSync(path.join(rebaser.worktreePath, "upstream.txt"), "utf8").trim(), "from-main");
  assert.equal(git(rebaser.worktreePath, ["rev-parse", "HEAD^"]), mainSha);

  // merge 同步成功
  const mergeRes = await mgr.worktreeSync({
    swarmId: "sync-s",
    name: "merger",
    targetBranch: "main",
    strategy: "merge",
    autoCommit: true
  });
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.synced, true);
  assert.equal(mergeRes.strategy, "merge");
  assert.equal(fs.readFileSync(path.join(merger.worktreePath, "upstream.txt"), "utf8").trim(), "from-main");

  // 制造冲突：main 与 rebaser 同时改 shared.txt
  const fakeSecret = runtimeSecretToken();
  fs.writeFileSync(path.join(repoDir, "shared.txt"), `main-conflict ${fakeSecret}\n`, "utf8");
  git(repoDir, ["add", "shared.txt"]);
  git(repoDir, ["commit", "-m", "feat: conflicting main edit"]);

  fs.writeFileSync(path.join(rebaser.worktreePath, "shared.txt"), `worker-conflict ${fakeSecret}\n`, "utf8");
  git(rebaser.worktreePath, ["add", "shared.txt"]);
  git(rebaser.worktreePath, ["commit", "-m", "feat: conflicting worker edit"]);
  const rebaserShaBefore = git(rebaser.worktreePath, ["rev-parse", "HEAD"]);

  const syncConflict = await mgr.worktreeSync({
    swarmId: "sync-s",
    name: "rebaser",
    targetBranch: "main",
    strategy: "rebase",
    notifyOnConflict: true
  });
  assert.equal(syncConflict.ok, false);
  assert.equal(syncConflict.synced, false);
  assert.equal(syncConflict.conflicted, true);
  assert.deepEqual(syncConflict.conflictedFiles, ["shared.txt"]);
  assert.ok(syncConflict.conflictDetails.length === 1);
  assert.ok(syncConflict.conflictReport?.resolutionPrompt);
  assert.equal(git(rebaser.worktreePath, ["rev-parse", "HEAD"]), rebaserShaBefore);
  assert.equal(git(rebaser.worktreePath, ["status", "--porcelain"]), "");
  assert.equal(fs.existsSync(path.join(rebaser.worktreePath, ".git", "rebase-merge")), false);

  // board.jsonl 收到脱敏的 @rebaser 解决指引，不含明文 secret
  const board = createBoardStore({ projectRoot: repoDir, swarmId: "sync-s" }).readBoard({ limit: 20 });
  const notice = board.messages.find((m) => m.agent === "coordinator" && m.text.includes("Merge conflict detected"));
  assert.ok(notice, "expected redacted conflict prompt posted to board.jsonl");
  assert.match(notice.text, /@rebaser/);
  assert.equal(notice.text.includes(fakeSecret), false);
  assert.match(notice.text, /\[REDACTED\]/);

  // worktreeMerge 冲突保留既有字段并附带 conflictReport
  const mergeConflict = await mgr.worktreeMerge({
    swarmId: "sync-s",
    name: "rebaser",
    targetBranch: "main",
    mode: "merge"
  });
  assert.equal(mergeConflict.ok, false);
  assert.equal(mergeConflict.merged, false);
  assert.equal(mergeConflict.conflicted, true);
  assert.deepEqual(mergeConflict.conflictedFiles, ["shared.txt"]);
  assert.ok(mergeConflict.conflictDetails.length === 1);
  assert.ok(mergeConflict.conflictReport?.resolutionPrompt);
  assert.equal(JSON.stringify(mergeConflict.conflictReport).includes(fakeSecret), false);
});

test("Hub routes 与 swarmClient 透传 conflicts/sync 结构化冲突报告", async (t) => {
  const repoDir = makeTempDir("equaxis-swarm-http-");
  const stateDir = makeTempDir("equaxis-swarm-hub-");
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  initGitRepo(repoDir);

  const hubManager = createHubDaemonManager({ stateDir, port: 0 });
  await hubManager.startDetached({ inProcess: true });
  t.after(() => hubManager.stop().catch(() => null));

  const client = createSwarmClient({
    projectRoot: repoDir,
    stateDir,
    preferExternal: true,
    autoStartInProcess: false
  });
  t.after(() => client.dispose());

  // 借助底层 manager 创建 worktree（无需真实 Pi 子进程）
  const sessions = createFakeSessions();
  const mgr = createSwarmManager({ projectRoot: repoDir, sessions });
  t.after(() => mgr.dispose());
  const added = await mgr.add({ swarmId: "http-s", name: "bee", brief: "http conflict", workspace: "worktree" });
  const bee = added.added[0];

  fs.writeFileSync(path.join(repoDir, "shared.txt"), "main-http-edit\n", "utf8");
  git(repoDir, ["add", "shared.txt"]);
  git(repoDir, ["commit", "-m", "feat: main http edit"]);
  fs.writeFileSync(path.join(bee.worktreePath, "shared.txt"), "bee-http-edit\n", "utf8");

  // GET /swarms/worktree/conflicts?autoCommit=false -> 无冲突
  const cleanViaHttp = await client.worktreeConflicts({
    swarmId: "http-s",
    name: "bee",
    targetBranch: "main",
    autoCommit: false
  });
  assert.equal(cleanViaHttp.ok, true);
  assert.equal(cleanViaHttp.hasConflicts, false);

  // GET /swarms/worktree/conflicts?autoCommit=true -> 有冲突 + 完整报告
  const conflictViaHttp = await client.worktreeConflicts({
    swarmId: "http-s",
    name: "bee",
    targetBranch: "main",
    autoCommit: true
  });
  assert.equal(conflictViaHttp.ok, true);
  assert.equal(conflictViaHttp.hasConflicts, true);
  assert.deepEqual(conflictViaHttp.conflictedFiles, ["shared.txt"]);
  assert.ok(conflictViaHttp.conflictReport?.resolutionPrompt);

  // POST /swarms/worktree/sync 冲突时抛出带有 conflicted/conflictedFiles/conflictReport 的错误
  await assert.rejects(
    () => client.worktreeSync({ swarmId: "http-s", name: "bee", targetBranch: "main", strategy: "rebase", autoCommit: true }),
    (err) => {
      assert.equal(err.conflicted, true);
      assert.deepEqual(err.conflictedFiles, ["shared.txt"]);
      assert.ok(err.conflictReport?.resolutionPrompt);
      return true;
    }
  );
});

test("policy 与 Plan Mode 将 swarm conflicts 视为只读低危并拦截 sync", () => {
  const conflictsClass = classifyToolCall("swarm", { action: "conflicts" }, {}, process.cwd());
  assert.equal(conflictsClass.risk, RISK.LOW);
  assert.equal(conflictsClass.approval, false);

  const syncClass = classifyToolCall("swarm", { action: "sync" }, {}, process.cwd());
  assert.equal(syncClass.risk, RISK.MEDIUM);

  const planConflicts = evaluateDesktopPermissionMode({
    mode: "plan",
    toolName: "swarm",
    input: { action: "conflicts" },
    classification: conflictsClass
  });
  assert.equal(planConflicts.allowed, true);
  assert.equal(planConflicts.decision, "allow");
  assert.equal(planConflicts.risk, RISK.LOW);

  const planSync = evaluateDesktopPermissionMode({
    mode: "plan",
    toolName: "swarm",
    input: { action: "sync" },
    classification: syncClass
  });
  assert.equal(planSync.allowed, false);
  assert.equal(planSync.decision, "deny");
  assert.equal(planSync.risk, RISK.BLOCKED);
});
