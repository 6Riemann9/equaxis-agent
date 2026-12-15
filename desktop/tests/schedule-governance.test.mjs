import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sched-gov-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-sched-gov-test-${process.pid}-`)
);
process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译目录失败时忽略
  }
});

async function compileGovernanceModules() {
  const historyOut = path.join(tmpBuildDir, "schedule-history.mjs");
  const runnerOut = path.join(tmpBuildDir, "schedule-runner.mjs");
  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "schedule-history.ts")],
      outfile: historyOut,
      bundle: true,
      splitting: false,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "schedule-runner.ts")],
      outfile: runnerOut,
      bundle: true,
      splitting: false,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    })
  ]);
  const [historyMod, runnerMod] = await Promise.all([
    import(pathToFileURL(historyOut).href),
    import(pathToFileURL(runnerOut).href)
  ]);
  return { historyMod, runnerMod };
}

const { historyMod, runnerMod } = await compileGovernanceModules();
const {
  appendScheduledRunRecord,
  queryScheduledRunHistory,
  readScheduledRunRecords,
  truncateUtf8ByBytes
} = historyMod;
const { DesktopScheduleRunner } = runnerMod;

const { EquaxisServices } = await loadMainModule("equaxis-services");
const { listScheduledTasks, updateScheduledTaskRunState, upsertScheduledTask } =
  await loadMainModule("desktop-extras");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
}

test("desktop-extras 校验 maxBudgetUsd 与 enforceIsolatedWorktree 并向后兼容旧版调度 JSON", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-extras-gov-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  fs.mkdirSync(workspaceDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });

  // 1. 写入旧版调度 JSON（不含任何新字段）验证 100% 向后兼容
  fs.writeFileSync(
    schedulesFile,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "legacy-1",
          name: "Legacy Task",
          schedule: "0 9 * * *",
          prompt: "Check repo",
          cwd: workspaceDir,
          isolatedWorktree: false,
          enabled: true,
          source: "desktop",
          lastStatus: "ok"
        }
      ],
      overrides: {}
    }),
    "utf8"
  );

  const legacyList = await listScheduledTasks({ cwd: workspaceDir }, services, schedulesFile);
  assert.equal(legacyList.length, 1);
  assert.equal(legacyList[0].id, "legacy-1");
  assert.equal(legacyList[0].maxBudgetUsd, undefined);
  assert.equal(legacyList[0].enforceIsolatedWorktree, undefined);
  assert.equal(legacyList[0].totalCostUsd, undefined);
  assert.equal(legacyList[0].runCount, undefined);

  // 2. 非法 maxBudgetUsd 与 enforceIsolatedWorktree 必须被严格拒绝
  for (const invalidBudget of [-0.01, -5, Number.NaN, Number.POSITIVE_INFINITY, "abc", true, {}]) {
    await assert.rejects(
      () =>
        upsertScheduledTask(
          {
            cwd: workspaceDir,
            task: {
              id: "bad-budget",
              name: "Bad Budget",
              schedule: "every 5m",
              prompt: "Run",
              cwd: workspaceDir,
              isolatedWorktree: false,
              enabled: true,
              maxBudgetUsd: invalidBudget
            }
          },
          services,
          schedulesFile
        ),
      /maxBudgetUsd/i
    );
  }

  await assert.rejects(
    () =>
      upsertScheduledTask(
        {
          cwd: workspaceDir,
          task: {
            id: "bad-enforce",
            name: "Bad Enforce",
            schedule: "every 5m",
            prompt: "Run",
            cwd: workspaceDir,
            isolatedWorktree: false,
            enforceIsolatedWorktree: "yes",
            enabled: true
          }
        },
        services,
        schedulesFile
      ),
    /enforceIsolatedWorktree/i
  );

  // 3. 合法配置持久化与原子累计统计
  const afterUpsert = await upsertScheduledTask(
    {
      cwd: workspaceDir,
      task: {
        id: "gov-1",
        name: "Governed Task",
        schedule: "every 10m",
        prompt: "Audit changes",
        cwd: workspaceDir,
        isolatedWorktree: true,
        enforceIsolatedWorktree: true,
        maxBudgetUsd: 0.25,
        enabled: true
      }
    },
    services,
    schedulesFile
  );
  const created = afterUpsert.find((item) => item.id === "gov-1");
  assert.equal(created?.maxBudgetUsd, 0.25);
  assert.equal(created?.enforceIsolatedWorktree, true);

  await updateScheduledTaskRunState(
    {
      cwd: workspaceDir,
      id: "gov-1",
      patch: {
        lastRunAt: "2026-12-04T09:00:00.000Z",
        lastStatus: "ok",
        costUsd: 0.045,
        runCountDelta: 1,
        lastWorktreeBranch: "sched/gov-1-a"
      }
    },
    services,
    schedulesFile
  );
  const afterSecond = await updateScheduledTaskRunState(
    {
      cwd: workspaceDir,
      id: "gov-1",
      patch: {
        lastRunAt: "2026-12-04T09:10:00.000Z",
        lastStatus: "ok",
        costUsd: 0.055,
        runCountDelta: 1,
        lastWorktreeBranch: "sched/gov-1-b"
      }
    },
    services,
    schedulesFile
  );
  const updated = afterSecond.find((item) => item.id === "gov-1");
  assert.equal(updated?.runCount, 2);
  assert.equal(updated?.lastCostUsd, 0.055);
  assert.equal(updated?.totalCostUsd, 0.1);
  assert.equal(updated?.lastWorktreeBranch, "sched/gov-1-b");
});

test("schedule-history 账本支持原子持久化、按 cwd/taskId 过滤汇总、条目裁剪与 UTF-8 字节截断", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-history-"));
  const historyFile = path.join(tempDir, ".equaxis", "desktop-schedule-runs.json");
  const wsA = path.join(tempDir, "ws-a");
  const wsB = path.join(tempDir, "ws-b");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // 1. 多字节 UTF-8 字节截断验证：不得劈裂中文字符且总字节严格 <= 上限
  const multiBytePatch = "diff --git a/说明.txt b/说明.txt\n" + "+中文内容校验".repeat(120);
  const truncated = truncateUtf8ByBytes(multiBytePatch, 128);
  assert.ok(Buffer.byteLength(truncated, "utf8") <= 128);
  assert.equal(truncated.includes("\uFFFD"), false);

  // 2. 写入多个工作区与任务记录，并测试 maxEntries=5 裁剪
  for (let i = 0; i < 6; i += 1) {
    await appendScheduledRunRecord(
      {
        runId: `run-a-${i}`,
        taskId: i % 2 === 0 ? "task-alpha" : "task-beta",
        taskName: i % 2 === 0 ? "Alpha" : "Beta",
        cwd: wsA,
        startedAt: `2026-12-04T10:0${i}:00.000Z`,
        finishedAt: `2026-12-04T10:0${i}:02.000Z`,
        durationMs: 2000,
        status: "ok",
        isolatedWorktree: true,
        costUsd: 0.01 * (i + 1),
        patchPreview: multiBytePatch
      },
      { historyFile, maxEntries: 5, maxPatchBytes: 180 }
    );
  }
  await appendScheduledRunRecord(
    {
      runId: "run-b-0",
      taskId: "task-alpha",
      taskName: "Alpha B",
      cwd: wsB,
      startedAt: "2026-12-04T11:00:00.000Z",
      finishedAt: "2026-12-04T11:00:01.000Z",
      durationMs: 1000,
      status: "ok",
      isolatedWorktree: false,
      costUsd: 0.5
    },
    { historyFile, maxEntries: 5, maxPatchBytes: 180 }
  );

  // 确认落盘目录无临时文件残留且总数被裁剪为 5
  const dirFiles = fs.readdirSync(path.dirname(historyFile));
  assert.deepEqual(dirFiles, ["desktop-schedule-runs.json"]);
  const allRecords = readScheduledRunRecords(historyFile, { maxEntries: 5, maxPatchBytes: 180 });
  assert.equal(allRecords.length, 5);

  // 3. 按 cwd + taskId + limit 筛选并聚合汇总（limit 不应扭曲 totalRuns/totalCostUsd）
  const alphaHistory = queryScheduledRunHistory(
    { cwd: wsA, taskId: "task-alpha", limit: 1 },
    { historyFile, maxEntries: 5, maxPatchBytes: 180 }
  );
  // 留存的 5 条中 wsA task-alpha 有 run-a-2 (0.03) 与 run-a-4 (0.05)
  assert.equal(alphaHistory.totalRuns, 2);
  assert.equal(alphaHistory.totalCostUsd, 0.08);
  assert.equal(alphaHistory.runs.length, 1);
  assert.equal(alphaHistory.runs[0].runId, "run-a-4");
  assert.ok(Buffer.byteLength(alphaHistory.runs[0].patchPreview ?? "", "utf8") <= 180);

  const wsBHistory = queryScheduledRunHistory(
    { cwd: wsB },
    { historyFile, maxEntries: 5, maxPatchBytes: 180 }
  );
  assert.equal(wsBHistory.totalRuns, 1);
  assert.equal(wsBHistory.totalCostUsd, 0.5);
});

test("DesktopScheduleRunner 强制独立 Worktree 隔离 Fail-Closed 拦截与单次 USD 预算超限标记 budget_exceeded", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-runner-gov-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  const historyFile = path.join(tempDir, "desktop-schedule-runs.json");
  fs.mkdirSync(workspaceDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });

  await upsertScheduledTask(
    {
      cwd: workspaceDir,
      task: {
        id: "enforce-wt",
        name: "Enforced Isolation Task",
        schedule: "every 5m",
        prompt: "Edit safely",
        cwd: workspaceDir,
        isolatedWorktree: false,
        enforceIsolatedWorktree: true,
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
        id: "budget-zero",
        name: "Zero Budget Precheck",
        schedule: "every 5m",
        prompt: "Should block pre-exec",
        cwd: workspaceDir,
        isolatedWorktree: false,
        maxBudgetUsd: 0,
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
        id: "budget-post",
        name: "Post Exec Budget Check",
        schedule: "every 5m",
        prompt: "Spend over cap",
        cwd: workspaceDir,
        isolatedWorktree: false,
        maxBudgetUsd: 0.05,
        enabled: true
      }
    },
    services,
    schedulesFile
  );

  let enforcedExecutorCalls = 0;
  let zeroBudgetExecutorCalls = 0;

  // 1. 未配置 createWorktree 时，enforceIsolatedWorktree 必须 fail-closed 拦截，绝不调用 executor
  const noWtRunner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile,
    getWorkspaces: () => [workspaceDir],
    executor: async ({ task }) => {
      if (task.id === "enforce-wt") enforcedExecutorCalls += 1;
      if (task.id === "budget-zero") zeroBudgetExecutorCalls += 1;
      return {
        costUsd: 0.1234,
        inputTokens: 1200,
        outputTokens: 350
      };
    }
  });

  const enforceRes = await noWtRunner.runTaskNow(
    workspaceDir,
    "enforce-wt",
    new Date("2026-12-04T10:00:00.000Z")
  );
  assert.equal(enforcedExecutorCalls, 0);
  assert.equal(enforceRes.ok, false);
  assert.equal(enforceRes.task.lastStatus, "error");
  assert.match(enforceRes.task.lastError ?? "", /enforceIsolatedWorktree|Worktree/i);

  // 2. createWorktree 返回主工作区本身或返回 ok:false 时，同样 fail-closed 拦截
  const sneakyWtRunner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile,
    getWorkspaces: () => [workspaceDir],
    createWorktree: async () => ({ ok: true, path: workspaceDir, branch: "main" }),
    executor: async () => {
      enforcedExecutorCalls += 1;
    }
  });
  const sneakyRes = await sneakyWtRunner.runTaskNow(
    workspaceDir,
    "enforce-wt",
    new Date("2026-12-04T10:01:00.000Z")
  );
  assert.equal(enforcedExecutorCalls, 0);
  assert.equal(sneakyRes.ok, false);
  assert.match(sneakyRes.task.lastError ?? "", /主工作区/);

  // 3. 执行前预算检查（maxBudgetUsd: 0）阻断执行并记录 budget_exceeded
  const preBudgetRes = await noWtRunner.runTaskNow(
    workspaceDir,
    "budget-zero",
    new Date("2026-12-04T10:02:00.000Z")
  );
  assert.equal(zeroBudgetExecutorCalls, 0);
  assert.equal(preBudgetRes.ok, false);
  assert.equal(preBudgetRes.task.lastStatus, "error");
  assert.match(preBudgetRes.task.lastError ?? "", /budget_exceeded|预算/i);

  const zeroHist = queryScheduledRunHistory(
    { cwd: workspaceDir, taskId: "budget-zero" },
    { historyFile }
  );
  assert.equal(zeroHist.runs.length, 1);
  assert.equal(zeroHist.runs[0].status, "budget_exceeded");
  assert.equal(zeroHist.runs[0].budgetUsdLimit, 0);

  // 4. 执行后预算超限（0.1234 > 0.05）记为 budget_exceeded，同时累计账单与 runCount
  const postBudgetRes = await noWtRunner.runTaskNow(
    workspaceDir,
    "budget-post",
    new Date("2026-12-04T10:03:00.000Z")
  );
  assert.equal(postBudgetRes.ok, false);
  assert.equal(postBudgetRes.task.lastStatus, "error");
  assert.equal(postBudgetRes.task.totalCostUsd, 0.1234);
  assert.equal(postBudgetRes.task.lastCostUsd, 0.1234);
  assert.equal(postBudgetRes.task.runCount, 1);
  assert.match(postBudgetRes.task.lastError ?? "", /0\.1234.*0\.0500/);

  const postHist = queryScheduledRunHistory(
    { cwd: workspaceDir, taskId: "budget-post" },
    { historyFile }
  );
  assert.equal(postHist.totalRuns, 1);
  assert.equal(postHist.totalCostUsd, 0.1234);
  assert.equal(postHist.runs[0].status, "budget_exceeded");
  assert.equal(postHist.runs[0].inputTokens, 1200);
  assert.equal(postHist.runs[0].outputTokens, 350);
});

test("真实 Git 隔离 Worktree Patch 采集截断与 DesktopRuntime.invokeRpc('scheduledRunHistory') 端到端闭环", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-e2e-"));
  const repoDir = path.join(tempDir, "repo");
  const worktreesDir = path.join(tempDir, "worktrees");
  const schedulesFile = path.join(tempDir, "state", "desktop-schedules.json");
  const scheduleRunsFile = path.join(tempDir, "state", "desktop-schedule-runs.json");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.email", "test@equaxis.local"]);
  runGit(repoDir, ["config", "user.name", "Equaxis Test"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis Repo\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "chore: init"]);

  const services = new EquaxisServices({ repoRoot });
  await upsertScheduledTask(
    {
      cwd: repoDir,
      task: {
        id: "real-wt-task",
        name: "Real Worktree Patch Task",
        schedule: "every 15m",
        prompt: "Update README and add artifact",
        cwd: repoDir,
        isolatedWorktree: true,
        enforceIsolatedWorktree: true,
        maxBudgetUsd: 1.0,
        enabled: true
      }
    },
    services,
    schedulesFile
  );

  // 1. 验证默认基于 git status --short / git diff 的隔离 Worktree Patch 采集与字节上限截断
  const runner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile: scheduleRunsFile,
    maxPatchBytes: 420,
    getWorkspaces: () => [repoDir],
    createWorktree: async ({ cwd, branch }) => {
      const wtPath = path.join(worktreesDir, branch.replace(/[^a-zA-Z0-9_-]/g, "_"));
      runGit(cwd, ["worktree", "add", "-b", branch, wtPath]);
      return { ok: true, path: wtPath, branch };
    },
    executor: async ({ runCwd }) => {
      assert.notEqual(path.resolve(runCwd), path.resolve(repoDir));
      fs.writeFileSync(
        path.join(runCwd, "README.md"),
        `# Equaxis Repo\n${"line-change-payload-0123456789\n".repeat(30)}`,
        "utf8"
      );
      fs.writeFileSync(path.join(runCwd, "generated-note.txt"), "created in isolated wt\n", "utf8");
      return {
        costUsd: 0.0325,
        inputTokens: 500,
        outputTokens: 150
      };
    }
  });

  const wtRun = await runner.runTaskNow(repoDir, "real-wt-task", new Date("2026-12-04T10:15:00.000Z"));
  assert.equal(wtRun.ok, true);
  assert.equal(wtRun.task.lastStatus, "ok");
  assert.equal(wtRun.task.runCount, 1);
  assert.equal(wtRun.task.totalCostUsd, 0.0325);
  assert.ok(wtRun.task.lastWorktreeBranch?.startsWith("sched/real-wt-task-"));
  // 主仓库必须完全保持干净
  assert.equal(runGit(repoDir, ["status", "--short"]).trim(), "");

  const wtHist = queryScheduledRunHistory(
    { cwd: repoDir, taskId: "real-wt-task" },
    { historyFile: scheduleRunsFile, maxPatchBytes: 420 }
  );
  assert.equal(wtHist.totalRuns, 1);
  assert.equal(wtHist.runs[0].isolatedWorktree, true);
  assert.equal(wtHist.runs[0].changedFilesCount, 2);
  assert.match(wtHist.runs[0].diffStat ?? "", /README\.md/);
  assert.match(wtHist.runs[0].diffStat ?? "", /generated-note\.txt/);
  assert.ok((wtHist.runs[0].patchPreview ?? "").length > 0);
  assert.ok(Buffer.byteLength(wtHist.runs[0].patchPreview ?? "", "utf8") <= 420);

  // 2. 验证 DesktopRuntime.invokeRpc("scheduledRunHistory", ...) 与完整运行时闭环
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoDir,
    uiStateFile: path.join(tempDir, "state", "ui-state.json"),
    schedulesFile,
    scheduleRunsFile,
    settingsFile: path.join(tempDir, "state", "settings.json"),
    projectsFile: path.join(tempDir, "state", "projects.json"),
    autoStartScheduleRunner: false,
    scheduleRunnerExecutor: async () => ({
      costUsd: 0.0175,
      inputTokens: 200,
      outputTokens: 80,
      changedFilesCount: 1,
      diffStat: " app.ts | 2 +-",
      patchPreview: "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new\n"
    })
  });
  t.after(async () => {
    await runtime.dispose();
  });

  await runtime.invokeRpc("scheduledUpsert", {
    cwd: repoDir,
    task: {
      id: "rt-task",
      name: "Runtime Governed Task",
      schedule: "every 30m",
      prompt: "Check health",
      cwd: repoDir,
      isolatedWorktree: false,
      enforceIsolatedWorktree: false,
      maxBudgetUsd: 0.2,
      enabled: true
    }
  });

  const runResult = await runtime.invokeRpc("schedulesRunNow", {
    cwd: repoDir,
    id: "rt-task"
  });
  assert.equal(runResult.ok, true);
  assert.equal(runResult.task.runCount, 1);
  assert.equal(runResult.task.totalCostUsd, 0.0175);

  const rtHistory = await runtime.invokeRpc("scheduledRunHistory", {
    cwd: repoDir,
    taskId: "rt-task",
    limit: 20
  });
  assert.equal(rtHistory.totalRuns, 1);
  assert.equal(rtHistory.totalCostUsd, 0.0175);
  assert.equal(rtHistory.runs.length, 1);
  assert.equal(rtHistory.runs[0].taskId, "rt-task");
  assert.equal(rtHistory.runs[0].status, "ok");
  assert.match(rtHistory.runs[0].patchPreview ?? "", /\+new/);

  // 未授权工作区必须被拒绝
  await assert.rejects(
    () =>
      runtime.invokeRpc("scheduledRunHistory", {
        cwd: path.join(tempDir, "unauthorized-dir")
      }),
    /Unauthorized workspace/i
  );
});

