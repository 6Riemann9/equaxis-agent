import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-wave4-orch-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { acquireFileLease, withFileLease, withFileLeaseSync } from "#protocol/file-lease";
import { createGoalStore, goalStatePath, loadGoalState, saveGoalState } from "../src/goal-state.mjs";
import { buildHandoffPacket, formatHandoffContext, handoffPacketPath, loadHandoffPacket, saveHandoffPacket } from "../src/handoff-packet.mjs";
import { runScheduleTick } from "../src/hub-daemon/schedule-loop.mjs";
import { testResult } from "../src/repair-context.mjs";
import { buildPacket, completionIssues } from "../src/repair-review.mjs";
import { manageSchedule, readSchedules } from "../src/scheduled-tasks-store.mjs";
import { createTaskStore, formatTaskRecitation } from "../src/task-store.mjs";

function mkTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("Wave 4: task-acceptance breaks spill deadlock, supports monorepo cwd, go no-tests guard, ruledOut append, SHA-256 stamp, and multi-hop stale cascade", (t) => {
  const cwd = mkTempDir(t, "eq-wave4-acc-");
  fs.mkdirSync(path.join(cwd, "packages", "sub"), { recursive: true });
  const srcFile = path.join(cwd, "packages", "sub", "calc.mjs");
  fs.writeFileSync(srcFile, "export const x = 1;\n");

  const store = createTaskStore({ projectRoot: cwd, sessionId: "w4", syncGoal: false });
  store.writeTodos({
    items: [
      {
        id: "t1",
        title: "Build calc",
        criteria: "pass sub tests",
        cwd: "packages/sub",
        files: ["packages/sub/calc.mjs"],
        verify: "node --test calc.test.mjs",
        ruledOut: ["hyp-1"]
      },
      { id: "t2", title: "Wire service", blockedBy: ["t1"] },
      { id: "t3", title: "Wire UI", blockedBy: ["t2"] }
    ]
  });

  // 1) ruledOut 追加合并而不覆盖先前条目
  store.updateTask({ id: "t1", ruledOut: ["hyp-2"] });
  assert.deepEqual(store.getGraph().items[0].acceptance.ruledOut, ["hyp-1", "hyp-2"]);

  // 2) 大输出溢写事件附带 equaxisTestVerdict + 2>&1 尾缀，不再一刀切判 inconclusive
  const callEvt = {
    toolCallId: "tc-spill-1",
    toolName: "bash",
    input: { command: "node --test calc.test.mjs 2>&1", cwd: "packages/sub" }
  };
  const ticket = store.beginTest(callEvt);
  assert.ok(ticket, "beginTest must match monorepo cwd + 2>&1 command");
  store.finishTest(
    {
      ...callEvt,
      isError: true,
      content: [{ type: "text", text: "[context-hygiene] 工具输出超限..." }],
      details: {
        contextHygieneSpilled: true,
        spilledOutputPath: path.join(cwd, "fake.log"),
        equaxisExecution: { exitCode: 1 },
        equaxisTestVerdict: {
          cmd: callEvt.input.command,
          keys: ["node --test calc.test.mjs"],
          failed: true,
          incomplete: false,
          names: ["calc adds numbers"],
          summary: false,
          exitCode: 1,
          failureDigest: "AssertionError: 1 !== 2"
        }
      }
    },
    ticket
  );
  const failedRes = store.getGraph().items[0].acceptance.result;
  assert.equal(failedRes.status, "failed");
  assert.equal(failedRes.exitCode, 1);
  assert.deepEqual(failedRes.failedTests, ["calc adds numbers"]);
  assert.match(failedRes.failureDigest, /AssertionError/);

  // 3) 通过的溢写测试可直接判 passed
  const passCall = { toolCallId: "tc-spill-2", toolName: "bash", input: { command: "node --test calc.test.mjs", cwd: "packages/sub" } };
  const passTicket = store.beginTest(passCall);
  store.finishTest(
    {
      ...passCall,
      isError: false,
      content: [{ type: "text", text: "[context-hygiene] spilled" }],
      details: {
        contextHygieneSpilled: true,
        equaxisExecution: { exitCode: 0 },
        equaxisTestVerdict: {
          cmd: passCall.input.command,
          keys: ["node --test calc.test.mjs"],
          failed: false,
          incomplete: false,
          names: [],
          summary: true,
          exitCode: 0
        }
      }
    },
    passTicket
  );
  assert.equal(store.getGraph().items[0].acceptance.result.status, "passed");
  store.updateTask({ id: "t1", status: "completed" });

  // 4) 内容不变仅 touch 时间戳（utimesSync）绝不能误报 stale
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(srcFile, future, future);
  assert.equal(store.load().items[0].acceptance.result.status, "passed", "content SHA-256 stamp must resist metadata-only touches");

  // 5) 多跳 stale 级联暂停：t1 完成后 t2 完成、t3 in_progress；一旦修改 calc.mjs，t1 变 stale/pending 且二跳依赖 t3 自动暂停为 blocked
  store.updateTask({ id: "t2", status: "completed" });
  store.updateTask({ id: "t3", status: "in_progress" });
  fs.writeFileSync(srcFile, "export const x = 2;\n");
  const afterEdit = store.load();
  assert.equal(afterEdit.items[0].acceptance.result.status, "stale");
  assert.equal(afterEdit.items[0].status, "pending");
  assert.equal(afterEdit.items[2].status, "blocked", "2-hop dependent t3 in_progress must pause to blocked");

  // 6) go test [no tests to run] 不能假阳性 passed；tsc --noEmit 退出码 0 判通过
  const goEmpty = testResult("go test ./...", "?   github.com/acme/x\t[no tests to run]\nok  github.com/acme/y 0.01s\n", false, "bash");
  assert.equal(goEmpty.incomplete, true, "go test [no tests to run] must be inconclusive, not passed");
  const tscOk = testResult("tsc --noEmit", "", false, "bash");
  assert.equal(tscOk.failed, false);
  assert.equal(tscOk.incomplete, false);
});

