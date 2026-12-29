import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createReminder, listReminders, snoozeReminder, ackReminder } from "../src/personal/reminder-store.mjs";
import { listInboxItems, markInboxRead } from "../src/personal/inbox-store.mjs";
import { dispatchDueReminders } from "../src/hub-daemon/reminder-dispatcher.mjs";
import { runScheduleTick, runScheduledCliProcess } from "../src/hub-daemon/schedule-loop.mjs";
import { manageSchedule, readSchedules } from "../src/scheduled-tasks-store.mjs";
import { effectiveCostLimit, applyCostBrakeAtTurnEnd } from "../src/harness/budget-guard.mjs";
import { resolveEquaxisHomeDir, resolvePersonalWorkspaceDir } from "#protocol/equaxis-paths";

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-pa-m30-2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("ReminderDispatcher runs independently without being blocked by a slow AgentTaskQueue", async (t) => {
  const homeDir = makeTempHome(t);
  const equaxisHome = resolveEquaxisHomeDir(homeDir);
  const personalWs = resolvePersonalWorkspaceDir(homeDir);
  fs.mkdirSync(personalWs, { recursive: true });

  const baseNow = new Date("2026-12-29T00:00:00.000Z");
  await manageSchedule(
    { projectRoot: personalWs, home: equaxisHome, approved: true },
    {
      action: "create",
      scope: "personal",
      name: "slow-morning-brief",
      prompt: "整理早报",
      schedule: "every 5m",
      maxBudgetUsd: 0.5,
      maxTotalBudgetUsd: 5
    }
  );

  // 创建两条到期提醒：一条立即打扰，一条延迟汇总，均无需任何模型或预算
  const rNow = await createReminder(
    { homeDir, now: baseNow },
    { title: "吃药提醒", note: "饭后半小时", schedule: "in 1m", deliveryMode: "interrupt_now" }
  );
  const rDigest = await createReminder(
    { homeDir, now: baseNow },
    { title: "整理发票", note: "归档进晚间简报", schedule: "in 1m", deliveryMode: "digest_later" }
  );

  const dueNow = new Date("2026-12-29T00:02:00.000Z");
  let agentStartedResolve;
  const agentStarted = new Promise((r) => {
    agentStartedResolve = r;
  });

  // 启动一个长耗时 450ms 的 AgentTask（持有 schedule-runner.lock）
  const slowAgentPromise = runScheduleTick({
    home: equaxisHome,
    now: dueNow,
    localOnly: true,
    executor: async () => {
      agentStartedResolve();
      await new Promise((r) => setTimeout(r, 450));
      return { costUsd: 0.05, inputTokens: 100, outputTokens: 50, summary: "brief ok" };
    }
  });

  await agentStarted;

  const notified = [];
  const t0 = Date.now();
  const dispatched = await dispatchDueReminders({
    homeDir,
    now: dueNow,
    localOnly: true,
    notifyImpl: async (_ctx, payload) => {
      notified.push(payload);
      return { ok: true, route: "captured" };
    }
  });
  const elapsedMs = Date.now() - t0;

  // 关键断言：Reminder 轨绝不被 450ms 的 AgentTask 阻塞
  assert.ok(elapsedMs < 250, `Reminder dispatch took ${elapsedMs}ms — should not block on slow AgentTask`);
  assert.equal(dispatched.length, 2);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].title, "吃药提醒");

  // 重复 tick 不双发（幂等认领）
  const secondPass = await dispatchDueReminders({ homeDir, now: dueNow, localOnly: true });
  assert.equal(secondPass.length, 0);

  // 收件箱中两条均落盘，且标记已读可用
  const inbox = listInboxItems({ homeDir });
  assert.equal(inbox.length, 2);
  assert.equal(inbox.some((i) => i.relatedId === rNow.id), true);
  assert.equal(inbox.some((i) => i.relatedId === rDigest.id && i.deliveryMode === "digest_later"), true);
  const readRes = await markInboxRead({ homeDir, now: dueNow }, { id: inbox[0].id });
  assert.equal(readRes.updated, 1);

  // Snooze 与 Ack 状态机验证
  const snoozed = await snoozeReminder({ homeDir, now: dueNow }, { id: rNow.id, delay: "in 15m" });
  assert.equal(snoozed.status, "snoozed");
  assert.equal(snoozed.snoozeCount, 1);
  assert.equal(snoozed.dueAt, "2026-12-29T00:17:00.000Z");

  // 推迟后到点再次触发
  const refired = await dispatchDueReminders({
    homeDir,
    now: new Date("2026-12-29T00:17:05.000Z"),
    localOnly: true,
    notifyImpl: async () => ({ ok: true, route: "captured" })
  });
  assert.equal(refired.length, 1);
  assert.equal(refired[0].claimedFireSeq, 2);

  const acked = await ackReminder({ homeDir, now: new Date("2026-12-29T00:18:00.000Z") }, { id: rNow.id });
  assert.equal(acked.status, "acked");
  assert.equal(listReminders({ homeDir }).some((r) => r.id === rNow.id), false);

  await slowAgentPromise;
});

