import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sched-runner-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function loadScheduleRunner() {
  const outDir = path.join(
    desktopRoot,
    "node_modules",
    ".cache",
    `equaxis-sched-test-${process.pid}`
  );
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "schedule-runner.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "main", "schedule-runner.ts")],
    outfile: outFile,
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  const mod = await import(pathToFileURL(outFile).href);
  return {
    ...mod,
    cleanup: () => fs.rmSync(outDir, { recursive: true, force: true })
  };
}

const { EquaxisServices } = await loadMainModule("equaxis-services");
const { upsertScheduledTask, listScheduledTasks } = await loadMainModule("desktop-extras");

test("Cron and every-interval parsers evaluate schedule due windows and nextRunAt accurately", async (t) => {
  const { computeNextRunAt, isScheduleDue, parseCronExpression, cleanup } =
    await loadScheduleRunner();
  t.after(cleanup);

  // 周日 0 与 7 等价
  const sundayZero = parseCronExpression("30 9 * * 0");
  const sundaySeven = parseCronExpression("30 9 * * 7");
  assert.ok(sundayZero && sundaySeven);

  // 构造本地时间周日 2026-12-06 09:30:00
  const sundayMorning = new Date(2026, 11, 6, 9, 30, 15);
  assert.equal(isScheduleDue("30 9 * * 0", sundayMorning), true);
  assert.equal(isScheduleDue("30 9 * * 7", sundayMorning), true);
  // 同分钟已执行过则不重复到期
  assert.equal(
    isScheduleDue("30 9 * * 0", sundayMorning, new Date(2026, 11, 6, 9, 30, 1).toISOString()),
    false
  );
  assert.equal(isScheduleDue("30 9 * * 1-5", sundayMorning), false);

  // 步长、区间与列表：*/15 8-10 1,15 * *
  const fifteenthMorning = new Date(2026, 11, 15, 8, 45, 0);
  assert.equal(isScheduleDue("*/15 8-10 1,15 * *", fifteenthMorning), true);
  assert.equal(isScheduleDue("*/15 8-10 1,15 * *", new Date(2026, 11, 15, 8, 46, 0)), false);

  const nextCron = computeNextRunAt("0 10 * * *", new Date(2026, 11, 6, 9, 30, 0));
  assert.ok(nextCron);
  const nextDate = new Date(nextCron);
  assert.equal(nextDate.getHours(), 10);
  assert.equal(nextDate.getMinutes(), 0);

  // every <N>s|m|h 间隔语法
  const base = new Date("2026-12-03T10:00:00.000Z");
  assert.equal(isScheduleDue("every 15m", base), true);
  assert.equal(isScheduleDue("every 15m", base, "2026-12-03T09:50:00.000Z"), false);
  assert.equal(isScheduleDue("every 15m", base, "2026-12-03T09:44:59.000Z"), true);
  assert.equal(
    computeNextRunAt("every 2h", base, base.toISOString()),
    "2026-12-03T12:00:00.000Z"
  );
});

