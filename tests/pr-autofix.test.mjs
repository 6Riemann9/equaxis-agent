import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAutofixPrPlan,
  collectPrFailureContext,
  evaluateAutoMergeGate,
  fetchCurrentBranchPrStatus,
  parsePrStatusSnapshot,
  validateBranchName,
  validatePrNumber
} from "../src/pr-autofix.mjs";

function makePassingRawPr(overrides = {}) {
  return {
    number: 56,
    title: "feat(desktop): PR 生命周期监控与受控自动合并",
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
        name: "Verify Core (ubuntu-latest)",
        workflowName: "verify",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://github.com/6Riemann9/equaxis-agent/actions/runs/123456789/job/1"
      },
      {
        __typename: "CheckRun",
        name: "Verify Desktop (windows-latest)",
        workflowName: "verify",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://github.com/6Riemann9/equaxis-agent/actions/runs/123456789/job/2"
      },
      {
        __typename: "StatusContext",
        context: "lint/conventional-commits",
        state: "SUCCESS",
        targetUrl: "https://github.com/6Riemann9/equaxis-agent/runs/99"
      }
    ],
    latestReviews: [
      {
        author: { login: "reviewer-a" },
        state: "APPROVED",
        body: "LGTM"
      }
    ],
    reviewThreads: [
      {
        isResolved: true,
        comments: { nodes: [{ author: { login: "reviewer-a" }, body: "fixed" }] }
      }
    ],
    ...overrides
  };
}

test("parsePrStatusSnapshot 正确解析 CheckRun/StatusContext、未解决线程与空状态", () => {
  const emptySnap = parsePrStatusSnapshot("");
  assert.equal(emptySnap.hasPr, false);
  assert.equal(emptySnap.available, false);
  assert.equal(emptySnap.number, null);

  const mixed = parsePrStatusSnapshot(
    makePassingRawPr({
      reviewDecision: "",
      latestReviews: undefined,
      reviews: [
        { author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "请补充边界测试" },
        { author: { login: "bob" }, state: "APPROVED", body: "ok" }
      ],
      reviewThreads: [
        { isResolved: false, comments: { nodes: [{ body: "缺少空值保护" }] } },
        { isResolved: false, comments: { nodes: [{ body: "补充中文注释" }] } },
        { isResolved: true, comments: { nodes: [{ body: "已处理" }] } }
      ],
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "unit-tests",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://github.com/o/r/actions/runs/888888/job/10"
        },
        {
          __typename: "CheckRun",
          name: "e2e-tests",
          status: "IN_PROGRESS",
          conclusion: ""
        },
        {
          __typename: "CheckRun",
          name: "optional-check",
          status: "COMPLETED",
          conclusion: "SKIPPED"
        }
      ]
    })
  );

  assert.equal(mixed.hasPr, true);
  assert.equal(mixed.number, 56);
  assert.equal(mixed.ciStatus, "fail");
  assert.deepEqual(mixed.checksSummary, {
    total: 3,
    passed: 0,
    failed: 1,
    pending: 1,
    skipped: 1
  });
  assert.equal(mixed.checks[0].runId, "888888");
  assert.equal(mixed.reviewDecision, "CHANGES_REQUESTED");
  assert.equal(mixed.unresolvedCommentCount, 2);
});

test("fetchCurrentBranchPrStatus 支持注入 execImpl 离线探测并静默处理无 gh / 无 PR", async () => {
  const calls = [];
  const snapshot = await fetchCurrentBranchPrStatus({
    cwd: process.cwd(),
    branch: "feat/pr-lifecycle-autofix",
    execImpl: async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "pr" && args[1] === "view") {
        const raw = makePassingRawPr();
        delete raw.reviewThreads;
        return { stdout: JSON.stringify(raw), stderr: "" };
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        isResolved: false,
                        comments: {
                          nodes: [{ author: { login: "sec" }, body: "请校验参数", path: "src/pr-autofix.mjs", line: 42 }]
                        }
                      }
                    ]
                  }
                }
              }
            }
          }),
          stderr: ""
        };
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    }
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, "gh");
  assert.equal(calls[0].args[2], "feat/pr-lifecycle-autofix");
  assert.equal(snapshot.hasPr, true);
  assert.equal(snapshot.ghAvailable, true);
  assert.equal(snapshot.unresolvedCommentCount, 1);
  assert.equal(snapshot.ciStatus, "pass");

  // 缺失 gh CLI 时静默降级，不抛出异常
  const noGh = await fetchCurrentBranchPrStatus({
    cwd: process.cwd(),
    execImpl: async () => {
      const err = new Error("spawn gh ENOENT");
      err.code = "ENOENT";
      throw err;
    }
  });
  assert.equal(noGh.ghAvailable, false);
  assert.equal(noGh.hasPr, false);
  assert.equal(noGh.available, false);

  // 分支未关联 PR 时静默返回 hasPr: false
  const noPr = await fetchCurrentBranchPrStatus({
    cwd: process.cwd(),
    execImpl: async () => {
      const err = new Error("no pull requests found for branch \"feat/local-only\"");
      err.stderr = err.message;
      throw err;
    }
  });
  assert.equal(noPr.ghAvailable, true);
  assert.equal(noPr.hasPr, false);
});