test("runScheduledCliProcess passes budget env and hard-kills real child process when streaming cost exceeds limit", async (t) => {
  const tmpDir = makeTempHome(t);
  const envCaptureFile = path.join(tmpDir, "captured-env.json");
  const thirdTurnMarker = path.join(tmpDir, "third-turn-ran.txt");
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");

  // 真实 Node 子进程：打印环境变量、吐出两条累计超预算的 message_end 事件，然后等待 5 秒再尝试写第三轮标记
  fs.writeFileSync(
    fakeCli,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  maxCost: process.env.EQUAXIS_MAX_SESSION_COST_USD ?? null,
  hardAbort: process.env.EQUAXIS_HARD_ABORT_ON_BUDGET ?? null,
  permMode: process.env.EQUAXIS_DESKTOP_PERMISSION_MODE ?? null
}));
const emit = (cost, text) => process.stdout.write(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", usage: { input: 10, output: 10, cost: { total: cost } }, content: [{ type: "text", text }] }
}) + "\\n");
emit(0.08, "turn 1");
setTimeout(() => {
  emit(0.09, "turn 2 exceeds 0.15");
}, 30);
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(thirdTurnMarker)}, "should-not-run");
  emit(1.0, "turn 3");
  process.exit(0);
}, 5000);
`,
    "utf8"
  );

  const t0 = Date.now();
  const res = await runScheduledCliProcess({
    cli: fakeCli,
    cwd: tmpDir,
    prompt: "budget hard stop probe",
    timeoutMs: 10_000,
    maxBudgetUsd: 0.15
  });
  const elapsedMs = Date.now() - t0;

  assert.equal(res.budgetAborted, true, "expected host streaming watchdog to abort over-budget child");
  assert.ok(res.observedCostUsd >= 0.17 - 1e-9, `expected observedCostUsd >= 0.17, got ${res.observedCostUsd}`);
  assert.ok(elapsedMs < 3500, `child should be killed immediately on budget breach, took ${elapsedMs}ms`);
  assert.equal(fs.existsSync(thirdTurnMarker), false, "child must not reach third turn after budget hard stop");

  const captured = JSON.parse(fs.readFileSync(envCaptureFile, "utf8"));
  assert.equal(captured.maxCost, "0.15");
  assert.equal(captured.hardAbort, "1");
  assert.equal(captured.permMode, "dontAsk");
});

test("budget-guard enforces EQUAXIS_MAX_SESSION_COST_USD ceiling and aborts ctx when hard-abort enabled", () => {
  const prevLimit = process.env.EQUAXIS_MAX_SESSION_COST_USD;
  const prevAbort = process.env.EQUAXIS_HARD_ABORT_ON_BUDGET;
  try {
    process.env.EQUAXIS_MAX_SESSION_COST_USD = "0.25";
    process.env.EQUAXIS_HARD_ABORT_ON_BUDGET = "1";

    // 即便 config 和会话 override 更高，环境变量硬封顶仍生效
    const limit = effectiveCostLimit(
      { costBrake: { enabled: true, maxSessionCostUsd: 20 } },
      { costLimitOverrideUsd: 50 }
    );
    assert.equal(limit, 0.25);

    let aborted = false;
    const state = { mode: "enforce", costBaselineUsd: 0, costWarned: false, costBrakeTriggered: false, costBrakeEventEmitted: false };
    const ctx = {
      hasUI: false,
      abort: () => {
        aborted = true;
      },
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", usage: { cost: { total: 0.3 } } } }
        ]
      }
    };
    const res = applyCostBrakeAtTurnEnd({
      state,
      config: { costBrake: { enabled: true, maxSessionCostUsd: 20, warnAtFraction: 0.8 } },
      ctx,
      trace: () => {},
      effectiveMode: "enforce",
      isZen: false
    });
    assert.equal(res.triggered, true);
    assert.equal(state.costBrakeTriggered, true);
    assert.equal(aborted, true, "expected applyCostBrakeAtTurnEnd to invoke ctx.abort()");
  } finally {
    if (prevLimit === undefined) delete process.env.EQUAXIS_MAX_SESSION_COST_USD;
    else process.env.EQUAXIS_MAX_SESSION_COST_USD = prevLimit;
    if (prevAbort === undefined) delete process.env.EQUAXIS_HARD_ABORT_ON_BUDGET;
    else process.env.EQUAXIS_HARD_ABORT_ON_BUDGET = prevAbort;
  }
});

test("personal scope one-shot schedule runs without Git worktree and auto-archives after single execution", async (t) => {
  const homeDir = makeTempHome(t);
  const equaxisHome = resolveEquaxisHomeDir(homeDir);
  const personalWs = resolvePersonalWorkspaceDir(homeDir);

  const created = await manageSchedule(
    { home: equaxisHome, approved: true },
    {
      action: "create",
      scope: "personal",
      name: "one-shot-personal-brief",
      prompt: "生成一次个人晚间总结",
      schedule: "at 2026-12-29T08:00:00.000Z",
      maxBudgetUsd: 0.3,
      maxTotalBudgetUsd: 1.0
    }
  );
  assert.equal(created.scope, "personal");
  assert.equal(created.isolatedWorktree, false);
  assert.equal(created.oneShot, true);
  assert.equal(path.resolve(created.cwd).toLowerCase(), path.resolve(personalWs).toLowerCase());

  let runs = 0;
  await runScheduleTick({
    home: equaxisHome,
    now: new Date("2026-12-29T08:01:00.000Z"),
    localOnly: true,
    executor: async (task) => {
      runs += 1;
      assert.equal(task.maxBudgetUsd, 0.3);
      return { costUsd: 0.1, inputTokens: 20, outputTokens: 20, summary: "done" };
    }
  });
  assert.equal(runs, 1);

  const after = readSchedules(equaxisHome).tasks.find((item) => item.id === created.id);
  assert.equal(after.enabled, false);
  assert.equal(after.nextRunAt, null);
  assert.equal(after.pauseReason, "completed_once");

  // 再次 tick 绝不重复执行
  await runScheduleTick({
    home: equaxisHome,
    now: new Date("2026-12-29T08:05:00.000Z"),
    localOnly: true,
    executor: async () => {
      runs += 1;
      return { costUsd: 0.1, inputTokens: 1, outputTokens: 1 };
    }
  });
  assert.equal(runs, 1);
});