test("DesktopScheduleRunner ticks deterministically, prevents concurrent re-entry, persists status/errors, and stops cleanly", async (t) => {
  const { DesktopScheduleRunner, cleanup } = await loadScheduleRunner();
  t.after(cleanup);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-runner-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  fs.mkdirSync(workspaceDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });
  await upsertScheduledTask(
    {
      cwd: workspaceDir,
      task: {
        id: "task-ok",
        name: "Healthy Periodic Audit",
        schedule: "every 10m",
        prompt: "Run audit",
        cwd: workspaceDir,
        isolatedWorktree: false,
        enabled: true
      }
    },
    services,
    schedulesFile
  );
  await upsertScheduledTask(
    {
      cwd: workspaceDir,
      task: {
        id: "task-wt-fail",
        name: "Failing Worktree Task",
        schedule: "every 10m",
        prompt: "Check isolated worktree error",
        cwd: workspaceDir,
        isolatedWorktree: true,
        enabled: true
      }
    },
    services,
    schedulesFile
  );

  let releaseSlowRun;
  const slowGate = new Promise((resolve) => {
    releaseSlowRun = resolve;
  });
  let slowExecCount = 0;

  const runner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    pollIntervalMs: 60_000,
    getWorkspaces: () => [workspaceDir],
    createWorktree: async () => {
      throw new Error("simulated worktree creation failure");
    },
    executor: async ({ task }) => {
      if (task.id === "task-ok") {
        slowExecCount += 1;
        await slowGate;
      }
    }
  });

  // 并发调用 tick(now)：同一个任务在运行期间绝不重入触发第二次
  const t0 = new Date("2026-12-03T10:00:00.000Z");
  const firstTick = runner.tick(t0);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(runner.isRunning("task-ok"), true);
  const secondTick = await runner.tick(new Date("2026-12-03T10:00:01.000Z"));
  assert.equal(secondTick.some((x) => x.id === "task-ok"), false);

  releaseSlowRun();
  await firstTick;
  assert.equal(slowExecCount, 1);
  assert.equal(runner.isRunning(), false);

  const afterTick = await listScheduledTasks({ cwd: workspaceDir }, services, schedulesFile);
  const okTask = afterTick.find((item) => item.id === "task-ok");
  const failTask = afterTick.find((item) => item.id === "task-wt-fail");
  assert.equal(okTask?.lastStatus, "ok");
  assert.equal(okTask?.lastRunAt, t0.toISOString());
  const okNextMs = Date.parse(okTask?.nextRunAt ?? "");
  assert.ok(
    okNextMs >= Date.parse("2026-12-03T10:10:00.000Z") &&
      okNextMs < Date.parse("2026-12-03T10:10:05.000Z"),
    `expected nextRunAt based on finished time within [10:10:00, 10:10:05), got ${okTask?.nextRunAt}`
  );
  assert.equal(okTask?.lastError, undefined);

  // isolatedWorktree 失败必须显式写入 error 状态与错误详情
  assert.equal(failTask?.lastStatus, "error");
  assert.match(failTask?.lastError ?? "", /simulated worktree creation failure/);

  // 手动立即执行与 stop()
  const manual = await runner.runTaskNow(workspaceDir, "task-ok", new Date("2026-12-03T10:02:00.000Z"));
  assert.equal(manual.ok, true);
  assert.equal(manual.task.lastStatus, "ok");
  assert.equal(manual.task.lastRunAt, "2026-12-03T10:02:00.000Z");

  runner.start();
  await runner.stop();
  const afterStop = await runner.tick(new Date("2026-12-03T12:00:00.000Z"));
  assert.deepEqual(afterStop, []);
});
test("Desktop honors the cross-process lease and stops agent schedules at their cumulative ceiling", async t=>{
  const { DesktopScheduleRunner, cleanup } = await loadScheduleRunner();
  t.after(cleanup);
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"eq-guard-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const {manageSchedule,schedulesPath}=await import("../../src/scheduled-tasks-store.mjs");
  const {acquireFileLease}=await import("../../packages/protocol/file-lease.mjs");
  fs.writeFileSync(path.join(home,"desktop-settings.json"),JSON.stringify({notifications:{enabled:false}}));
  const {id}=await manageSchedule({home,projectRoot:home,approved:true},{action:"create",name:"guard",
    prompt:"test",schedule:"every 1m",maxBudgetUsd:1,maxTotalBudgetUsd:1});
  const services=new EquaxisServices({repoRoot});
  const runner=new DesktopScheduleRunner({services,schedulesFile:schedulesPath(home),
    historyFile:path.join(home,"history.json"),getWorkspaces:()=>[home],executor:async()=>({costUsd:1})});
  const release=acquireFileLease(path.join(home,"schedule-runner.lock"));
  try {assert.deepEqual(await runner.tick(),[]);} finally {release();}
  const task=(await runner.tick()).find(t=>t.id===id);
  assert.equal(task.enabled,false);
  assert.equal(task.pauseReason,"budget_exhausted");
  assert.equal(task.totalCostUsd,1);
  assert.deepEqual(await runner.tick(new Date(Date.now()+120000)),[]);
});

