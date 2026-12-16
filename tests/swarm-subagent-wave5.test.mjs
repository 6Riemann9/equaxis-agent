import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-wave5-swarm-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  createWorktree,
  inspectWorktreeDirty,
  mergeWorktreeBranch,
  removeWorktree
} from "#sandbox/worktree";
import { createPiJsonExecutor, parsePiJsonStreamOutput } from "../src/subagent-executor.mjs";
import { SubagentRuntime, unwrapStructuredOutput } from "../src/subagent-runtime.mjs";
import { readSessionFileCostUsd, resetSessionCostCache } from "../src/swarm/board-store.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  return await execFileAsync("git", args, { cwd, windowsHide: true });
}

async function initGitRepo(t, prefix = "equaxis-w5-git-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Equaxis Wave5"]);
  await git(dir, ["config", "user.email", "wave5@equaxis.local"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# base\n", "utf8");
  fs.writeFileSync(path.join(dir, "shared.txt"), "line1\nline2\n", "utf8");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

function createFakeSwarmSessions({ ensureDelayMs = 0 } = {}) {
  const map = new Map();
  const promptCalls = [];
  const ensureCalls = [];
  let activeEnsures = 0;
  let peakEnsures = 0;
  let mgrRef = null;

  return {
    bindManager(mgr) {
      mgrRef = mgr;
    },
    get peakEnsures() {
      return peakEnsures;
    },
    promptCalls,
    ensureCalls,
    setRunning(sessionId, isRunning) {
      const s = map.get(sessionId);
      if (s) s.isRunning = isRunning;
      mgrRef?.handleSessionEvent({ sessionId, type: "status", isRunning });
    },
    async ensureManagedSession(params) {
      activeEnsures += 1;
      peakEnsures = Math.max(peakEnsures, activeEnsures);
      ensureCalls.push(params);
      try {
        if (ensureDelayMs > 0) await new Promise((r) => setTimeout(r, ensureDelayMs));
        const entry = {
          sessionId: params.sessionId,
          cwd: params.cwd,
          sessionFile: params.sessionFile ?? path.join(params.cwd, `${params.sessionId}.jsonl`),
          model: params.model ?? null,
          status: "idle",
          isRunning: false,
          env: params.env
        };
        map.set(params.sessionId, entry);
        return { ok: true, session: entry };
      } finally {
        activeEnsures -= 1;
      }
    },
    listManagedSessions({ sessionId } = {}) {
      if (sessionId) return map.has(sessionId) ? [map.get(sessionId)] : [];
      return [...map.values()];
    },
    async promptManagedSession(params) {
      promptCalls.push(params);
      const entry = map.get(params.sessionId);
      if (!entry) throw new Error(`Missing session ${params.sessionId}`);
      entry.isRunning = true;
      entry.status = "running";
      return { ok: true, disposition: "started" };
    },
    async abortManagedSession({ sessionId }) {
      const entry = map.get(sessionId);
      if (entry) {
        entry.isRunning = false;
        entry.status = "idle";
      }
      return { ok: true, aborted: true };
    },
    async setManagedSessionModel() {
      return { ok: true };
    },
    async stopManagedSession({ sessionId }) {
      map.delete(sessionId);
      return { ok: true, stopped: true };
    }
  };
}

test("Wave 5A-1: Pi --mode json NDJSON 流提取最终回复、统计 usage、拦截 stopReason=error 及 Fail-Closed worktree", async (t) => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-w5-nogit-"));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));

  const okNdjson = [
    JSON.stringify({ type: "session", id: "s1" }),
    JSON.stringify({ type: "tool_execution_start", toolName: "read" }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "中间排查中..." }],
        stopReason: "toolUse",
        usage: { input: 100, output: 20, totalTokens: 120, cost: { total: 0.002 } }
      }
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "```json\n{\"score\": 95, \"status\": \"pass\"}\n```" }],
        stopReason: "stop",
        usage: { input: 200, output: 30, totalTokens: 230, cost: { total: 0.003 } }
      }
    }),
    JSON.stringify({ type: "agent_end", messages: [] })
  ].join("\n");

  const parsedOk = parsePiJsonStreamOutput(okNdjson);
  assert.equal(parsedOk.isPiStream, true);
  assert.equal(parsedOk.failed, false);
  assert.equal(parsedOk.stopReason, "stop");
  assert.equal(parsedOk.usage.totalTokens, 350);
  assert.equal(parsedOk.usage.costUsd, 0.005);
  assert.deepEqual(unwrapStructuredOutput(parsedOk.output), { score: 95, status: "pass" });

  // 进程退出码为 0 但 stopReason=error 时必须判定为 SUBAGENT_MODEL_ERROR
  const errNdjson = [
    JSON.stringify({ type: "session", id: "s2" }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "429 rate limit exceeded"
      }
    })
  ].join("\n");

  const makeMockSpawn = (payload) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from(payload));
      child.emit("close", 0);
    });
    return child;
  };

  const errExec = createPiJsonExecutor({
    piEntry: "/fake/cli.js",
    projectRoot: nonGitDir,
    spawnImpl: makeMockSpawn(errNdjson)
  });
  await assert.rejects(
    () => errExec({ id: "m-err", label: "m-err", prompt: "analyze" }),
    (err) => err?.code === "SUBAGENT_MODEL_ERROR" && /429 rate limit exceeded/.test(err.message)
  );

  // 成功流接入 SubagentRuntime，验证 fenced JSON 自动解包并通过 schema 校验
  const okExec = createPiJsonExecutor({
    piEntry: "/fake/cli.js",
    projectRoot: nonGitDir,
    spawnImpl: makeMockSpawn(okNdjson)
  });
  const runtime = new SubagentRuntime({ executor: okExec });
  runtime.spawn({
    id: "ndjson-ok",
    prompt: "grade",
    schema: {
      type: "object",
      required: ["score", "status"],
      properties: { score: { type: "number" }, status: { type: "string" } }
    }
  });
  const done = await runtime.wait("ndjson-ok");
  assert.equal(done.status, "completed", done.error ?? "");
  assert.deepEqual(done.result, { score: 95, status: "pass" });
  assert.equal(done.usage?.totalTokens, 350);

  // 非 Git 仓库请求 workspace="worktree" 必须 Fail-Closed 抛出 WORKTREE_REQUIRED
  await assert.rejects(
    () => okExec({ id: "wt-fail", label: "wt-fail", prompt: "edit", workspace: "worktree" }),
    (err) => err?.code === "WORKTREE_REQUIRED" && /Fail-Closed/.test(err.message)
  );
});