test("validateBranchName 与 validatePrNumber 严格拦截命令注入与非法参数", async () => {
  assert.equal(validatePrNumber(56), 56);
  assert.equal(validatePrNumber("56"), 56);
  assert.equal(validateBranchName("feat/pr-lifecycle-autofix"), "feat/pr-lifecycle-autofix");

  for (const badBranch of [
    "",
    "--upload-pack=evil",
    "-f",
    "feat;rm -rf /",
    "feat$(whoami)",
    "feat`id`",
    "feat..main",
    "feat branch",
    "feat.lock"
  ]) {
    assert.throws(() => validateBranchName(badBranch), /非法的 Git 分支名称/);
  }

  for (const badNumber of [0, -1, 1.5, "0", "56 --admin", "abc", null]) {
    assert.throws(() => validatePrNumber(badNumber));
  }

  await assert.rejects(
    () => fetchCurrentBranchPrStatus({ cwd: process.cwd(), branch: "--repo=evil/repo" }),
    /非法的 Git 分支名称/
  );
});

test("collectPrFailureContext 采集失败 CI 日志与未解决 Review 意见", async () => {
  const rawFailedPr = makePassingRawPr({
    reviewDecision: "CHANGES_REQUESTED",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "Verify Core (windows-latest)",
        workflowName: "verify",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/6Riemann9/equaxis-agent/actions/runs/555666777/job/9"
      }
    ],
    reviewThreads: [
      {
        isResolved: false,
        comments: {
          nodes: [
            {
              author: { login: "maintainer" },
              path: "src/pr-autofix.mjs",
              line: 88,
              body: "需要补充 costBrake 超限用例"
            }
          ]
        }
      }
    ]
  });

  const ctx = await collectPrFailureContext({
    cwd: process.cwd(),
    pr: rawFailedPr,
    execImpl: async (_cmd, args) => {
      if (args[0] === "run" && args[1] === "view" && args[2] === "555666777") {
        return {
          stdout: "step 1 ok\nError: AssertionError at tests/pr-autofix.test.mjs:12\n",
          stderr: ""
        };
      }
      return { stdout: "", stderr: "" };
    }
  });

  assert.equal(ctx.prNumber, 56);
  assert.equal(ctx.failedChecks.length, 1);
  assert.equal(ctx.failedChecks[0].runId, "555666777");
  assert.match(ctx.failedChecks[0].logExcerpt, /AssertionError/);
  assert.equal(ctx.unresolvedReviews.length, 1);
  assert.equal(ctx.unresolvedReviews[0].author, "maintainer");
  assert.equal(ctx.unresolvedReviews[0].path, "src/pr-autofix.mjs");
  assert.match(ctx.summaryText, /Verify Core \(windows-latest\)/);
});

test("buildAutofixPrPlan 强制隔离 Worktree，并严格受 maxRounds（默认 3 夹紧）与 costBrake 约束", () => {
  const pr = parsePrStatusSnapshot(makePassingRawPr());

  // 默认 maxRounds = 3，即使显式尝试传 isolatedWorktree: false 仍强制隔离
  const defaultPlan = buildAutofixPrPlan({
    cwd: process.cwd(),
    pr,
    isolatedWorktree: false
  });
  assert.equal(defaultPlan.ok, true);
  assert.equal(defaultPlan.blocked, false);
  assert.equal(defaultPlan.isolatedWorktree, true);
  assert.equal(defaultPlan.maxRounds, 3);
  assert.equal(defaultPlan.costBrake.maxCostUsd, 2.0);
  assert.match(defaultPlan.worktreeBranch, /^autofix\/pr-56-/);
  assert.match(defaultPlan.prompt, /\/autofix-pr/);
  assert.equal(defaultPlan.steps[0].kind, "worktree");

  // maxRounds 夹紧测试：0 -> 1，99 -> 5
  const clampedLow = buildAutofixPrPlan({ cwd: process.cwd(), pr, maxRounds: 0 });
  assert.equal(clampedLow.maxRounds, 1);

  const clampedHigh = buildAutofixPrPlan({ cwd: process.cwd(), pr, maxRounds: 99 });
  assert.equal(clampedHigh.maxRounds, 5);

  // 超过 maxRounds 上限被阻断
  const roundBlocked = buildAutofixPrPlan({
    cwd: process.cwd(),
    pr,
    maxRounds: 2,
    currentRound: 3
  });
  assert.equal(roundBlocked.ok, false);
  assert.equal(roundBlocked.blocked, true);
  assert.match(roundBlocked.blockReason ?? "", /最大修复轮数上限/);

  // 触发 costBrake 熔断（已花费 >= 上限）
  const budgetBlocked = buildAutofixPrPlan({
    cwd: process.cwd(),
    pr,
    maxCostUsd: 1.5,
    spentUsd: 1.55
  });
  assert.equal(budgetBlocked.ok, false);
  assert.equal(budgetBlocked.blocked, true);
  assert.equal(budgetBlocked.costBrake.triggered, true);
  assert.match(budgetBlocked.blockReason ?? "", /Cost Brake/);
});

