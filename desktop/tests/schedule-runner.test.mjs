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
  assert.equal(okTask?.nextRunAt, "2026-12-03T10:10:00.000Z");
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