test("Wave 5A-2: SubagentRuntime 非拓扑序 schedule、环检测、上游结果注入与 wait 超时/中止", async () => {
  const seenPrompts = new Map();
  const order = [];
  const runtime = new SubagentRuntime({
    maxConcurrent: 4,
    executor: async (task) => {
      order.push(task.label);
      seenPrompts.set(task.label, task.prompt);
      if (task.label === "scout") return { files: ["src/a.mjs"], summary: "found root cause" };
      if (task.label === "build") return "patched src/a.mjs";
      return { verified: true };
    }
  });

  // 故意倒序声明节点，Kahn 拓扑排序必须正确编排并按输入顺序返回
  const statuses = runtime.schedule([
    { name: "verify", prompt: "run tests", dependsOn: ["build"] },
    { name: "build", prompt: "apply fix", dependsOn: ["scout"] },
    { name: "scout", prompt: "inspect code" }
  ]);
  assert.deepEqual(
    statuses.map((s) => s.label),
    ["verify", "build", "scout"]
  );
  const doneAll = await runtime.waitAll(statuses.map((s) => s.id));
  assert.ok(doneAll.every((s) => s.status === "completed"));
  assert.deepEqual(order, ["scout", "build", "verify"]);
  assert.match(seenPrompts.get("build"), /<upstream_results>[\s\S]*found root cause[\s\S]*<\/upstream_results>/);
  assert.match(seenPrompts.get("verify"), /patched src\/a\.mjs/);

  // 环路必须立即拒绝
  assert.throws(
    () =>
      runtime.schedule([
        { name: "n1", prompt: "a", dependsOn: ["n2"] },
        { name: "n2", prompt: "b", dependsOn: ["n1"] }
      ]),
    /Circular dependency detected/
  );

  // wait 支持 timeoutMs 快照返回与 AbortSignal 取消（不杀死后台任务）
  const slowRt = new SubagentRuntime({
    executor: async () => {
      await new Promise((r) => setTimeout(r, 250));
      return "eventually done";
    }
  });
  const slow = slowRt.spawn({ id: "slow-1", prompt: "slow work" });
  const timedSnap = await slowRt.wait(slow.id, { timeoutMs: 30 });
  assert.equal(timedSnap.waitTimedOut, true);
  assert.equal(timedSnap.status, "running");

  const ac = new AbortController();
  setTimeout(() => ac.abort("user stop"), 20);
  await assert.rejects(
    () => slowRt.wait(slow.id, { signal: ac.signal }),
    (err) => err?.code === "ABORT_ERR"
  );
  const finalSlow = await slowRt.wait(slow.id);
  assert.equal(finalSlow.status, "completed");
  assert.equal(finalSlow.result, "eventually done");
});

