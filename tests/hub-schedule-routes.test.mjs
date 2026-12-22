import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-hub-sched-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
function temp(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eq-roadmap-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  return cwd;
}

import { runScheduleTick } from "../src/hub-daemon/schedule-loop.mjs";
import { manageSchedule,readSchedules } from "../src/scheduled-tasks-store.mjs";
import { createGoal,saveGoalState,goalStatePath,loadGoalState } from "../src/goal-state.mjs";
import { acquireFileLease } from "#protocol/file-lease";

test("a restarted runner respects the lease, user gate, token quota and cumulative limit",async t=>{
  const projectRoot=temp(t),home=temp(t),ctx={projectRoot,home,approved:true};
  const make=goalId=>manageSchedule(ctx,{action:"create",prompt:"review",name:"test",schedule:"every 1m",goalId,maxBudgetUsd:1,maxTotalBudgetUsd:1});
  const goal=createGoal({id:"one",objective:"check",quota:{tokenBudget:10}});
  goal.gates.push({status:"open",name:"decision",question:"Continue?"});
  const file=goalStatePath(projectRoot);
  const save=()=>saveGoalState(file,{schemaVersion:1,goals:{one:goal}});
  save();await make(goal.id);
  let count=0;
  const tick=()=>runScheduleTick({home,localOnly:true,executor:async()=>{count++;return {costUsd:1,inputTokens:8,outputTokens:2};}});
  const release=acquireFileLease(path.join(home,"schedule-runner.lock"));
  try{assert.deepEqual(await tick(),[]);}finally{release();}
  await tick();assert.equal(count,0);
  assert.equal(readSchedules(home).tasks[0].pauseReason,"gate_open");
  goal.gates=[];save();await tick();
  assert.equal(loadGoalState(file).goals.one.quota.spentTokens,10);
  assert.equal(readSchedules(home).tasks[0].pauseReason,"budget_exhausted");
  await make(goal.id);await tick();
  assert.equal(readSchedules(home).tasks[1].pauseReason,"quota_exhausted");
  goal.completedAt=new Date().toISOString();save();
  await make(goal.id);await tick();
  assert.equal(readSchedules(home).tasks[2].pauseReason,"goal_completed");
  assert.equal(count,1);
});

test("runScheduleTick computes nextRunAt from finishedAt and removes ephemeral worktrees on timeout/failure", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { resolveProjectRuntimeDir } = await import("#protocol/equaxis-paths");

  const projectRoot = temp(t);
  const home = temp(t);
  execFileSync("git", ["init", "-q"], { cwd: projectRoot });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: projectRoot });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: projectRoot });
  fs.writeFileSync(path.join(projectRoot, "README.md"), "init\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: projectRoot });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: projectRoot });

  // 1) nextRunAt is computed from post-execution finishedAt (not pre-execution `now`)
  await manageSchedule(
    { projectRoot, home, approved: true },
    { action: "create", prompt: "delay check", name: "delay", schedule: "every 1m", maxBudgetUsd: 1, maxTotalBudgetUsd: 5 }
  );
  const pastNow = new Date(Date.now() - 10 * 60_000);
  const beforeExec = Date.now();
  await runScheduleTick({
    home,
    now: pastNow,
    localOnly: true,
    executor: async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { costUsd: 0, inputTokens: 1, outputTokens: 1 };
    }
  });
  const afterExec = Date.now();
  const updated = readSchedules(home).tasks[0];
  const nextMs = Date.parse(updated.nextRunAt);
  assert.ok(nextMs >= beforeExec + 60_000 - 1000, `expected nextRunAt from finishedAt, got ${updated.nextRunAt}`);
  assert.ok(nextMs <= afterExec + 60_000 + 2000);

  // 2) default runTask cleans up ephemeral worktree even when CLI times out / fails
  await manageSchedule(
    { projectRoot, home, approved: true },
    {
      action: "create",
      prompt: "ephemeral test",
      name: "ephemeral",
      schedule: "every 1m",
      isolatedWorktree: true,
      timeoutMs: 120,
      maxBudgetUsd: 1,
      maxTotalBudgetUsd: 5
    }
  );
  await runScheduleTick({ home, now: new Date(Date.now() + 120_000), localOnly: true });
  const wtDir = resolveProjectRuntimeDir(projectRoot, { defaultSubdir: "worktrees" });
  const remaining = fs.existsSync(wtDir) ? fs.readdirSync(wtDir) : [];
  assert.deepEqual(remaining, [], "ephemeral schedule worktree must be removed in finally");
});
