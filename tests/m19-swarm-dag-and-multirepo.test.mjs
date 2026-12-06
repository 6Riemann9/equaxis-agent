import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  MultiRepoWorkspaceGroup,
  cleanupMultiRepoWorktrees,
  createMultiRepoWorktrees,
  executeCrossRepoRefactor
} from "../src/swarm/multi-repo-orchestrator.mjs";
import {
  executeSwarmWorkflowDag,
  parseAndValidateWorkflowDag
} from "../src/swarm/workflow-dag.mjs";
import { parseWorkflowYaml } from "../src/swarm/yaml-lite.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGitSync(cwd, args) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
}

function initGitRepo(repoDir, files) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(repoDir, ["init", "-b", "main"]);
  runGitSync(repoDir, ["config", "user.email", "test@equaxis.local"]);
  runGitSync(repoDir, ["config", "user.name", "Equaxis Test"]);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  runGitSync(repoDir, ["add", ...Object.keys(files)]);
  runGitSync(repoDir, ["commit", "-m", "chore: initial commit"]);
}

test("yaml-lite 解析标量/列表/引号/注释并严格拦截原型污染键", () => {
  const yaml = `
# Swarm workflow header comment
version: 1
name: "feature #139 pipeline"
enabled: true
disabled: false
optionalNote: null
emptyQuoted: ""
singleQuoted: 'it''s ok'
tags: [alpha, "beta, gamma", 42]
nodes:
  - id: plan
    kind: plan # inline comment
    allowedTools:
      - read
      - ast_inspect
`;
  const parsed = parseWorkflowYaml(yaml);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.name, "feature #139 pipeline");
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.disabled, false);
  assert.equal(parsed.optionalNote, null);
  assert.equal(parsed.emptyQuoted, "");
  assert.equal(parsed.singleQuoted, "it's ok");
  assert.deepEqual(parsed.tags, ["alpha", "beta, gamma", 42]);
  assert.equal(parsed.nodes.length, 1);
  assert.deepEqual(parsed.nodes[0].allowedTools, ["read", "ast_inspect"]);

  assert.throws(() => parseWorkflowYaml("__proto__:\n  polluted: true"), /Forbidden YAML key "__proto__"/);
  assert.throws(() => parseWorkflowYaml("a:\n  constructor: bad"), /Forbidden YAML key "constructor"/);
  assert.throws(() => parseWorkflowYaml("a: { prototype: 1 }"), /Forbidden YAML key "prototype"/);
  assert.throws(() => parseWorkflowYaml("a:\n\tb: 1"), /tabs/i);
});

test("workflow-dag 静态校验防线：空图、重名、未知依赖、DFS 环路、负预算、非法超时与只读越权", () => {
  assert.throws(
    () => parseAndValidateWorkflowDag({ version: 1, name: "empty", nodes: [] }),
    /non-empty nodes\[\]/i
  );

  assert.throws(
    () =>
      parseAndValidateWorkflowDag({
        version: 1,
        name: "dup",
        nodes: [
          { id: "n1", kind: "plan" },
          { id: "n1", kind: "implement" }
        ]
      }),
    /Duplicate workflow node id "n1"/
  );

  assert.throws(
    () =>
      parseAndValidateWorkflowDag({
        version: 1,
        name: "missing-dep",
        nodes: [{ id: "impl", kind: "implement", dependsOn: ["ghost"] }]
      }),
    /Unknown dependency "ghost"/
  );

  assert.throws(
    () =>
      parseAndValidateWorkflowDag(`
version: 1
name: cyclic
nodes:
  - id: a
    kind: plan
    dependsOn: [c]
  - id: b
    kind: implement
    dependsOn: [a]
  - id: c
    kind: review
    dependsOn: [b]
`),
    /Circular dependency detected.*a -> c -> b -> a/
  );

  assert.throws(
    () =>
      parseAndValidateWorkflowDag({
        version: 1,
        name: "neg-budget",
        maxTotalBudgetUsd: -0.1,
        nodes: [{ id: "p", kind: "plan" }]
      }),
    /Invalid maxTotalBudgetUsd/
  );

  assert.throws(
    () =>
      parseAndValidateWorkflowDag({
        version: 1,
        name: "bad-timeout",
        nodes: [{ id: "p", kind: "plan", timeoutMs: 0 }]
      }),
    /Invalid nodes\["p"\]\.timeoutMs/
  );

  // 只读节点越权声明写文件 / bash 工具：默认拦截，warn 模式输出策略告警
  const unsafePlan = {
    version: 1,
    name: "unsafe-ro",
    nodes: [{ id: "plan", kind: "plan", allowedTools: ["read", "bash"] }]
  };
  assert.throws(() => parseAndValidateWorkflowDag(unsafePlan), /Read-only node "plan".*bash/);

  const warned = parseAndValidateWorkflowDag(unsafePlan, { readOnlyPolicy: "warn" });
  assert.equal(warned.warnings.length, 1);
  assert.equal(warned.warnings[0].code, "READ_ONLY_TOOL_PRIVILEGE");
});