test("Wave 5B-1: Worktree 依赖目录共享链接、先预检后 autoCommit 防污染及 mode=rebase", async (t) => {
  const repo = await initGitRepo(t, "equaxis-w5-wt-");
  // 主仓模拟已安装 node_modules（且故意不写入 .gitignore，验证 exclude 保护）
  fs.mkdirSync(path.join(repo, "node_modules", "fake-pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "fake-pkg", "index.mjs"), "export const ok = 42;\n", "utf8");

  const wtDeps = await createWorktree(repo, "deps-worker", { branch: "swarm/w5/deps-worker" });
  assert.equal(fs.existsSync(path.join(wtDeps, "node_modules", "fake-pkg", "index.mjs")), true);
  const excludeRel = (await git(wtDeps, ["rev-parse", "--git-path", "info/exclude"])).stdout.trim();
  const excludeAbs = path.isAbsolute(excludeRel) ? excludeRel : path.resolve(wtDeps, excludeRel);
  const excludeLines = fs.readFileSync(excludeAbs, "utf8").split(/\r?\n/).map((l) => l.trim());
  assert.equal(excludeLines.includes("node_modules"), true, "exclude must contain un-slashed node_modules rule for POSIX symlinks");
  assert.equal((await git(wtDeps, ["status", "--porcelain"])).stdout.trim(), "");
  const dirtyAfterCreate = await inspectWorktreeDirty(wtDeps);
  assert.equal(dirtyAfterCreate.dirty, false, "linked node_modules must be excluded from git status");

  // 即使历史 exclude 中已存在带斜杠的 node_modules/，仍必须补写无斜杠 node_modules 以忽略 POSIX symlink
  await removeWorktree(repo, "deps-worker", { branch: "swarm/w5/deps-worker" });
  fs.writeFileSync(excludeAbs, "node_modules/\n", "utf8");
  const wtDepsSlash = await createWorktree(repo, "deps-worker-slash", { branch: "swarm/w5/deps-worker-slash" });
  const updatedLines = fs.readFileSync(excludeAbs, "utf8").split(/\r?\n/).map((l) => l.trim());
  assert.equal(updatedLines.includes("node_modules"), true, "must append un-slashed node_modules even when node_modules/ already exists");
  assert.equal((await git(wtDepsSlash, ["status", "--porcelain"])).stdout.trim(), "");
  await removeWorktree(repo, "deps-worker-slash", { branch: "swarm/w5/deps-worker-slash" });

  // 卸载 worktree 绝不能删除主仓真实 node_modules
  assert.equal(fs.existsSync(path.join(repo, "node_modules", "fake-pkg", "index.mjs")), true);

  // 冲突场景：mergeWorktreeBranch(autoCommit=true) 预检失败后绝不能在 Worker 分支留下垃圾提交
  const wtConflict = await createWorktree(repo, "conflict-worker", { branch: "swarm/w5/conflict-worker" });
  const headBeforeConflict = (await git(wtConflict, ["rev-parse", "HEAD"])).stdout.trim();
  fs.writeFileSync(path.join(repo, "shared.txt"), "MAIN_EDIT\nline2\n", "utf8");
  await git(repo, ["add", "shared.txt"]);
  await git(repo, ["commit", "-m", "main change"]);

  fs.writeFileSync(path.join(wtConflict, "shared.txt"), "WORKER_EDIT\nline2\n", "utf8");
  const conflictMerge = await mergeWorktreeBranch(repo, {
    id: "conflict-worker",
    branch: "swarm/w5/conflict-worker",
    targetBranch: "main",
    autoCommit: true
  });
  assert.equal(conflictMerge.ok, false);
  assert.equal(conflictMerge.conflicted, true);
  const headAfterConflict = (await git(wtConflict, ["rev-parse", "HEAD"])).stdout.trim();
  assert.equal(headAfterConflict, headBeforeConflict, "failed conflict precheck must NOT pollute worker branch with auto-commit");
  await removeWorktree(repo, "conflict-worker", { branch: "swarm/w5/conflict-worker" });

  // mode="rebase"：主分支前进后，非冲突 worktree 分支成功变基并 ff-only 合入 main
  const wtRebase = await createWorktree(repo, "rebase-worker", { branch: "swarm/w5/rebase-worker" });
  fs.writeFileSync(path.join(repo, "main-only.txt"), "main progress\n", "utf8");
  await git(repo, ["add", "main-only.txt"]);
  await git(repo, ["commit", "-m", "main progress"]);

  fs.writeFileSync(path.join(wtRebase, "worker-feature.txt"), "rebase feature\n", "utf8");
  const rebaseRes = await mergeWorktreeBranch(repo, {
    id: "rebase-worker",
    branch: "swarm/w5/rebase-worker",
    targetBranch: "main",
    mode: "rebase",
    autoCommit: true
  });
  assert.equal(rebaseRes.ok, true, rebaseRes.error ?? "");
  assert.equal(rebaseRes.merged, true);
  assert.equal(rebaseRes.mode, "rebase");
  assert.equal(fs.readFileSync(path.join(repo, "worker-feature.txt"), "utf8").trim(), "rebase feature");
  await removeWorktree(repo, "rebase-worker", { branch: "swarm/w5/rebase-worker" });
});

test("Wave 5B-2: Swarm Worker DAG dependsOn、并发孵化、Per-Worker 预算、Ownership/Verify 门禁、wakeOnAllIdle 与增量计费", async (t) => {
  const repo = await initGitRepo(t, "equaxis-w5-swarm-");
  const sessions = createFakeSwarmSessions({ ensureDelayMs: 30 });
  const mgr = createSwarmManager({
    projectRoot: repo,
    sessions,
    maxWorkers: 8,
    maxCostUsd: 10
  });
  sessions.bindManager(mgr);
  t.after(() => mgr.dispose());

  // 1) 并发孵化 4 个 worker：受控并发池（上限 3）应显著并发（peak >= 2 && <= 3）
  const batchRes = await mgr.add({ swarmId: "pool", name: "bee", brief: "parallel audit", n: 4 });
  assert.equal(batchRes.added.length, 4);
  assert.ok(sessions.peakEnsures >= 2 && sessions.peakEnsures <= 3, `expected peak concurrency 2..3, got ${sessions.peakEnsures}`);

  // 2) Worker DAG dependsOn：step-b 依赖 step-a，step-a 运行中时 step-b 保持 pendingStart=true 不启动进程；
  //    step-a 完成后自动激活 step-b 并注入上游摘要
  await mgr.add({ swarmId: "dag", name: "step-a", brief: "build schema", workerMaxCostUsd: 0.5 });
  const addedB = await mgr.add({
    swarmId: "dag",
    name: "step-b",
    brief: "build client using schema",
    dependsOn: ["step-a"],
    workerMaxCostUsd: 2.0
  });
  assert.equal(addedB.added[0].pendingStart, true);
  assert.equal(addedB.added[0].state, "waiting");
  assert.equal(sessions.ensureCalls.some((c) => c.sessionId.includes("step-b")), false, "dependent worker must not spawn before upstream completes");

  // 环路依赖必须拒绝
  await assert.rejects(
    () =>
      mgr.add({
        swarmId: "dag",
        name: "cyc",
        brief: "bad",
        tasks: [
          { task: "one", dependsOn: ["cyc-2"] },
          { task: "two", dependsOn: ["cyc-1"] }
        ]
      }),
    /Circular dependency detected/
  );

  // step-a 发送 [done] 并结束回合 -> 自动触发 step-b 激活且携带 step-a 的摘要
  await mgr.postMessage({ swarmId: "dag", agent: "step-a", text: "@coordinator [done] exported UserSchema v2" });
  sessions.setRunning("swarm-dag-step-a", false);
  await new Promise((r) => setTimeout(r, 80));
  const stepB = mgr.getOverview("dag").workers.find((w) => w.name === "step-b");
  assert.equal(stepB.state, "working");
  assert.equal(stepB.pendingStart, undefined);
  const stepBPrompt = sessions.promptCalls.find((c) => c.sessionId === "swarm-dag-step-b")?.message ?? "";
  assert.match(stepBPrompt, /Upstream Swarm Dependencies Completed/);
  assert.match(stepBPrompt, /exported UserSchema v2/);

  // 3) Per-Worker 预算熔断仅暂停超支 Worker，不影响其他正常 Worker
  const usageA = mgr.recordUsage({ swarmId: "dag", agent: "step-a", costUsd: 0.6 });
  assert.equal(usageA.workerTriggered, true);
  assert.equal(usageA.triggered, false);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mgr.getOverview("dag").workers.find((w) => w.name === "step-a").stoppedReason, "worker_cost_brake");
  assert.equal(mgr.getOverview("dag").workers.find((w) => w.name === "step-b").state, "working");

  // 4) swarmWait wakeOnAllIdle：当最后一个 working worker 结束回合且无针对 coordinator 的新消息时立刻唤醒
  await mgr.postMessage({ swarmId: "dag", agent: "step-b", text: "internal progress note" });
  const headNow = mgr.readBoard({ swarmId: "dag", since: 0 }).head;
  const idleWaitP = mgr.swarmWait({
    swarmId: "dag",
    agent: "coordinator",
    since: headNow,
    block: true,
    wakeOnAllIdle: true,
    timeoutMs: 5000
  });
  setTimeout(() => {
    sessions.setRunning("swarm-dag-step-b", false);
  }, 20);
  const idleRes = await idleWaitP;
  assert.equal(idleRes.woke, true);
  assert.equal(idleRes.allIdle, true);

  // 5) Delivery Evidence Gate：enforceOwnership 拦截越界修改，verifyCommands 拦截未通过测试的合并
  const wtWorker = await mgr.add({
    swarmId: "gate",
    name: "scoped",
    brief: "edit allowed dir",
    workspace: "worktree",
    ownedPaths: ["allowed/"]
  });
  const wtDir = wtWorker.added[0].worktreePath;
  fs.mkdirSync(path.join(wtDir, "allowed"), { recursive: true });
  fs.writeFileSync(path.join(wtDir, "allowed", "ok.txt"), "ok\n", "utf8");
  fs.writeFileSync(path.join(wtDir, "forbidden.txt"), "escape\n", "utf8");

  await assert.rejects(
    () =>
      mgr.worktreeMerge({
        swarmId: "gate",
        name: "scoped",
        targetBranch: "main",
        enforceOwnership: true,
        autoCommit: true
      }),
    (err) => err?.statusCode === 409 && err?.code === "EOWNERSHIPVIOLATION"
  );

  // 移除越界文件后验证 verifyCommands 拦截失败命令、放行成功命令
  fs.rmSync(path.join(wtDir, "forbidden.txt"), { force: true });
  const failVerify = await mgr.worktreeMerge({
    swarmId: "gate",
    name: "scoped",
    targetBranch: "main",
    enforceOwnership: true,
    autoCommit: true,
    verifyCommands: [[process.execPath, "-e", "process.exit(2)"]]
  });
  assert.equal(failVerify.ok, false);
  assert.equal(failVerify.verificationFailed, true);
  assert.equal(failVerify.merged, false);

  const passVerify = await mgr.worktreeMerge({
    swarmId: "gate",
    name: "scoped",
    targetBranch: "main",
    enforceOwnership: true,
    autoCommit: true,
    verifyCommands: [[process.execPath, "-e", "console.log('verify ok')"]]
  });
  assert.equal(passVerify.ok, true, passVerify.error ?? "");
  assert.equal(passVerify.merged, true);
  assert.equal(passVerify.verificationResults[0].ok, true);

  // 6) readSessionFileCostUsd 增量按字节偏移统计 + 截断重写自愈
  resetSessionCostCache();
  const sessFile = path.join(repo, "session-cost.jsonl");
  fs.writeFileSync(
    sessFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.12 } } } })}\n`,
    "utf8"
  );
  assert.equal(readSessionFileCostUsd(sessFile), 0.12);
  fs.appendFileSync(
    sessFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.08 } } } })}\n`,
    "utf8"
  );
  assert.equal(readSessionFileCostUsd(sessFile), 0.2);
  // 截断重写后必须自动重置偏移重新计算
  fs.writeFileSync(
    sessFile,
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { cost: { total: 0.05 } } } })}\n`,
    "utf8"
  );
  assert.equal(readSessionFileCostUsd(sessFile), 0.05);
});

test("Wave 5C: tool_search 统一按分重排 MCP 与本地工具，且目录覆盖 goal_manage / subagent_schedule", async () => {
  assert.equal(defaultToolCatalog.search("goal_manage", { limit: 1 })[0]?.name, "goal_manage");
  assert.equal(defaultToolCatalog.search("subagent_schedule", { limit: 1 })[0]?.name, "subagent_schedule");

  const extUrl = pathToFileURL(path.resolve(".pi/extensions/tool-catalog.ts")).href;
  const { default: toolCatalogExt } = await import(`${extUrl}?v=wave5-mcp-rank`);
  let toolSearchDef = null;
  const allTools = [
    { name: "code_graph_query", exposure: "deferred", description: "Trace symbol callers and impact" },
    { name: "mcp__misc__noisy_helper", exposure: "deferred", description: "Generic helper mentioning impact once" }
  ];
  toolCatalogExt({
    getAllTools: () => allTools,
    getActiveTools: () => ["read", "tool_search"],
    setActiveTools: () => {},
    registerTool: (def) => {
      toolSearchDef = def;
    },
    on: () => {}
  });

  const res = await toolSearchDef.execute("tc-rank", {
    query: "code_graph_query impact callers",
    limit: 2,
    activate: false
  });
  assert.equal(res.details.candidates[0].name, "code_graph_query", "高分本地工具必须排在低分 MCP 工具之前");
});