test("Wave 4: task-store cancelled prerequisite unlocks dependents and formatTaskRecitation respects 6KB cap", (t) => {
  const cwd = mkTempDir(t, "eq-wave4-dag-");
  const store = createTaskStore({ projectRoot: cwd, sessionId: "dag", syncGoal: false });
  store.writeTodos({
    items: [
      { id: "a", title: "Optional spike", status: "pending" },
      { id: "b", title: "Main work", blockedBy: ["a"] }
    ]
  });
  const res = store.updateTask({ id: "a", status: "cancelled" });
  assert.deepEqual(res.unlockedIds, ["b"]);
  assert.equal(res.graph.items[1].status, "pending");

  // 大任务图复诵硬预算 <= 6144 字节
  const many = Array.from({ length: 40 }, (_, i) => ({
    id: `m-${i}`,
    title: `Milestone step ${i} ${"detail ".repeat(18)}`,
    status: i === 0 ? "in_progress" : "pending"
  }));
  const rec = formatTaskRecitation({ objective: "Big migration", items: many }, { maxBytes: 2048 });
  assert.ok(Buffer.byteLength(rec, "utf8") <= 2200);
  assert.match(rec, /m-0:/);
  assert.match(rec, /more unfinished task/);
});

test("Wave 4: repair-review tracks multi_edit and packs multi-file diffs by per-file budget", () => {
  const hugeFirstFile = "diff --git a/package-lock.json b/package-lock.json\n" + "+lockline\n".repeat(3000);
  const criticalSecondFile = "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-old\n+export const CRITICAL_FIX = true;\n";
  const run = {
    prompt: "Fix auth bug",
    records: [
      {
        index: 1,
        tool: "multi_edit",
        changed: true,
        error: false,
        cmd: "",
        out: "ok",
        args: { files: [{ path: "src/auth.ts", edits: [{ oldText: "old", newText: "// TODO: incomplete" }] }] }
      },
      {
        index: 2,
        tool: "bash",
        changed: false,
        error: false,
        cmd: "git diff",
        out: hugeFirstFile + "\n" + criticalSecondFile,
        args: { command: "git diff" }
      }
    ]
  };
  const packet = buildPacket(run);
  assert.match(packet.patch, /CRITICAL_FIX/, "second file must survive per-file diff budget instead of being truncated by huge lockfile");

  // 无 git diff 时 multi_edit 的改动也能被 completionIssues 检查到新增 TODO
  const multiOnlyRun = { ...run, records: [run.records[0]] };
  const issues = completionIssues(multiOnlyRun);
  assert.ok(issues.some((i) => /TODO/.test(i)));
});