test("Wave 4: runScheduledTurn uses dontAsk, ignores willRetry agent_end, waits for status(false), and stops session runtime", async (t) => {
  const outDir = path.join(desktopRoot, "node_modules", ".cache", `equaxis-rt-fac-test-${process.pid}`);
  fs.mkdirSync(outDir, { recursive: true });
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outFile = path.join(outDir, "runtime-factories.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "main", "desktop-runtime", "runtime-factories.ts")],
    outfile: outFile,
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  const { runScheduledTurn } = await import(pathToFileURL(outFile).href);

  const listeners = new Set();
  const createdModes = [];
  const sentModes = [];
  const stoppedIds = [];
  let abortCalls = 0;

  const stubBridge = {
    async sessionsCreate(p) {
      createdModes.push(p.permissionMode);
      return { session: { id: "sched-sess-retry", path: path.join(outDir, "missing.jsonl"), cwd: p.cwd } };
    },
    onAgentEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async agentSend(p) {
      sentModes.push(p.permissionMode);
      setTimeout(() => {
        for (const fn of listeners) fn({ sessionId: p.sessionId, type: "status", isRunning: true });
        // 1) 瞬态 429 错误 + willRetry: true 的中间 agent_end，绝不能提前失败或 abort
        for (const fn of listeners) fn({ sessionId: p.sessionId, type: "error", message: "HTTP 429 rate limit exceeded" });
        for (const fn of listeners) fn({ sessionId: p.sessionId, type: "agent_end", willRetry: true });
        for (const fn of listeners) fn({ sessionId: p.sessionId, type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10 });
        setTimeout(() => {
          for (const fn of listeners) fn({ sessionId: p.sessionId, type: "auto_retry_end", success: true, attempt: 1 });
          for (const fn of listeners) fn({ sessionId: p.sessionId, type: "message_start", messageId: "m2" });
          for (const fn of listeners) {
            fn({
              sessionId: p.sessionId,
              type: "message_end",
              messageId: "m2",
              usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 165, costUsd: 0.012 }
            });
          }
          // 2) 中间 agent_end 后仍有扩展后续轮次（sawRunning=true 时应等到 status(false) 才结算）
          for (const fn of listeners) fn({ sessionId: p.sessionId, type: "agent_end", willRetry: false });
          setTimeout(() => {
            for (const fn of listeners) {
              fn({
                sessionId: p.sessionId,
                type: "message_end",
                messageId: "m3",
                usage: { inputTokens: 30, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 45, costUsd: 0.003 }
              });
            }
            for (const fn of listeners) fn({ sessionId: p.sessionId, type: "status", isRunning: false });
          }, 15);
        }, 15);
      }, 5);
      return { accepted: true };
    },
    async agentAbort() {
      abortCalls += 1;
    },
    async stopSessionRuntime(sid) {
      stoppedIds.push(sid);
    }
  };

  const res = await runScheduledTurn(stubBridge, {
    task: {
      id: "t-headless",
      name: "Headless retry task",
      schedule: "every 5m",
      prompt: "Check health",
      cwd: outDir,
      isolatedWorktree: false,
      enabled: true,
      source: "desktop"
    },
    runCwd: outDir,
    now: new Date()
  });

  assert.deepEqual(createdModes, ["dontAsk"]);
  assert.deepEqual(sentModes, ["dontAsk"]);
  assert.equal(abortCalls, 0, "transient willRetry error must not abort session");
  assert.deepEqual(stoppedIds, ["sched-sess-retry"], "finally must stop temporary session runtime");
  assert.equal(res.inputTokens, 150, "must wait through status(false) to collect follow-up turn tokens");
  assert.equal(res.outputTokens, 60);
  assert.ok(Math.abs(res.costUsd - 0.015) < 1e-6);
});

