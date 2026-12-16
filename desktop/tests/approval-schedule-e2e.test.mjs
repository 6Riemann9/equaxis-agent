import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-approval-sched-e2e-home-");
});
after(async () => {
  await suiteHome?.restore();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * 带指数退避重试的跨平台临时目录清理助手，防止 Windows 句柄未即时释放触发 EPERM/EBUSY。
 */
async function removeDirWithRetry(dirPath, options = {}) {
  if (!dirPath) return;
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 14;
  const baseDelayMs =
    Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0 ? options.baseDelayMs : 25;
  const maxDelayMs =
    Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0 ? options.maxDelayMs : 250;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      const delayMs = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(1.6, attempt)));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// 严禁修改 desktop/tests/load-main.mjs：文件内自用 esbuild 独立编译目标主进程模块至 node_modules/.cache 加载
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-approval-sched-e2e-build-${process.pid}-`)
);

after(async () => {
  await removeDirWithRetry(tmpBuildDir);
});

const MAIN_ENTRIES = [
  "schedule-runner.ts",
  "schedule-history.ts",
  "permission-modes.ts",
  "desktop-extras.ts",
  "equaxis-services.ts",
  "pi-rpc-adapter.ts",
  "agent-bridge.ts",
  "desktop-runtime.ts"
];

await build({
  entryPoints: MAIN_ENTRIES.map((file) => path.join(desktopRoot, "src", "main", file)),
  outdir: tmpBuildDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: false,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: getProtocolEsbuildAlias(repoRoot),
  external: ["electron", "ws", "@earendil-works/*", "fsevents"],
  logLevel: "silent"
});

async function importBuiltMain(name) {
  return await import(pathToFileURL(path.join(tmpBuildDir, `${name}.mjs`)).href);
}

const [
  scheduleRunnerMod,
  scheduleHistoryMod,
  permissionModesMod,
  desktopExtrasMod,
  equaxisServicesMod,
  piRpcAdapterMod,
  desktopRuntimeMod
] = await Promise.all([
  importBuiltMain("schedule-runner"),
  importBuiltMain("schedule-history"),
  importBuiltMain("permission-modes"),
  importBuiltMain("desktop-extras"),
  importBuiltMain("equaxis-services"),
  importBuiltMain("pi-rpc-adapter"),
  importBuiltMain("desktop-runtime")
]);

const { DesktopScheduleRunner } = scheduleRunnerMod;
const { queryScheduledRunHistory, readScheduledRunRecords } = scheduleHistoryMod;
const { detectSandboxEnvironment, evaluateToolPermission, validatePermissionModeChange } =
  permissionModesMod;
const { upsertScheduledTask } = desktopExtrasMod;
const { EquaxisServices } = equaxisServicesMod;
const { PiRpcAdapter } = piRpcAdapterMod;
const { DesktopRuntime } = desktopRuntimeMod;

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
}

function initGitWorkspace(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.email", "ci-e2e@equaxis.local"]);
  runGit(repoDir, ["config", "user.name", "Equaxis E2E"]);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# E2E Workspace\n", "utf8");
  runGit(repoDir, ["add", "app.ts", "README.md"]);
  runGit(repoDir, ["commit", "-m", "chore: initial commit"]);
}

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

test("E2E：定时任务强制独立 Worktree 隔离 Fail-Closed 防回退与主工作区零污染", async (t) => {
  const tempDir = createTempDir(t, "equaxis-e2e-wt-iso-");
  const repoDir = path.join(tempDir, "repo");
  const worktreesDir = path.join(tempDir, "worktrees");
  const schedulesFile = path.join(tempDir, "state", "desktop-schedules.json");
  const historyFile = path.join(tempDir, "state", "desktop-schedule-runs.json");
  initGitWorkspace(repoDir);
  fs.mkdirSync(worktreesDir, { recursive: true });

  const services = new EquaxisServices({ repoRoot });
  await upsertScheduledTask(
    {
      cwd: repoDir,
      task: {
        id: "e2e-enforced-wt",
        name: "Forced Isolation Task",
        schedule: "every 10m",
        prompt: "Update app safely in isolated worktree",
        cwd: repoDir,
        isolatedWorktree: false,
        enforceIsolatedWorktree: true,
        maxBudgetUsd: 0.5,
        enabled: true
      }
    },
    services,
    schedulesFile
  );

  let executorCalls = 0;

  // 1. 未配置 createWorktree 时，enforceIsolatedWorktree 必须 fail-closed 拦截且绝不调用 executor
  const noWtRunner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile,
    getWorkspaces: () => [repoDir],
    executor: async () => {
      executorCalls += 1;
    }
  });
  const missingCreatorRes = await noWtRunner.runTaskNow(
    repoDir,
    "e2e-enforced-wt",
    new Date("2026-12-04T09:00:00.000Z")
  );
  assert.equal(executorCalls, 0);
  assert.equal(missingCreatorRes.ok, false);
  assert.equal(missingCreatorRes.task.lastStatus, "error");
  assert.match(missingCreatorRes.task.lastError ?? "", /enforceIsolatedWorktree|Worktree/i);

  // 2. createWorktree 伪造返回主工作区路径或失败状态时，必须同样 fail-closed 拦截
  const sneakyRunner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile,
    getWorkspaces: () => [repoDir],
    createWorktree: async () => ({ ok: true, path: repoDir, branch: "main" }),
    executor: async () => {
      executorCalls += 1;
    }
  });
  const sneakyRes = await sneakyRunner.runTaskNow(
    repoDir,
    "e2e-enforced-wt",
    new Date("2026-12-04T09:01:00.000Z")
  );
  assert.equal(executorCalls, 0);
  assert.equal(sneakyRes.ok, false);
  assert.match(sneakyRes.task.lastError ?? "", /主工作区/);

  // 3. 真实 Git Worktree 隔离执行：修改追踪文件 + 新增含中文多字节内容文件，验证主工作区零污染且 Patch 安全截断
  const realWtRunner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile,
    maxPatchBytes: 480,
    getWorkspaces: () => [repoDir],
    createWorktree: async ({ cwd, branch }) => {
      const wtPath = path.join(worktreesDir, branch.replace(/[^a-zA-Z0-9_-]/g, "_"));
      runGit(cwd, ["worktree", "add", "-b", branch, wtPath]);
      return { ok: true, path: wtPath, branch };
    },
    executor: async ({ runCwd }) => {
      executorCalls += 1;
      assert.notEqual(path.resolve(runCwd), path.resolve(repoDir));
      fs.writeFileSync(path.join(runCwd, "app.ts"), "export const version = 2;\n", "utf8");
      fs.writeFileSync(
        path.join(runCwd, "report-utf8.txt"),
        "隔离工作区变更校验\n".repeat(40),
        "utf8"
      );
      return { costUsd: 0.042, inputTokens: 600, outputTokens: 180 };
    }
  });

  const realRes = await realWtRunner.runTaskNow(
    repoDir,
    "e2e-enforced-wt",
    new Date("2026-12-04T09:05:00.000Z")
  );
  assert.equal(executorCalls, 1);
  assert.equal(realRes.ok, true);
  assert.equal(realRes.task.lastStatus, "ok");
  assert.equal(realRes.task.totalCostUsd, 0.042);
  assert.ok(realRes.task.lastWorktreeBranch?.startsWith("sched/e2e-enforced-wt-"));

  // 主仓库必须完全保持干净
  assert.equal(runGit(repoDir, ["status", "--short"]).trim(), "");

  const history = queryScheduledRunHistory(
    { cwd: repoDir, taskId: "e2e-enforced-wt" },
    { historyFile, maxPatchBytes: 480 }
  );
  const latestOk = history.runs[0];
  assert.equal(latestOk.status, "ok");
  assert.equal(latestOk.isolatedWorktree, true);
  assert.equal(latestOk.changedFilesCount, 2);
  assert.match(latestOk.diffStat ?? "", /app\.ts/);
  assert.match(latestOk.diffStat ?? "", /report-utf8\.txt/);
  assert.ok((latestOk.patchPreview ?? "").length > 0);
  assert.ok(Buffer.byteLength(latestOk.patchPreview ?? "", "utf8") <= 480);
  assert.equal((latestOk.patchPreview ?? "").includes("\uFFFD"), false);
});

test("E2E：USD 单次预算熔断（budget_exceeded）、历史 Patch 与账单追溯落盘及 DesktopRuntime RPC", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-e2e-budget-ledger-"));
  const repoDir = path.join(tempDir, "repo");
  const worktreesDir = path.join(tempDir, "worktrees");
  const schedulesFile = path.join(tempDir, "state", "desktop-schedules.json");
  const scheduleRunsFile = path.join(tempDir, "state", "desktop-schedule-runs.json");
  initGitWorkspace(repoDir);
  fs.mkdirSync(worktreesDir, { recursive: true });

  const services = new EquaxisServices({ repoRoot });

  // 任务 1：预估超支熔断（执行前阻止）
  await upsertScheduledTask(
    {
      cwd: repoDir,
      task: {
        id: "budget-pre-block",
        name: "Precheck Budget Guard",
        schedule: "every 5m",
        prompt: "Audit",
        cwd: repoDir,
        isolatedWorktree: false,
        maxBudgetUsd: 0.05,
        enabled: true
      }
    },
    services,
    schedulesFile
  );

  // 任务 2：执行后超支熔断（真实隔离 worktree 内产生变更并落盘 patch 与超支账单）
  await upsertScheduledTask(
    {
      cwd: repoDir,
      task: {
        id: "budget-post-exceed",
        name: "Postcheck Budget Guard",
        schedule: "every 5m",
        prompt: "Refactor",
        cwd: repoDir,
        isolatedWorktree: true,
        enforceIsolatedWorktree: true,
        maxBudgetUsd: 0.05,
        enabled: true
      }
    },
    services,
    schedulesFile
  );

  let preExecCalls = 0;
  const runner = new DesktopScheduleRunner({
    services,
    schedulesFile,
    historyFile: scheduleRunsFile,
    getWorkspaces: () => [repoDir],
    createWorktree: async ({ cwd, branch }) => {
      const wtPath = path.join(worktreesDir, branch.replace(/[^a-zA-Z0-9_-]/g, "_"));
      runGit(cwd, ["worktree", "add", "-b", branch, wtPath]);
      return { ok: true, path: wtPath, branch };
    },
    estimateRunCostUsd: ({ task }) => (task.id === "budget-pre-block" ? 0.09 : 0.01),
    executor: async ({ task, runCwd }) => {
      if (task.id === "budget-pre-block") {
        preExecCalls += 1;
        return { costUsd: 0.09 };
      }
      fs.writeFileSync(path.join(runCwd, "app.ts"), "export const version = 99;\n", "utf8");
      return { costUsd: 0.145, inputTokens: 1800, outputTokens: 520 };
    }
  });

  let runtimeRef = null;
  t.after(async () => {
    await runtimeRef?.dispose().catch(() => {});
    await removeDirWithRetry(tempDir);
  });

  // 1. 执行前预估超限直接阻断
  const preRes = await runner.runTaskNow(
    repoDir,
    "budget-pre-block",
    new Date("2026-12-04T10:00:00.000Z")
  );
  assert.equal(preExecCalls, 0);
  assert.equal(preRes.ok, false);
  assert.equal(preRes.task.lastStatus, "error");
  assert.match(preRes.task.lastError ?? "", /budget_exceeded/i);

  const preHist = queryScheduledRunHistory(
    { cwd: repoDir, taskId: "budget-pre-block" },
    { historyFile: scheduleRunsFile }
  );
  assert.equal(preHist.totalRuns, 1);
  assert.equal(preHist.runs[0].status, "budget_exceeded");
  assert.equal(preHist.runs[0].costUsd, 0);
  assert.equal(preHist.runs[0].budgetUsdLimit, 0.05);

  // 2. 执行后超限记为 budget_exceeded，同时完整落盘消费账单与隔离 Patch
  const postRes = await runner.runTaskNow(
    repoDir,
    "budget-post-exceed",
    new Date("2026-12-04T10:05:00.000Z")
  );
  assert.equal(postRes.ok, false);
  assert.equal(postRes.task.lastStatus, "error");
  assert.equal(postRes.task.lastCostUsd, 0.145);
  assert.equal(postRes.task.totalCostUsd, 0.145);
  assert.equal(postRes.task.runCount, 1);
  assert.match(postRes.task.lastError ?? "", /0\.1450.*0\.0500/);

  // 3. 调高预算并再次执行，验证 DesktopRuntime.invokeRpc("scheduledRunHistory") 分页切片与全量账单汇总
  let rtCalls = 0;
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
    scheduleRunnerExecutor: async () => {
      rtCalls += 1;
      return {
        costUsd: 0.055,
        inputTokens: 700,
        outputTokens: 200,
        changedFilesCount: 1,
        diffStat: " app.ts | 2 +-",
        patchPreview: "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-v1\n+v3\n"
      };
    }
  });
  runtimeRef = runtime;

  await runtime.invokeRpc("scheduledUpsert", {
    cwd: repoDir,
    task: {
      id: "budget-post-exceed",
      name: "Postcheck Budget Guard",
      schedule: "every 5m",
      prompt: "Refactor",
      cwd: repoDir,
      isolatedWorktree: false,
      enforceIsolatedWorktree: false,
      maxBudgetUsd: 0.5,
      enabled: true
    }
  });

  const secondRun = await runtime.invokeRpc("schedulesRunNow", {
    cwd: repoDir,
    id: "budget-post-exceed"
  });
  assert.equal(rtCalls, 1);
  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.task.runCount, 2);
  assert.equal(secondRun.task.totalCostUsd, 0.2);

  const pagedHistory = await runtime.invokeRpc("scheduledRunHistory", {
    cwd: repoDir,
    taskId: "budget-post-exceed",
    limit: 1
  });
  assert.equal(pagedHistory.totalRuns, 2);
  assert.equal(pagedHistory.totalCostUsd, 0.2);
  assert.equal(pagedHistory.runs.length, 1);
  assert.equal(pagedHistory.runs[0].status, "ok");

  const allTaskRuns = readScheduledRunRecords(scheduleRunsFile).filter(
    (r) => r.taskId === "budget-post-exceed"
  );
  const exceededRecord = allTaskRuns.find((r) => r.status === "budget_exceeded");
  assert.ok(exceededRecord);
  assert.equal(exceededRecord.isolatedWorktree, true);
  assert.equal(exceededRecord.inputTokens, 1800);
  assert.equal(exceededRecord.outputTokens, 520);
  assert.match(exceededRecord.patchPreview ?? "", /version = 99/);

  // 未授权工作区查询历史必须拒绝
  await assert.rejects(
    () =>
      runtime.invokeRpc("scheduledRunHistory", {
        cwd: path.join(tempDir, "unauthorized-repo")
      }),
    /Unauthorized workspace/i
  );
});

test("E2E：auto 模式拒绝自动放行 [sandbox-escalation] 与正常 [approval:*] 分流（DesktopRuntime + PiRpcAdapter + permission-modes）", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-e2e-escalation-split-"));
  const workspaceDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const uiStateFile = path.join(tempDir, "state", "ui-state.json");
  const schedulesFile = path.join(tempDir, "state", "schedules.json");
  const scheduleRunsFile = path.join(tempDir, "state", "desktop-schedule-runs.json");
  const settingsFile = path.join(tempDir, "state", "settings.json");
  const policiesFile = path.join(tempDir, "state", "connector-policies.json");
  const mockCliPath = path.join(tempDir, "mock-approval-rpc.mjs");
  const responsesPath = path.join(workspaceDir, "ui-responses.jsonl");

  // 模拟真实 Pi --mode rpc 子进程，混合发出普通 [approval:*] 与 [sandbox-escalation] 弹窗（含 confirm 与 select）
  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const outFile = path.join(process.cwd(), "ui-responses.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");

    // 1) 中风险普通 confirm（auto 模式下自动确认）
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-norm-confirm",
      method: "confirm",
      title: "[approval:tc-norm-confirm] Medium-risk bash action: Run unit tests",
      message: "Execute safe local unit tests?"
    }) + "\\n");

    // 2) 中风险普通 select（auto 模式下自动选择 Approve）
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-norm-select",
      method: "select",
      title: "[approval:tc-norm-select] Medium-risk write action: workspace mutation",
      message: "Choose action",
      options: ["Approve this call", "Deny this call", "Deny and rephrase this call"]
    }) + "\\n");

    // 3) [sandbox-escalation] confirm（auto 模式下严禁自动放行，必须挂起等待人工审批）
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-esc-confirm",
      method: "confirm",
      title: "[sandbox-escalation] [approval:tc-esc-confirm] Sandbox Escalation (network)",
      message: "Allow outbound network access to api.example.com?"
    }) + "\\n");

    // 4) [sandbox-escalation] select（auto 模式下严禁自动放行，需人工明确拒绝）
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-esc-select",
      method: "select",
      title: "[sandbox-escalation] [approval:tc-esc-select] Sandbox Escalation (filesystem)",
      message: "Grant host write escalation?",
      options: ["Approve once", "Deny escalation"]
    }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    fs.appendFileSync(outFile, JSON.stringify(msg) + "\\n", "utf8");
    if (msg.id === "req-esc-select") {
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    uiStateFile,
    schedulesFile,
    scheduleRunsFile,
    settingsFile,
    connectorPoliciesFile: policiesFile,
    projectsFile: path.join(tempDir, "state", "projects.json"),
    agentCliPath: mockCliPath,
    autoStartScheduleRunner: false
  });
  const capturedEvents = [];
  const offEvents = runtime.agentBridge.onAgentEvent((ev) => {
    capturedEvents.push(ev);
  });
  t.after(async () => {
    offEvents();
    await runtime.dispose();
    await removeDirWithRetry(tempDir);
  });

  // 1. 宿主机（!sandboxed）下 setPermissionMode("bypass") 必须被禁止，auto 允许切换
  const bypassRejected = await runtime.invokeRpc("setPermissionMode", {
    sessionId: "probe-sess",
    cwd: workspaceDir,
    mode: "bypass"
  });
  assert.equal(bypassRejected.ok, false);
  assert.equal(bypassRejected.sandboxed, false);

  const sessionCreated = await runtime.invokeRpc("sessionsCreate", {
    cwd: workspaceDir,
    permissionMode: "auto"
  });
  assert.equal(sessionCreated.session.permissionMode, "auto");

  await runtime.invokeRpc("agentSend", {
    sessionId: sessionCreated.session.id,
    cwd: workspaceDir,
    sessionFile: sessionCreated.session.path,
    message: "trigger mixed approval and escalation flow",
    permissionMode: "auto"
  });

  // 2. 等待两个 [sandbox-escalation] 进入待审批列表，并确认两个普通 [approval:*] 未进入待审批队列
  const pending = await waitForCondition(async () => {
    const items = await runtime.invokeRpc("approvalsList", { cwd: workspaceDir });
    const hasEscConfirm = items.some((item) => item.id === "tc-esc-confirm");
    const hasEscSelect = items.some((item) => item.id === "tc-esc-select");
    return hasEscConfirm && hasEscSelect ? items : null;
  });
  assert.ok(pending, "expected both [sandbox-escalation] requests to block in auto mode");
  assert.equal(pending.some((item) => item.id === "tc-norm-confirm"), false);
  assert.equal(pending.some((item) => item.id === "tc-norm-select"), false);
  assert.equal(
    pending.filter((item) => item.toolName === "sandbox_escalation").length,
    2
  );

  // 3. 人工分别批准 tc-esc-confirm、拒绝 tc-esc-select
  await runtime.invokeRpc("approvalsResolve", {
    cwd: workspaceDir,
    id: "tc-esc-confirm",
    decision: "approve"
  });
  await runtime.invokeRpc("approvalsResolve", {
    cwd: workspaceDir,
    id: "tc-esc-select",
    decision: "deny"
  });

  // 4. 校验子进程收到的 4 条 extension_ui_response 精确分流
  const recorded = await waitForCondition(() => {
    if (!fs.existsSync(responsesPath)) return null;
    const rows = fs
      .readFileSync(responsesPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return rows.length >= 4 ? rows : null;
  });
  assert.ok(recorded, "expected 4 extension_ui_response lines");
  assert.deepEqual(
    recorded.find((r) => r.id === "req-norm-confirm"),
    { type: "extension_ui_response", id: "req-norm-confirm", confirmed: true }
  );
  assert.deepEqual(
    recorded.find((r) => r.id === "req-norm-select"),
    { type: "extension_ui_response", id: "req-norm-select", value: "Approve this call" }
  );
  assert.deepEqual(
    recorded.find((r) => r.id === "req-esc-confirm"),
    { type: "extension_ui_response", id: "req-esc-confirm", confirmed: true }
  );
  assert.deepEqual(
    recorded.find((r) => r.id === "req-esc-select"),
    { type: "extension_ui_response", id: "req-esc-select", value: "Deny escalation" }
  );

  const approvalRequestedIds = capturedEvents
    .filter((ev) => ev.type === "approval_requested")
    .map((ev) => ev.approval.id);
  assert.deepEqual(approvalRequestedIds.sort(), ["tc-esc-confirm", "tc-esc-select"]);
  const resolvedEvents = capturedEvents.filter((ev) => ev.type === "approval_resolved");
  assert.equal(resolvedEvents.find((ev) => ev.id === "tc-esc-confirm")?.decision, "approve");
  assert.equal(resolvedEvents.find((ev) => ev.id === "tc-esc-select")?.decision, "deny");

  // 5. 直接验证 PiRpcAdapter 对超时自动拒批、dontAsk 取消与隔离沙箱 bypass 放行边界
  const createFakeRpc = (writtenLines) => {
    let listener = null;
    return {
      process: {
        pid: 0,
        stdin: {
          writable: true,
          destroyed: false,
          write: (chunk) => writtenLines.push(JSON.parse(String(chunk).trim()))
        },
        once: () => {}
      },
      start: async () => {},
      stop: async () => {},
      onEvent: (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
      emitFake: (ev) => listener?.(ev),
      getStderr: () => "",
      prompt: async () => "started",
      abort: async () => {},
      compact: async () => ({}),
      setModel: async (provider, id) => ({ provider, id }),
      setThinkingLevel: async () => {},
      getState: async () => ({}),
      getAvailableModels: async () => [],
      getCommands: async () => []
    };
  };

  // 5a) auto 模式下 [sandbox-escalation] 超时未批应自动回传 cancelled:true 并触发 approval_resolved(deny)
  const timeoutWrites = [];
  const timeoutRpc = createFakeRpc(timeoutWrites);
  const adapterTimeout = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return timeoutRpc; } })
  });
  const timeoutEvents = [];
  adapterTimeout.onEvent((ev) => timeoutEvents.push(ev));
  await adapterTimeout.start({ sessionId: "s-timeout", cwd: workspaceDir, permissionMode: "auto" });
  timeoutRpc.emitFake({
    type: "extension_ui_request",
    id: "req-esc-timeout",
    method: "confirm",
    title: "[sandbox-escalation] [approval:tc-esc-timeout] Timeout probe",
    message: "Should timeout and deny",
    timeout: 60
  });
  const timedOutEvent = await waitForCondition(() =>
    timeoutEvents.find((ev) => ev.type === "approval_resolved" && ev.id === "tc-esc-timeout")
  );
  assert.equal(timedOutEvent?.decision, "deny");
  assert.deepEqual(timeoutWrites[0], {
    type: "extension_ui_response",
    id: "req-esc-timeout",
    cancelled: true
  });
  await adapterTimeout.stop();

  // 5b) dontAsk 模式下无论普通请求还是提权请求均立即取消；隔离沙箱内 bypass 可放行提权
  const dontAskWrites = [];
  const dontAskRpc = createFakeRpc(dontAskWrites);
  const adapterDontAsk = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return dontAskRpc; } })
  });
  await adapterDontAsk.start({ sessionId: "s-dontask", cwd: workspaceDir, permissionMode: "dontAsk" });
  dontAskRpc.emitFake({
    type: "extension_ui_request",
    id: "req-da-norm",
    method: "confirm",
    title: "[approval:tc-da-1] Write file",
    message: "Write?"
  });
  assert.deepEqual(dontAskWrites[0], {
    type: "extension_ui_response",
    id: "req-da-norm",
    cancelled: true
  });
  await adapterDontAsk.stop();

  const planWrites = [];
  const planRpc = createFakeRpc(planWrites);
  const adapterPlan = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return planRpc; } })
  });
  await adapterPlan.start({ sessionId: "s-plan", cwd: workspaceDir, permissionMode: "plan" });
  planRpc.emitFake({
    type: "extension_ui_request",
    id: "req-plan-norm",
    method: "confirm",
    title: "[approval:tc-plan-1] Mutate file",
    message: "Write?"
  });
  assert.deepEqual(planWrites[0], {
    type: "extension_ui_response",
    id: "req-plan-norm",
    cancelled: true
  });
  await adapterPlan.stop();

  const sandboxBypassWrites = [];
  const sandboxBypassRpc = createFakeRpc(sandboxBypassWrites);
  const adapterSandboxBypass = new PiRpcAdapter({
    repoRoot,
    isSandboxed: () => true,
    loadPiModule: async () => ({ RpcClient: function () { return sandboxBypassRpc; } })
  });
  await adapterSandboxBypass.start({ sessionId: "s-sbx-bypass", cwd: workspaceDir, permissionMode: "bypass" });
  sandboxBypassRpc.emitFake({
    type: "extension_ui_request",
    id: "req-sbx-esc",
    method: "confirm",
    title: "[sandbox-escalation] [approval:tc-sbx-esc] Sandbox Escalation",
    message: "Allow inside isolated sandbox?"
  });
  assert.deepEqual(sandboxBypassWrites[0], {
    type: "extension_ui_response",
    id: "req-sbx-esc",
    confirmed: true
  });
  await adapterSandboxBypass.stop();

  // 6. permission-modes.ts 权限策略接口与沙箱检测交叉校验
  assert.equal(
    detectSandboxEnvironment({ EQUAXIS_SANDBOX_BACKEND: "ssh", EQUAXIS_SANDBOXED: "1" }, { platform: "linux", fileExists: () => false }),
    false
  );
  const hostCheck = await validatePermissionModeChange({
    requestedMode: "bypass",
    currentMode: "auto",
    sandboxed: false,
    repoRoot
  });
  assert.equal(hostCheck.ok, false);
  assert.equal(hostCheck.mode, "auto");

  const autoEvalHigh = await evaluateToolPermission({
    mode: "auto",
    toolName: "bash",
    input: { command: "rm -rf /tmp/eval" },
    reliabilityConfig: { mode: "enforce", approval: { highRiskBash: true } },
    cwd: workspaceDir,
    sandboxed: false,
    repoRoot
  });
  assert.equal(autoEvalHigh.allowed, false);
  assert.equal(autoEvalHigh.decision, "ask");
});