test("Wave 4: goal-state reloads before write, HandoffPacket persists continuity, and schedule-loop does not permanently disable on single-run maxBudgetUsd", async (t) => {
  const cwd = mkTempDir(t, "eq-wave4-goal-");
  const home = mkTempDir(t, "eq-wave4-home-");

  // 1) goal-state 并发外部写入不再被内存缓存覆写撕裂
  const storeA = createGoalStore({ projectRoot: cwd });
  const storeB = createGoalStore({ projectRoot: cwd });
  storeA.activateGoal({ id: "g1", objective: "Initial objective" });
  storeB.updateGoal("g1", { nextAction: "Step from B" });
  storeA.appendEvidence("g1", { kind: "test", detail: "Pass from A" });
  const onDisk = loadGoalState(goalStatePath(cwd));
  assert.equal(onDisk.goals.g1.nextAction, "Step from B", "storeA write must not clobber storeB update");
  assert.equal(onDisk.goals.g1.evidence.length, 1);

  // 2) schedule-loop: maxBudgetUsd=1, maxTotalBudgetUsd=5，首轮花 1 USD 不应永久停用，并生成 HandoffPacket 注入第 2 轮
  await manageSchedule(
    { projectRoot: cwd, home, approved: true },
    {
      action: "create",
      name: "multi-run",
      prompt: "Continue migration",
      schedule: "every 1m",
      maxBudgetUsd: 1,
      maxTotalBudgetUsd: 5
    }
  );
  const seenPrompts = [];
  const t0 = new Date("2026-12-12T10:00:00.000Z");
  await runScheduleTick({
    home,
    now: t0,
    localOnly: true,
    executor: async (task) => {
      seenPrompts.push(task.effectivePrompt);
      return { costUsd: 1, inputTokens: 100, outputTokens: 50, summary: "Finished phase 1 cleanly" };
    }
  });
  const afterRun1 = readSchedules(home).tasks[0];
  assert.equal(afterRun1.enabled, true, "single-run hitting maxBudgetUsd with remaining maxTotalBudgetUsd must NOT permanently disable task");
  assert.equal(afterRun1.runCount, 1);

  const hPath = handoffPacketPath(cwd, `schedule-${afterRun1.id}`);
  const pkt = loadHandoffPacket(hPath);
  assert.ok(pkt);
  assert.match(pkt.lastSummary, /Finished phase 1 cleanly/);

  // 2 分钟后第 2 轮应自动收到上一轮 HandoffPacket 摘要
  const t1 = new Date("2026-12-12T10:02:00.000Z");
  await runScheduleTick({
    home,
    now: t1,
    localOnly: true,
    executor: async (task) => {
      seenPrompts.push(task.effectivePrompt);
      return { costUsd: 0.5, inputTokens: 50, outputTokens: 20, summary: "Finished phase 2" };
    }
  });
  assert.equal(seenPrompts.length, 2);
  assert.match(seenPrompts[1], /<equaxis_handoff_packet>/);
  assert.match(seenPrompts[1], /Finished phase 1 cleanly/);

  // 手动验证 buildHandoffPacket + formatHandoffContext
  const customPkt = buildHandoffPacket({ projectRoot: cwd, key: "manual", goalId: "g1", summary: "Done A", nextAction: "Do B" });
  saveHandoffPacket(handoffPacketPath(cwd, "manual"), customPkt);
  assert.match(formatHandoffContext(customPkt), /Do B/);
});

test("Wave 4: file-lease recovers from corrupt JSON, respects staleTtlMs, supports same-process reentry, and tolerates ENOENT on release", async (t) => {
  const dir = mkTempDir(t, "eq-wave4-lease-");
  const lockFile = path.join(dir, "test.lock");

  // 1) 损坏锁文件自动回收不死锁
  fs.writeFileSync(lockFile, "{corrupted-json", "utf8");
  const rel1 = acquireFileLease(lockFile);
  assert.ok(typeof rel1 === "function", "corrupt lock file must self-heal");
  // 外部提前删除锁文件，release 绝不抛 ENOENT
  fs.unlinkSync(lockFile);
  assert.doesNotThrow(() => rel1());

  // 2) 同进程重入 withFileLeaseSync & withFileLease 不自死锁
  const syncVal = withFileLeaseSync(lockFile, () => withFileLeaseSync(lockFile, () => 42));
  assert.equal(syncVal, 42);
  const asyncVal = await withFileLease(lockFile, async () => await withFileLease(lockFile, async () => "ok"));
  assert.equal(asyncVal, "ok");

  // 3) TTL 过期回收（模拟同 PID 复用但时间戳已过期）
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, nonce: "old", at: Date.now() - 60_000 }));
  const rel2 = acquireFileLease(lockFile, { staleTtlMs: 5_000 });
  assert.ok(typeof rel2 === "function", "expired TTL lease must be reclaimed");
  rel2();
});