test("schedule-validation 与 upsertScheduledTask 严格拦截非法 Cron 字符串并放行合法 5 段式 Cron 与间隔预设", async (t) => {
  const validationOut = path.join(tmpBuildDir, "schedule-validation.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "shared", "schedule-validation.ts")],
    outfile: validationOut,
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "node22",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    logLevel: "silent"
  });
  const sv = await import(pathToFileURL(validationOut).href);

  for (const good of ["0 9 * * 1-5", "*/30 * * * *", "0 2 * * 0", "0 18 * * 7", "every 30m", "every 1h", "every 45s"]) {
    assert.equal(sv.isValidScheduleExpression(good), true, `expected valid: ${good}`);
  }
  for (const bad of ["not-a-valid-cron", "", "* * *", "60 * * * *", "* 25 * * *", "* * 0 * *", "*/0 * * * *", "10-5 * * * *", "every 0m"]) {
    assert.equal(sv.isValidScheduleExpression(bad), false, `expected invalid: ${bad}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sched-cron-guard-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  fs.mkdirSync(workspaceDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });
  await assert.rejects(
    () =>
      upsertScheduledTask(
        {
          cwd: workspaceDir,
          task: {
            id: "bad-cron",
            name: "Bad Cron",
            schedule: "not-a-valid-cron",
            prompt: "Run",
            cwd: workspaceDir,
            isolatedWorktree: false,
            enabled: true
          }
        },
        services,
        schedulesFile
      ),
    /Invalid schedule/i
  );
});