test("Wave 4: persistent worktree reuse, ephemeral worktree cleanup, stale lease recovery, transient guard resilience, and finished-time nextRunAt", async (t) => {
  const { DesktopScheduleRunner, cleanup } = await loadScheduleRunner();
  t.after(cleanup);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-wave4-"));
  const workspaceDir = path.join(tempDir, "ws");
  const persistentWtDir = path.join(tempDir, "wt-persistent");
  const ephemeralWtDir = path.join(tempDir, "wt-ephemeral");
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(persistentWtDir, { recursive: true });
  fs.mkdirSync(ephemeralWtDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });
  fs.writeFileSync(
    schedulesFile,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "wt-persist",
          name: "Persistent WT Task",
          schedule: "every 10m",
          prompt: "Continue work",
          cwd: workspaceDir,
          isolatedWorktree: true,
          persistentWorktree: true,
          worktreeBranchStrategy: "persistent",
          enabled: true,
          source: "desktop"
        },
        {
          id: "wt-ephem",
          name: "Ephemeral WT Task",
          schedule: "every 10m",
          prompt: "One-off check",
          cwd: workspaceDir,
          isolatedWorktree: true,
          enabled: true,
          source: "desktop"
        }
      ],
      overrides: {}
    }),
    "utf8"
  );

  // 1) 写入带有当前存活 PID 但时间戳已超时的旧 schedule-runner.lock，验证 staleTtlMs 自动回收防永久死锁
  const lockFile = path.join(tempDir, "schedule-runner.lock");
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: process.pid, nonce: "stale-pid-reuse", at: Date.now() - 10_000 }),
    "utf8"
  );

  let fakeNowMs = Date.parse("2026-12-15T10:00:00.000Z");
  const createdWorktrees = [];
  const removedWorktrees = [];
  const existingWorktrees = [];
  const executedCwds = [];

  const runner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile: path.join(tempDir, "runs.json"),
    leaseStaleTtlMs: 1_000,
    nowMs: () => fakeNowMs,
    getWorkspaces: () => [workspaceDir],
    listWorktrees: async () => [...existingWorktrees],
    createWorktree: async ({ branch }) => {
      createdWorktrees.push(branch);
      const wtPath = branch.includes("persistent") ? persistentWtDir : ephemeralWtDir;
      if (branch.includes("persistent")) {
        existingWorktrees.push({ path: wtPath, branch });
      }
      return { ok: true, path: wtPath, branch };
    },
    removeWorktree: async ({ worktreePath }) => {
      removedWorktrees.push(worktreePath);
      return { ok: true };
    },
    captureWorktreePatch: async ({ task }) => ({
      changedFilesCount: 1,
      diffStat: `${task.id}.txt | 1 +`,
      patchPreview: `+ok ${task.id}`
    }),
    executor: async ({ task, runCwd }) => {
      executedCwds.push({ id: task.id, runCwd });
      // 模拟长任务耗时 11 分钟（超过 every 10m 周期）
      if (task.id === "wt-ephem") {
        fakeNowMs += 11 * 60_000;
      }
      return { costUsd: 0.01 };
    }
  });

  // 2) 首轮 tick：成功回收过期锁并执行两个任务；ephemeral 结束后应被清理，persistent 不清理
  const run1 = await runner.tick(new Date("2026-12-15T10:00:00.000Z"));
  assert.equal(run1.length, 2, "stale lease must be recovered so tick runs");
  assert.equal(createdWorktrees.length, 2);
  assert.deepEqual(removedWorktrees, [ephemeralWtDir], "only ephemeral worktree must be removed after run");

  // 3) 长任务刚结束 5 秒后（10:11:05）再次 tick：由于按结束时间（10:11）排定 nextRunAt=10:21，绝不背靠背连发
  const runImmediate = await runner.tick(new Date("2026-12-15T10:11:05.000Z"));
  assert.equal(
    runImmediate.some((t) => t.id === "wt-ephem"),
    false,
    "long task must not fire back-to-back immediately after completion"
  );
  // 到达结束时间 + 10m 之后（10:21:05）触发第 2 轮：持久任务直接复用已有 persistent worktree（不再调 createWorktree），临时任务新建并再次清理
  const run2 = await runner.tick(new Date("2026-12-15T10:21:05.000Z"));
  assert.equal(run2.some((t) => t.id === "wt-persist"), true);
  assert.equal(
    createdWorktrees.filter((b) => b.includes("persistent")).length,
    1,
    "persistent worktree second run must reuse existing worktree without re-creating"
  );
  assert.equal(
    executedCwds.filter((x) => x.id === "wt-persist").every((x) => x.runCwd === persistentWtDir),
    true
  );
  assert.equal(removedWorktrees.length, 2, "ephemeral worktree must be cleaned up after every run");
  assert.equal(removedWorktrees.every((p) => p === ephemeralWtDir), true);

  // 4) scheduleGuard 瞬态异常时绝不将任务 enabled 设为 false；并且 scheduleGuard 与 createGoalStore 共用同一 goal-state.json.lock
  const { createGoalStore, goalStatePath } = await import("../../src/goal-state.mjs");
  const { scheduleGuard } = await import("../../src/scheduled-tasks-store.mjs");
  const { acquireFileLease } = await import("../../packages/protocol/file-lease.mjs");

  const goalDir = path.join(tempDir, "goal-proj");
  fs.mkdirSync(goalDir, { recursive: true });
  const goalStore = createGoalStore({ projectRoot: goalDir });
  const goal = goalStore.activateGoal({ objective: "Ship reliable schedules", quota: { tokenBudget: 1000, windowHours: 24 } });
  const goalFile = goalStatePath(goalDir);
  const goalLockFile = `${goalFile}.lock`;

  // 持锁短暂占用 goal-state.json.lock 120ms 后释放，验证 scheduleGuard 串行等待同一把锁完成扣费且不丢失并发写入
  const holdRelease = acquireFileLease(goalLockFile, { staleTtlMs: 30_000 });
  assert.ok(holdRelease);
  const startedWait = Date.now();
  setTimeout(() => holdRelease(), 120);
  const guardRes = await scheduleGuard(
    { id: "g-task", name: "Goal Task", cwd: goalDir, goalId: goal.id },
    { tokens: 250, home: tempDir, localOnly: true }
  );
  assert.ok(Date.now() - startedWait >= 90, "scheduleGuard must synchronize on goal-state.json.lock");
  assert.equal(guardRes.pauseReason, undefined);
  assert.equal(goalStore.load().goals[goal.id].quota.spentTokens, 250);

  // 锁被长期占用触发 scheduleGuard 瞬态锁超时异常：DesktopScheduleRunner 不得永久禁用任务（enabled 保持 true）
  const stuckRelease = acquireFileLease(goalLockFile, { staleTtlMs: 60_000 });
  assert.ok(stuckRelease);
  try {
    const guardSchedFile = path.join(tempDir, "guard-transient-schedules.json");
    fs.writeFileSync(
      guardSchedFile,
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: "guard-transient",
            name: "Transient Guard Task",
            schedule: "every 5m",
            prompt: "Run under goal",
            cwd: goalDir,
            goalId: goal.id,
            isolatedWorktree: false,
            enabled: true,
            source: "desktop"
          }
        ],
        overrides: {}
      }),
      "utf8"
    );
    const transientRunner = new DesktopScheduleRunner({
      services,
      schedulesFile: guardSchedFile,
      historyFile: path.join(tempDir, "guard-runs.json"),
      getWorkspaces: () => [goalDir],
      executor: async () => ({ costUsd: 0.01 })
    });
    const resList = await transientRunner.tick(new Date("2026-12-15T11:00:00.000Z"));
    assert.equal(resList.length, 1);
    assert.equal(resList[0].enabled, true, "transient guard failure must NOT permanently disable task");
    assert.equal(resList[0].pauseReason, "gate_open");
  } finally {
    stuckRelease();
  }
});

