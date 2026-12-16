import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-pr-service-test-${process.pid}-`)
);
process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译目录失败时忽略
  }
});

async function compileModules() {
  const prServiceOut = path.join(tmpBuildDir, "pr-service.mjs");
  const runtimeOut = path.join(tmpBuildDir, "desktop-runtime.mjs");

  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "pr-service.ts")],
      outfile: prServiceOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "desktop-runtime.ts")],
      outfile: runtimeOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "ws", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    })
  ]);

  const [prServiceMod, runtimeMod] = await Promise.all([
    import(pathToFileURL(prServiceOut).href),
    import(pathToFileURL(runtimeOut).href)
  ]);

  return { prServiceMod, runtimeMod };
}

const { prServiceMod, runtimeMod } = await compileModules();
const { PrService } = prServiceMod;
const { DesktopRuntime } = runtimeMod;

function makePrRaw(overrides = {}) {
  return {
    number: 56,
    title: "feat(desktop,harness): PR 生命周期顶栏面板与受控 Auto-Merge",
    url: "https://github.com/6Riemann9/equaxis-agent/pull/56",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/pr-lifecycle-autofix",
    baseRefName: "main",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "Verify Core",
        workflowName: "verify",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://github.com/6Riemann9/equaxis-agent/actions/runs/900100200/job/1"
      }
    ],
    latestReviews: [
      { author: { login: "reviewer" }, state: "APPROVED", body: "LGTM" }
    ],
    reviewThreads: [],
    ...overrides
  };
}

test("PrService.getPrStatus 正确解析 PR、静默降级无 gh/无 PR，并拦截非法参数注入", async () => {
  const service = new PrService({
    execImpl: async (_cmd, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return { stdout: JSON.stringify(makePrRaw()), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    }
  });

  const snap = await service.getPrStatus({ cwd: repoRoot });
  assert.equal(snap.hasPr, true);
  assert.equal(snap.ghAvailable, true);
  assert.equal(snap.number, 56);
  assert.equal(snap.ciStatus, "pass");
  assert.equal(snap.reviewDecision, "APPROVED");

  // 无 gh CLI 时静默降级
  const noGhService = new PrService({
    execImpl: async () => {
      const err = new Error("spawn gh ENOENT");
      err.code = "ENOENT";
      throw err;
    }
  });
  const noGh = await noGhService.getPrStatus({ cwd: repoRoot });
  assert.equal(noGh.ghAvailable, false);
  assert.equal(noGh.hasPr, false);

  // 分支注入拦截
  await assert.rejects(
    () => service.getPrStatus({ cwd: repoRoot, branch: "--repo=evil/repo" }),
    /非法的 Git 分支名称/
  );
  await assert.rejects(
    () => service.getPrStatus({ cwd: repoRoot, prNumber: -5 }),
    /非法的 PR 编号/
  );
});

test("PrService.runAutofix 强制隔离 Worktree，并严格校验轮数夹紧与 Cost Brake 预算上限", async () => {
  const failingRaw = makePrRaw({
    reviewDecision: "CHANGES_REQUESTED",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "Verify Desktop (windows-latest)",
        workflowName: "verify",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/6Riemann9/equaxis-agent/actions/runs/777888999/job/5"
      }
    ],
    reviewThreads: [
      {
        isResolved: false,
        comments: {
          nodes: [
            {
              author: { login: "alice" },
              path: "desktop/src/main/pr-service.ts",
              line: 120,
              body: "补充超时处理"
            }
          ]
        }
      }
    ]
  });

  const service = new PrService({
    execImpl: async (_cmd, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return { stdout: JSON.stringify(failingRaw), stderr: "" };
      }
      if (args[0] === "run" && args[1] === "view" && args[2] === "777888999") {
        return { stdout: "FAIL: assertion mismatch\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    }
  });

  // 轮数夹紧：99 -> 5，且强制 isolatedWorktree = true
  const okPlan = await service.runAutofix({
    cwd: repoRoot,
    maxRounds: 99,
    maxCostUsd: 3.5,
    spentUsd: 0.4
  });
  assert.equal(okPlan.ok, true);
  assert.equal(okPlan.blocked, false);
  assert.equal(okPlan.isolatedWorktree, true);
  assert.equal(okPlan.maxRounds, 5);
  assert.equal(okPlan.costBrake.maxCostUsd, 3.5);
  assert.equal(okPlan.failedChecks.length, 1);
  assert.match(okPlan.failedChecks[0].logExcerpt ?? "", /assertion mismatch/);
  assert.equal(okPlan.unresolvedReviews.length, 1);
  assert.match(okPlan.prompt, /\/autofix-pr/);

  // 轮数超限拦截
  const roundExceeded = await service.runAutofix({
    cwd: repoRoot,
    maxRounds: 2,
    currentRound: 3
  });
  assert.equal(roundExceeded.ok, false);
  assert.equal(roundExceeded.blocked, true);
  assert.match(roundExceeded.blockReason ?? "", /最大修复轮数上限/);

  // 预算熔断拦截
  const costBlocked = await service.runAutofix({
    cwd: repoRoot,
    maxCostUsd: 1.0,
    spentUsd: 1.0
  });
  assert.equal(costBlocked.ok, false);
  assert.equal(costBlocked.blocked, true);
  assert.equal(costBlocked.costBrake.triggered, true);
  assert.match(costBlocked.blockReason ?? "", /Cost Brake/);
});

test("PrService.autoMerge 四条件任一失败绝不执行 gh pr merge，全过时才受控合并", async () => {
  let currentRaw = makePrRaw();
  const mergeCalls = [];
  const service = new PrService({
    execImpl: async (_cmd, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return { stdout: JSON.stringify(currentRaw), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeCalls.push(args);
        return { stdout: "Merged pull request #56", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    }
  });

  // 1) 用户未开启开关 -> 拦截
  const deniedUserOff = await service.autoMerge({
    cwd: repoRoot,
    userAutoMergeEnabled: false,
    equaxisGatePassed: true
  });
  assert.equal(deniedUserOff.allowed, false);
  assert.equal(deniedUserOff.merged, false);
  assert.equal(mergeCalls.length, 0);

  // 2) Equaxis 门禁未通过 -> 拦截
  const deniedEquaxis = await service.autoMerge({
    cwd: repoRoot,
    userAutoMergeEnabled: true,
    equaxisGatePassed: false
  });
  assert.equal(deniedEquaxis.allowed, false);
  assert.equal(deniedEquaxis.gate.equaxisGatePassed, false);
  assert.equal(mergeCalls.length, 0);

  // 3) 存在未解决评论 -> 拦截
  currentRaw = makePrRaw({
    reviewThreads: [{ isResolved: false, comments: { nodes: [{ body: "fix" }] } }]
  });
  const deniedReview = await service.autoMerge({
    cwd: repoRoot,
    userAutoMergeEnabled: true,
    equaxisGatePassed: true
  });
  assert.equal(deniedReview.allowed, false);
  assert.equal(deniedReview.gate.reviewApproved, false);
  assert.equal(mergeCalls.length, 0);

  // 4) 存在合并冲突 -> 拦截
  currentRaw = makePrRaw({ mergeable: "CONFLICTING" });
  const deniedConflict = await service.autoMerge({
    cwd: repoRoot,
    userAutoMergeEnabled: true,
    equaxisGatePassed: true
  });
  assert.equal(deniedConflict.allowed, false);
  assert.equal(deniedConflict.gate.mergeable, false);
  assert.equal(mergeCalls.length, 0);

  // 5) CI 失败 -> 拦截
  currentRaw = makePrRaw({
    statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }]
  });
  const deniedCi = await service.autoMerge({
    cwd: repoRoot,
    userAutoMergeEnabled: true,
    equaxisGatePassed: true
  });
  assert.equal(deniedCi.allowed, false);
  assert.equal(deniedCi.gate.ciGreen, false);
  assert.equal(mergeCalls.length, 0);

  // 6) 四条件全绿 -> 放行执行 gh pr merge 56 --squash
  currentRaw = makePrRaw();
  const merged = await service.autoMerge({
    cwd: repoRoot,
    userAutoMergeEnabled: true,
    equaxisGatePassed: true
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.allowed, true);
  assert.equal(merged.merged, true);
  assert.equal(mergeCalls.length, 1);
  assert.deepEqual(mergeCalls[0], ["pr", "merge", "56", "--squash"]);
});

test("DesktopRuntime.invokeRpc 集成路由 prStatus、prAutofix 与 prAutoMerge 并守卫未授权工作区", async (t) => {
  const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pr-rt-"));
  const mergeCommands = [];
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(tempStateDir, "ui-state.json"),
    schedulesFile: path.join(tempStateDir, "schedules.json"),
    connectorPoliciesFile: path.join(tempStateDir, "connector-policies.json"),
    settingsFile: path.join(tempStateDir, "settings.json"),
    mcpServersFile: path.join(tempStateDir, "mcp-servers.json"),
    userSkillsDir: path.join(tempStateDir, "skills"),
    projectsFile: path.join(tempStateDir, "projects.json"),
    scratchSessionsDir: path.join(tempStateDir, "scratch-sessions"),
    autoStartScheduleRunner: false,
    prExecImpl: async (_cmd, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return { stdout: JSON.stringify(makePrRaw()), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeCommands.push(args);
        return { stdout: "Merged #56", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    }
  });

  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(tempStateDir, { recursive: true, force: true });
  });

  const status = await runtime.invokeRpc("prStatus", { cwd: repoRoot });
  assert.equal(status.hasPr, true);
  assert.equal(status.number, 56);

  const plan = await runtime.invokeRpc("prAutofix", {
    cwd: repoRoot,
    maxRounds: 2,
    maxCostUsd: 1.5
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.isolatedWorktree, true);
  assert.equal(plan.maxRounds, 2);

  const blockedMerge = await runtime.invokeRpc("prAutoMerge", {
    cwd: repoRoot,
    userAutoMergeEnabled: false,
    equaxisGatePassed: true
  });
  assert.equal(blockedMerge.allowed, false);
  assert.equal(blockedMerge.merged, false);
  assert.equal(mergeCommands.length, 0);

  const okMerge = await runtime.invokeRpc("prAutoMerge", {
    cwd: repoRoot,
    userAutoMergeEnabled: true,
    equaxisGatePassed: true
  });
  assert.equal(okMerge.allowed, true);
  assert.equal(okMerge.merged, true);
  assert.equal(mergeCommands.length, 1);

  await assert.rejects(
    () => runtime.invokeRpc("prStatus", { cwd: tempStateDir }),
    /Unauthorized workspace cwd/
  );
});