test("端到端 1：4+ 节点并发扇出/扇入流水线，审阅 FAIL 拦截合并并回流 repair，复审 PASS 后执行 merge", async () => {
  const workflowYaml = `
version: 1
name: m19-e2e-branch-merge
maxTotalBudgetUsd: 5.0
maxRepairLoops: 3
nodes:
  - id: plan
    kind: plan
    modelSlot: planner
    maxBudgetUsd: 0.5
    timeoutMs: 5000
    allowedTools: [read, ast_inspect]
    worktree: false
  - id: impl-api
    kind: implement
    dependsOn: [plan]
    modelSlot: worker
    worktree: wt-api
    allowedTools: [read, edit, write]
  - id: impl-sdk
    kind: implement
    dependsOn: [plan]
    modelSlot: worker
    worktree: wt-sdk
    allowedTools: [read, edit, write]
  - id: review
    kind: review
    dependsOn: [impl-api, impl-sdk]
    modelSlot: advisor
    allowedTools: [read, ast_inspect]
    onFail:
      routeTo: repair
      maxRetries: 2
  - id: repair
    kind: repair
    modelSlot: worker
    worktree: true
    allowedTools: [read, edit, bash]
  - id: merge
    kind: merge
    dependsOn: [review]
    allowedTools: [bash]
`;

  const dag = parseAndValidateWorkflowDag(workflowYaml);
  let activeImpls = 0;
  let maxConcurrentImpls = 0;
  let fixedByRepair = false;
  let mergeSeenBeforeReviewPass = false;
  const order = [];
  const events = [];

  const result = await executeSwarmWorkflowDag(dag, {
    onEvent: (ev) => events.push(ev.type),
    runNode: async ({ node, attempt, repairContext, upstreamResults }) => {
      order.push(`${node.id}#${attempt}`);
      if (node.id === "plan") {
        return { status: "pass", costUsd: 0.2, output: { planReady: true } };
      }
      if (node.id === "impl-api" || node.id === "impl-sdk") {
        assert.equal(upstreamResults.plan?.output?.planReady, true);
        activeImpls += 1;
        maxConcurrentImpls = Math.max(maxConcurrentImpls, activeImpls);
        await new Promise((r) => setTimeout(r, 25));
        activeImpls -= 1;
        return { status: "pass", costUsd: 0.35, output: { branch: node.id } };
      }
      if (node.id === "review") {
        assert.equal(upstreamResults["impl-api"]?.status, "pass");
        assert.equal(upstreamResults["impl-sdk"]?.status, "pass");
        if (!fixedByRepair) {
          return {
            status: "fail",
            costUsd: 0.25,
            diagnostics: { severity: "error", file: "src/api.mjs", message: "Missing schema version" }
          };
        }
        return { status: "pass", costUsd: 0.15, output: { approved: true } };
      }
      if (node.id === "repair") {
        assert.equal(repairContext?.failureNodeId, "review");
        assert.equal(repairContext?.attempt, 1);
        assert.equal(repairContext?.diagnostics?.message, "Missing schema version");
        fixedByRepair = true;
        return { status: "pass", costUsd: 0.3, output: { patched: true } };
      }
      if (node.id === "merge") {
        if (!fixedByRepair || upstreamResults.review?.status !== "pass") {
          mergeSeenBeforeReviewPass = true;
        }
        return { status: "pass", costUsd: 0.1, output: { merged: true } };
      }
      throw new Error(`Unexpected node ${node.id}`);
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "completed");
  assert.equal(result.mergeExecuted, true);
  assert.equal(mergeSeenBeforeReviewPass, false);
  assert.equal(maxConcurrentImpls, 2, "impl-api 与 impl-sdk 应并发执行");
  assert.equal(result.repairCycles, 1);
  assert.equal(result.totalCostUsd, 1.7);
  assert.equal(order[0], "plan#1");
  assert.ok(order.indexOf("review#1") > order.indexOf("impl-api#1"));
  assert.ok(order.indexOf("review#1") > order.indexOf("impl-sdk#1"));
  assert.ok(order.indexOf("repair#1") > order.indexOf("review#1"));
  assert.ok(order.indexOf("review#2") > order.indexOf("repair#1"));
  assert.equal(order[order.length - 1], "merge#1");
  assert.ok(events.includes("gate.fail"));
  assert.ok(events.includes("repair.route"));
  assert.ok(events.includes("repair.complete"));
});

test("端到端 2：预算刹车、最大修复次数与超时熔断均安全中止并确保 mergeExecuted === false", async () => {
  const baseYaml = `
version: 1
name: budget-brake-dag
maxTotalBudgetUsd: 1.0
maxRepairLoops: 3
nodes:
  - id: plan
    kind: plan
  - id: impl
    kind: implement
    dependsOn: [plan]
  - id: review
    kind: review
    dependsOn: [impl]
    onFail:
      routeTo: repair
      maxRetries: 3
  - id: repair
    kind: repair
  - id: merge
    kind: merge
    dependsOn: [review]
`;

  // 1) 修复循环超出 maxTotalBudgetUsd 时立即刹车，mergeExecuted 必须为 false
  const budgetRes = await executeSwarmWorkflowDag(baseYaml, {
    runNode: async ({ node }) => {
      if (node.id === "plan") return { status: "pass", costUsd: 0.2 };
      if (node.id === "impl") return { status: "pass", costUsd: 0.4 };
      if (node.id === "review") return { status: "fail", costUsd: 0.25, diagnostics: { reason: "still failing" } };
      if (node.id === "repair") return { status: "pass", costUsd: 0.3 }; // 累计 1.15 > 1.0
      if (node.id === "merge") throw new Error("merge must never execute on budget brake");
      return { status: "pass" };
    }
  });
  assert.equal(budgetRes.ok, false);
  assert.equal(budgetRes.status, "budget_exceeded");
  assert.equal(budgetRes.mergeExecuted, false);
  assert.equal(budgetRes.repairCycles, 1);
  assert.equal(budgetRes.totalCostUsd, 1.15);

  // 2) 超出 maxRepairLoops 时中止，mergeExecuted === false
  const repairCapRes = await executeSwarmWorkflowDag(
    {
      version: 1,
      name: "max-repair-cap",
      maxRepairLoops: 1,
      nodes: [
        { id: "impl", kind: "implement" },
        { id: "review", kind: "review", dependsOn: ["impl"], onFail: { routeTo: "repair", maxRetries: 1 } },
        { id: "repair", kind: "repair" },
        { id: "merge", kind: "merge", dependsOn: ["review"] }
      ]
    },
    {
      runNode: async ({ node }) => {
        if (node.id === "review") return { status: "fail", diagnostics: { code: "E_LINT" } };
        if (node.id === "merge") throw new Error("merge must not run");
        return { status: "pass", costUsd: 0.05 };
      }
    }
  );
  assert.equal(repairCapRes.ok, false);
  assert.equal(repairCapRes.status, "max_repairs_exceeded");
  assert.equal(repairCapRes.mergeExecuted, false);
  assert.equal(repairCapRes.repairCycles, 1);

  // 3) 节点超时熔断，mergeExecuted === false
  const timeoutRes = await executeSwarmWorkflowDag(
    {
      version: 1,
      name: "timeout-dag",
      nodes: [
        { id: "slow-eval", kind: "eval", timeoutMs: 30 },
        { id: "merge", kind: "merge", dependsOn: ["slow-eval"] }
      ]
    },
    {
      runNode: async ({ node }) => {
        if (node.id === "slow-eval") {
          await new Promise((resolve) => setTimeout(resolve, 180));
          return { status: "pass" };
        }
        return { status: "pass" };
      }
    }
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.status, "timeout");
  assert.equal(timeoutRes.mergeExecuted, false);

  // 4) 单节点 maxBudgetUsd 超限立即刹车，mergeExecuted === false
  const nodeBudgetRes = await executeSwarmWorkflowDag(
    {
      version: 1,
      name: "node-budget-cap",
      nodes: [
        { id: "impl", kind: "implement", maxBudgetUsd: 0.25 },
        { id: "merge", kind: "merge", dependsOn: ["impl"] }
      ]
    },
    {
      runNode: async ({ node }) => (node.id === "impl" ? { status: "pass", costUsd: 0.3 } : { status: "pass" })
    }
  );
  assert.equal(nodeBudgetRes.ok, false);
  assert.equal(nodeBudgetRes.status, "budget_exceeded");
  assert.equal(nodeBudgetRes.mergeExecuted, false);

  // 5) routeTo 指向前置节点 implement 时，修复成功后自动重跑中间 eval 与失败门禁 review
  const recheckSeq = [];
  let implFixed = false;
  const routeUpstreamRes = await executeSwarmWorkflowDag(
    {
      version: 1,
      name: "upstream-recheck",
      nodes: [
        { id: "impl", kind: "implement" },
        { id: "eval", kind: "eval", dependsOn: ["impl"] },
        { id: "review", kind: "review", dependsOn: ["eval"], onFail: { routeTo: "impl", maxRetries: 2 } },
        { id: "merge", kind: "merge", dependsOn: ["review"] }
      ]
    },
    {
      runNode: async ({ node, repairContext }) => {
        recheckSeq.push(node.id);
        if (node.id === "impl" && repairContext?.failureNodeId === "review") implFixed = true;
        if (node.id === "review" && !implFixed) return { status: "fail", diagnostics: { msg: "fix impl" } };
        return { status: "pass", costUsd: 0.05 };
      }
    }
  );
  assert.equal(routeUpstreamRes.ok, true);
  assert.equal(routeUpstreamRes.mergeExecuted, true);
  assert.deepEqual(recheckSeq, ["impl", "eval", "review", "impl", "eval", "review", "merge"]);
});

test("端到端 3：真实双本地 Git 仓库跨仓联合重构（通过生成互链 PR 与补丁，未同步修改则契约阻断发布）", async (t) => {
  const sandboxDir = makeTempDir("equaxis-multirepo-e2e-");
  t.after(() => fs.rmSync(sandboxDir, { recursive: true, force: true }));

  const apiRepo = path.join(sandboxDir, "api-repo");
  const sdkRepo = path.join(sandboxDir, "sdk-repo");
  const worktreeBase = path.join(sandboxDir, "worktrees");

  initGitRepo(apiRepo, {
    "package.json": '{\n  "name": "api-repo",\n  "type": "module"\n}\n',
    "src/user.mjs": "export function getUserProfile() {\n  return { id: 101, name: 'Ada' };\n}\n"
  });

  const contractCheckScript = [
    'import assert from "node:assert/strict";',
    'import path from "node:path";',
    'import { pathToFileURL } from "node:url";',
    'const apiRoot = process.env.EQUAXIS_WORKTREE_API_REPO;',
    'assert.ok(apiRoot, "Missing EQUAXIS_WORKTREE_API_REPO");',
    'const sdkMod = await import(pathToFileURL(path.resolve("src/client.mjs")).href);',
    'const out = await sdkMod.fetchUserSummary(apiRoot);',
    'assert.equal(out.id, 101);',
    'assert.equal(typeof out.displayName, "string");',
    'assert.ok(out.displayName.length > 0, "displayName must be populated");',
    'console.log("CONTRACT_OK:" + out.displayName);'
  ].join("\n") + "\n";

  initGitRepo(sdkRepo, {
    "package.json": '{\n  "name": "sdk-repo",\n  "type": "module"\n}\n',
    "src/client.mjs": [
      'import path from "node:path";',
      'import { pathToFileURL } from "node:url";',
      "export async function fetchUserSummary(apiRoot) {",
      '  const api = await import(pathToFileURL(path.join(apiRoot, "src/user.mjs")).href);',
      "  const user = api.getUserProfile();",
      "  return { id: user.id, displayName: user.name };",
      "}"
    ].join("\n") + "\n",
    "verify-contract.mjs": contractCheckScript
  });

  const group = new MultiRepoWorkspaceGroup({
    groupId: "platform-core",
    repos: [
      { id: "api-repo", repoRoot: apiRepo, baseBranch: "main" },
      {
        id: "sdk-repo",
        repoRoot: sdkRepo,
        baseBranch: "main",
        contractTestCommand: [process.execPath, "verify-contract.mjs"]
      }
    ]
  });

  // 正例：同步修改 api-repo 接口字段为 fullName 并同步更新 sdk-repo 调用代码
  const passResult = await executeCrossRepoRefactor({
    group,
    planId: "plan-rename-fullname",
    worktreeBaseDir: worktreeBase,
    title: "Rename user name field to fullName",
    summary: "Sync api-repo payload field and sdk-repo client mapping",
    applyEdits: async ({ repo, worktreePath }) => {
      if (repo.repoId === "api-repo") {
        fs.writeFileSync(
          path.join(worktreePath, "src/user.mjs"),
          "export function getUserProfile() {\n  return { id: 101, fullName: 'Ada Lovelace' };\n}\n",
          "utf8"
        );
      } else if (repo.repoId === "sdk-repo") {
        fs.writeFileSync(
          path.join(worktreePath, "src/client.mjs"),
          [
            'import path from "node:path";',
            'import { pathToFileURL } from "node:url";',
            "export async function fetchUserSummary(apiRoot) {",
            '  const api = await import(pathToFileURL(path.join(apiRoot, "src/user.mjs")).href);',
            "  const user = api.getUserProfile();",
            "  return { id: user.id, displayName: user.fullName };",
            "}"
          ].join("\n") + "\n",
          "utf8"
        );
      }
    }
  });

  assert.equal(passResult.ok, true);
  assert.equal(passResult.code, "OK");
  assert.equal(passResult.patches.length, 2);
  assert.equal(passResult.crossLinkedPrs.length, 2);
  assert.match(passResult.checks[0].stdout, /CONTRACT_OK:Ada Lovelace/);

  // 验证主工作区完全未受污染
  assert.equal(runGitSync(apiRepo, ["status", "--porcelain"]).trim(), "");
  assert.equal(runGitSync(sdkRepo, ["status", "--porcelain"]).trim(), "");
  assert.match(fs.readFileSync(path.join(apiRepo, "src/user.mjs"), "utf8"), /name: 'Ada'/);

  // 验证 .patch 文件均合法可用 git apply --check 校验且互链 PR 清单互相引用
  for (const pr of passResult.crossLinkedPrs) {
    assert.ok(fs.existsSync(pr.patchPath));
    assert.equal(pr.branch, `equaxis/multirepo-plan-rename-fullname-${pr.repoId}`);
    assert.equal(pr.relatedRepos.length, 1);
    const sibling = pr.relatedRepos[0];
    assert.ok(pr.prBody.includes("plan-rename-fullname"));
    assert.ok(pr.prBody.includes(sibling.repoId));
    assert.ok(pr.prBody.includes(sibling.branch));
    assert.ok(pr.stats.filesChanged >= 1);
    assert.ok(pr.stats.insertions >= 1);

    const targetRoot = pr.repoId === "api-repo" ? apiRepo : sdkRepo;
    runGitSync(targetRoot, ["apply", "--check", pr.patchPath]);
  }

  const cleanedPass = await cleanupMultiRepoWorktrees(passResult);
  assert.equal(cleanedPass.ok, true);
  for (const wt of passResult.worktrees) {
    assert.equal(fs.existsSync(wt.worktreePath), false);
  }
  assert.equal(runGitSync(apiRepo, ["branch", "--list", "equaxis/*"]).trim(), "");
  assert.equal(runGitSync(sdkRepo, ["branch", "--list", "equaxis/*"]).trim(), "");

  // 负例：故意修改 api-repo 字段却遗漏更新 sdk-repo，验证契约失败 100% 阻断补丁生成与发布
  const failPatchDir = path.join(sandboxDir, "blocked-patches");
  const failResult = await executeCrossRepoRefactor({
    group,
    planId: "plan-broken-sdk",
    worktreeBaseDir: worktreeBase,
    patchOutputDir: failPatchDir,
    cleanupOnFailure: true,
    applyEdits: async ({ repo, worktreePath }) => {
      if (repo.repoId === "api-repo") {
        fs.writeFileSync(
          path.join(worktreePath, "src/user.mjs"),
          "export function getUserProfile() {\n  return { id: 101, fullName: 'Ada Lovelace' };\n}\n",
          "utf8"
        );
      }
      // 故意不改 sdk-repo/src/client.mjs（仍读取 user.name，导致 displayName 为 undefined）
    }
  });

  assert.equal(failResult.ok, false);
  assert.equal(failResult.code, "CONTRACT_CHECK_FAILED");
  assert.equal(failResult.patches.length, 0);
  assert.equal(failResult.crossLinkedPrs.length, 0);
  assert.equal(failResult.cleanedUp, true);
  assert.equal(fs.existsSync(failPatchDir), false);
  assert.equal(runGitSync(apiRepo, ["branch", "--list", "equaxis/*"]).trim(), "");

  // 验证部分建树失败自动回滚
  const nonGitDir = path.join(sandboxDir, "not-a-git-repo");
  fs.mkdirSync(nonGitDir, { recursive: true });
  await assert.rejects(
    () =>
      createMultiRepoWorktrees(
        {
          groupId: "bad-group",
          repos: [
            { id: "api-repo", repoRoot: apiRepo },
            { id: "bad-repo", repoRoot: nonGitDir }
          ]
        },
        { planId: "plan-rollback", baseDir: worktreeBase }
      ),
    /not a valid Git repository/i
  );
  assert.equal(runGitSync(apiRepo, ["branch", "--list", "equaxis/*"]).trim(), "");

  // 运行时动态加载 sdk-repo 原生模块仍指向干净主仓
  const cleanSdk = await import(pathToFileURL(path.join(sdkRepo, "src/client.mjs")).href);
  const cleanOut = await cleanSdk.fetchUserSummary(apiRepo);
  assert.equal(cleanOut.displayName, "Ada");
});