test("symlinked workspace cwd matches canonical realpath task.cwd in listScheduledTasks and tick", async (t) => {
  const { DesktopScheduleRunner, cleanup } = await loadScheduleRunner();
  t.after(cleanup);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-sym-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const realWorkspace = path.join(tempDir, "real-ws");
  const aliasWorkspace = path.join(tempDir, "alias-ws");
  fs.mkdirSync(realWorkspace, { recursive: true });

  try {
    fs.symlinkSync(realWorkspace, aliasWorkspace, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // 非管理员环境无法创建目录 symlink/junction 时跳过符号链接子断言
    return;
  }

  const { manageSchedule, schedulesPath } = await import("../../src/scheduled-tasks-store.mjs");
  fs.writeFileSync(
    path.join(tempDir, "desktop-settings.json"),
    JSON.stringify({ notifications: { enabled: false } }),
    "utf8"
  );

  // manageSchedule 内部对 task.cwd 写入 fs.realpathSync(realWorkspace)
  const { id } = await manageSchedule(
    { home: tempDir, projectRoot: realWorkspace, approved: true },
    {
      action: "create",
      name: "symlink-cwd-task",
      prompt: "Run via alias",
      schedule: "every 5m",
      maxBudgetUsd: 1,
      maxTotalBudgetUsd: 1
    }
  );

  const services = new EquaxisServices({ repoRoot });
  const schedFile = schedulesPath(tempDir);
  const listed = await listScheduledTasks({ cwd: aliasWorkspace }, services, schedFile);
  assert.equal(listed.some((item) => item.id === id), true, "listScheduledTasks must match symlinked cwd against realpath task.cwd");

  const ran = [];
  const runner = new DesktopScheduleRunner({
    services,
    schedulesFile: schedFile,
    historyFile: path.join(tempDir, "history.json"),
    getWorkspaces: () => [aliasWorkspace],
    executor: async ({ runCwd }) => {
      ran.push(runCwd);
      return { costUsd: 0.01 };
    }
  });

  const executed = await runner.tick(new Date());
  assert.equal(executed.some((item) => item.id === id), true, "tickLocked must execute realpath task when workspace is registered via symlink");
  assert.equal(ran.length, 1);
});

test("upsertScheduledTask preserves persistentWorktree/worktreeBranchStrategy and exact budget hit marks budget_exceeded", async (t) => {
  const { DesktopScheduleRunner, cleanup } = await loadScheduleRunner();
  const { upsertScheduledTask } = await loadMainModule("desktop-extras");
  t.after(cleanup);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-persist-budget-"));
  const ws = path.join(tempDir, "ws");
  const schedFile = path.join(tempDir, "schedules.json");
  const histFile = path.join(tempDir, "history.json");
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const services = new EquaxisServices({ repoRoot });
  const inserted = await upsertScheduledTask(
    {
      cwd: ws,
      task: {
        id: "exact-budget-task",
        name: "Exact Budget",
        schedule: "every 5m",
        prompt: "Check budget",
        cwd: ws,
        isolatedWorktree: false,
        persistentWorktree: true,
        worktreeBranchStrategy: "persistent",
        maxBudgetUsd: 1.5,
        enabled: true
      }
    },
    services,
    schedFile
  );
  const taskAfterInsert = inserted.find((x) => x.id === "exact-budget-task");
  assert.equal(taskAfterInsert?.persistentWorktree, true);
  assert.equal(taskAfterInsert?.worktreeBranchStrategy, "persistent");

  // Updating without resending persistentWorktree/worktreeBranchStrategy preserves previous values
  const updated = await upsertScheduledTask(
    {
      cwd: ws,
      task: {
        id: "exact-budget-task",
        name: "Exact Budget Renamed",
        schedule: "every 5m",
        prompt: "Check budget",
        cwd: ws,
        isolatedWorktree: false,
        maxBudgetUsd: 1.5,
        enabled: true
      }
    },
    services,
    schedFile
  );
  const taskAfterUpdate = updated.find((x) => x.id === "exact-budget-task");
  assert.equal(taskAfterUpdate?.persistentWorktree, true);
  assert.equal(taskAfterUpdate?.worktreeBranchStrategy, "persistent");

  const runner = new DesktopScheduleRunner({
    services,
    schedulesFile: schedFile,
    historyFile: histFile,
    getWorkspaces: () => [ws],
    executor: async () => ({ costUsd: 1.5 })
  });
  await runner.runTaskNow(ws, "exact-budget-task");
  const hist = JSON.parse(fs.readFileSync(histFile, "utf8"));
  const run = hist.runs?.find((r) => r.taskId === "exact-budget-task");
  assert.equal(run?.status, "budget_exceeded");
});