test("evaluateAutoMergeGate 严格校验四条件且缺一不可", () => {
  const greenPr = parsePrStatusSnapshot(makePassingRawPr());

  // 1) 四条件全部满足 -> 放行
  const passGate = evaluateAutoMergeGate({
    pr: greenPr,
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(passGate.allowed, true);
  assert.deepEqual(passGate.reasons, []);
  assert.deepEqual(passGate.checks, {
    ciGreen: true,
    reviewApproved: true,
    equaxisGatePassed: true,
    userAutoMergeEnabled: true,
    mergeable: true,
    prOpenAndReady: true
  });

  // 2) 条件1失败：CI 存在失败或 pending 或无 checks
  const failCi = evaluateAutoMergeGate({
    pr: makePassingRawPr({
      statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }]
    }),
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(failCi.allowed, false);
  assert.equal(failCi.checks.ciGreen, false);
  assert.ok(failCi.reasons.some((r) => /CI/.test(r)));

  const pendingCi = evaluateAutoMergeGate({
    pr: makePassingRawPr({
      statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "IN_PROGRESS", conclusion: "" }]
    }),
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(pendingCi.allowed, false);
  assert.equal(pendingCi.checks.ciGreen, false);

  // 3) 条件2失败：必需审查未通过 / CHANGES_REQUESTED / 未解决评论
  const reviewRequired = evaluateAutoMergeGate({
    pr: makePassingRawPr({ reviewDecision: "REVIEW_REQUIRED", latestReviews: [] }),
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(reviewRequired.allowed, false);
  assert.equal(reviewRequired.checks.reviewApproved, false);

  const unresolvedComments = evaluateAutoMergeGate({
    pr: makePassingRawPr({
      reviewThreads: [{ isResolved: false, comments: { nodes: [{ body: "fix" }] } }]
    }),
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(unresolvedComments.allowed, false);
  assert.equal(unresolvedComments.checks.reviewApproved, false);
  assert.ok(unresolvedComments.reasons.some((r) => /未解决/.test(r)));

  // 4) 条件3失败：equaxisGatePassed !== true
  const equaxisGateFail = evaluateAutoMergeGate({
    pr: greenPr,
    equaxisGatePassed: false,
    userAutoMergeEnabled: true
  });
  assert.equal(equaxisGateFail.allowed, false);
  assert.equal(equaxisGateFail.checks.equaxisGatePassed, false);

  // 5) 条件4失败：userAutoMergeEnabled !== true 或存在合并冲突
  const userOff = evaluateAutoMergeGate({
    pr: greenPr,
    equaxisGatePassed: true,
    userAutoMergeEnabled: false
  });
  assert.equal(userOff.allowed, false);
  assert.equal(userOff.checks.userAutoMergeEnabled, false);

  const conflicting = evaluateAutoMergeGate({
    pr: makePassingRawPr({ mergeable: "CONFLICTING" }),
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(conflicting.allowed, false);
  assert.equal(conflicting.checks.mergeable, false);
  assert.ok(conflicting.reasons.some((r) => /冲突/.test(r)));

  // 6) Draft PR 拦截
  const draftPr = evaluateAutoMergeGate({
    pr: makePassingRawPr({ isDraft: true }),
    equaxisGatePassed: true,
    userAutoMergeEnabled: true
  });
  assert.equal(draftPr.allowed, false);
  assert.equal(draftPr.checks.prOpenAndReady, false);
});
