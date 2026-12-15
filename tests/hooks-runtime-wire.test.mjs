import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-hooks-wire-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import {
  boundValueForHook,
  createHarnessHooksRunner,
  createRuntimeHooksBridge,
  sanitizeHookToolInput,
  summarizePromptText,
  summarizeToolResultContent
} from "../src/harness/hooks-bridge.mjs";
import {
  HOOK_LIFECYCLE_EVENTS,
  defaultHooksLogPath,
  globalHooksConfigPath,
  projectHooksConfigPath,
  saveHooksConfig
} from "../src/hooks-engine.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALID_HOOK_EVENTS = new Set(HOOK_LIFECYCLE_EVENTS);
const VALID_HOOK_STATUS = new Set(["ok", "warn", "error", "timeout", "blocked"]);
const VALID_HOOK_POLICIES = new Set(["block", "warn", "ignore"]);

/**
 * 创建隔离工作区与环境变量，并在测试结束时按严格顺序清理（先关闭回调、释放遥测句柄、切回原目录，再删除临时目录）。
 */
function setupIsolatedWorkspace(t, prefix = "equaxis-hooks-wire-", { chdirToWorkspace = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const prevCwd = process.cwd();
  const prevEquaxisHome = process.env.EQUAXIS_HOME;
  const prevDesktopPerm = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  const cleanups = [];

  if (chdirToWorkspace) {
    process.env.EQUAXIS_HOME = homeDir;
    process.env.PI_CODING_AGENT_DIR = path.join(homeDir, ".pi-agent");
    delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    process.chdir(workspace);
  }

  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {
        // 清理钩子容错，避免掩盖主断言
      }
    }
    if (chdirToWorkspace) {
      await resetTelemetryHubs();
      process.chdir(prevCwd);
      if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
      else process.env.EQUAXIS_HOME = prevEquaxisHome;
      if (prevDesktopPerm === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
      else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopPerm;
      if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  return {
    root,
    homeDir,
    workspace,
    addCleanup: (fn) => cleanups.push(fn)
  };
}

function readJsonlFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function createHarnessCtx(
  cwd,
  { hasUI = true, selectChoice = "Approve this call", confirmValue = true, sessionId = "wire-sess-1" } = {}
) {
  const notifications = [];
  const statuses = [];
  return {
    cwd,
    hasUI,
    notifications,
    statuses,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getEntries: () => []
    },
    ui: {
      notify: (message, level = "info") => notifications.push({ message: String(message), level }),
      setStatus: (key, text) => statuses.push({ key, text }),
      select: async () => selectChoice,
      confirm: async () => confirmValue
    }
  };
}

/**
 * 校验单条持久化日志格式是否符合桌面端 readRecentHooksLogSafe 解析契约。
 */
function assertDesktopCompatibleLogEntry(entry) {
  assert.equal(typeof entry.runId, "string");
  assert.ok(entry.runId.length > 0);
  assert.equal(typeof entry.timestamp, "string");
  assert.ok(Number.isFinite(Date.parse(entry.timestamp)), `invalid timestamp: ${entry.timestamp}`);
  assert.ok(VALID_HOOK_EVENTS.has(entry.event), `unexpected event: ${entry.event}`);
  assert.equal(typeof entry.ruleId, "string");
  assert.equal(typeof entry.ruleName, "string");
  assert.equal(typeof entry.matcher, "string");
  assert.ok(VALID_HOOK_POLICIES.has(entry.onFailure), `unexpected onFailure: ${entry.onFailure}`);
  assert.equal(typeof entry.ok, "boolean");
  assert.ok(VALID_HOOK_STATUS.has(entry.status), `unexpected status: ${entry.status}`);
  assert.equal(entry.exitCode === null || typeof entry.exitCode === "number", true);
  assert.equal(typeof entry.timedOut, "boolean");
  assert.equal(typeof entry.blocked, "boolean");
  assert.equal(typeof entry.durationMs, "number");
  assert.ok(entry.durationMs >= 0);
}

/**
 * 构造轻量模拟 spawn，用于毫秒级验证 mtimeMs 缓存与热重载语义。
 */
function createMockSpawnRecorder() {
  const calls = [];
  const spawnImpl = (command, args) => {
    const proc = new EventEmitter();
    proc.pid = 70000 + calls.length;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    let stdinRaw = "";
    proc.stdin.on("data", (chunk) => {
      stdinRaw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    });
    proc.stdin.on("end", () => {
      const payload = stdinRaw.trim() ? JSON.parse(stdinRaw) : null;
      calls.push({ command, args, payload });
      queueMicrotask(() => {
        proc.stdout.end(JSON.stringify({ hookId: payload?.hook?.id ?? null, event: payload?.event ?? null }));
        proc.stderr.end();
        proc.emit("close", 0, null);
      });
    });
    return proc;
  };
  return { calls, spawnImpl };
}

/**
 * 写入或更新配置并推进文件 mtimeMs，防止高吞吐测试下受底层文件系统时间戳粒度影响。
 */
function writeConfigWithDistinctMtime(filePath, doc, prevMtimeMs = 0) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  const st = fs.statSync(filePath);
  if (prevMtimeMs > 0 && st.mtimeMs <= prevMtimeMs) {
    const bumpedSec = Math.ceil((prevMtimeMs + 2000) / 1000);
    fs.utimesSync(filePath, bumpedSec, bumpedSec);
    return fs.statSync(filePath).mtimeMs;
  }
  return st.mtimeMs;
}

async function runRpcCliSubprocess({ cwd, homeDir, args = [] }) {
  const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const child = spawn(
    process.execPath,
    [cliPath, "--mode", "rpc", "--profile", "minimal", "--offline", "--no-session", ...args],
    {
      cwd,
      env: {
        ...process.env,
        EQUAXIS_HOME: homeDir,
        PI_CODING_AGENT_DIR: path.join(homeDir, ".pi-agent"),
        PI_OFFLINE: "1",
        NO_COLOR: "1"
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    }
  );

  const stdoutLines = [];
  const stderrChunks = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim()) stdoutLines.push(line);
  });

  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stdin.write(`${JSON.stringify({ id: "rpc-state-1", type: "get_state" })}\n`);

  const deadline = Date.now() + 15_000;
  let gotStateResponse = false;
  while (Date.now() < deadline) {
    if (stdoutLines.some((line) => line.includes('"id":"rpc-state-1"'))) {
      gotStateResponse = true;
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 25));
  }

  if (!gotStateResponse && child.exitCode === null) {
    child.kill("SIGKILL");
    rl.close();
    throw new Error(
      `RPC subprocess did not reply to get_state in time; stdout=${stdoutLines.join("\n")}; stderr=${stderrChunks.join("")}`
    );
  }

  child.stdin.end();
  const exitResult = await Promise.race([
    closed,
    new Promise((_, reject) =>
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        reject(new Error("RPC subprocess did not exit cleanly after stdin EOF"));
      }, 10_000)
    )
  ]);
  rl.close();

  return {
    ...exitResult,
    stdoutLines,
    stderr: stderrChunks.join("")
  };
}

// ---------------------------------------------------------------------------
// 1. 无配置零副作用与载荷脱敏辅助函数验证
// ---------------------------------------------------------------------------

test("no global/project hooks.json produces zero side effects, no-op return values, and no hooks-log.jsonl", async (t) => {
  const { homeDir, workspace } = setupIsolatedWorkspace(t, "equaxis-hooks-noop-");

  const bridge = createRuntimeHooksBridge({ cwd: workspace, homeDir });
  const cfgInfo = bridge.hasConfig();
  assert.equal(cfgInfo.anyExists, false);
  assert.equal(cfgInfo.globalExists, false);
  assert.equal(cfgInfo.projectExists, false);

  for (const event of HOOK_LIFECYCLE_EVENTS) {
    const res = await bridge.runEvent(event, { toolName: "bash", promptSummary: "hello" });
    assert.deepEqual(res, {
      event,
      executed: 0,
      matchedCount: 0,
      blocked: false,
      reason: null,
      results: []
    });
  }

  const stats = bridge.getStats();
  assert.equal(stats.loads, 0);
  assert.equal(stats.cacheHits, 0);
  assert.equal(stats.runs, 0);
  assert.equal(stats.active, false);

  assert.equal(fs.existsSync(defaultHooksLogPath(workspace)), false);
  assert.equal(fs.existsSync(path.join(workspace, ".pi", "runtime")), false);
  assert.equal(fs.existsSync(projectHooksConfigPath(workspace)), false);
  assert.equal(fs.existsSync(globalHooksConfigPath(homeDir)), false);

  // 即使存在 hooks.json 但所有规则均未启用，也不得初始化引擎或写日志
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "disabled-only",
          event: "PreToolUse",
          enabled: false,
          matcher: "*",
          command: process.execPath,
          args: ["-e", "process.exit(1)"],
          onFailure: "block"
        }
      ]
    },
    { scope: "project" }
  );

  const disabledOutcome = await bridge.runEvent("PreToolUse", { toolName: "bash" });
  assert.equal(disabledOutcome.executed, 0);
  assert.equal(disabledOutcome.blocked, false);
  assert.equal(bridge.getStats().active, false);
  assert.equal(fs.existsSync(defaultHooksLogPath(workspace)), false);

  // 验证桥接层载荷摘要与密钥脱敏辅助函数
  const promptDigest = summarizePromptText(`secret token=sk-ant-inline1234567890 ${"x".repeat(500)}`, 80);
  assert.equal(promptDigest.promptTruncated, true);
  assert.equal(promptDigest.promptSummary.includes("sk-ant-inline1234567890"), false);

  const toolInputDigest = sanitizeHookToolInput({
    apiKey: "sk-proj-abc123456789",
    nested: { authorization: "Bearer my_secret_bearer_token", longText: "y".repeat(600) }
  });
  assert.equal(toolInputDigest.apiKey, "[REDACTED]");
  assert.equal(toolInputDigest.nested.authorization, "[REDACTED]");
  assert.match(toolInputDigest.nested.longText, /\.\.\.\[truncated\]$/);

  const resultDigest = summarizeToolResultContent([
    { type: "image", data: "base64..." },
    { type: "text", text: "ok with ghp_secret1234567890abcdef" }
  ]);
  assert.match(resultDigest.contentSummary, /\[image\]/);
  assert.equal(resultDigest.contentSummary.includes("ghp_secret1234567890abcdef"), false);
});

// ---------------------------------------------------------------------------
// 2. mtimeMs 签名缓存命中与热重载测试
// ---------------------------------------------------------------------------

test("hooks bridge hits cache on unchanged mtimeMs and hot-reloads on config change, recovery, and removal", async (t) => {
  const { homeDir, workspace } = setupIsolatedWorkspace(t, "equaxis-hooks-reload-");
  trustWorkspace(workspace, { homeDir });

  const projectCfg = projectHooksConfigPath(workspace);
  const { calls, spawnImpl } = createMockSpawnRecorder();

  let lastMtimeMs = writeConfigWithDistinctMtime(projectCfg, {
    version: 1,
    hooks: [
      {
        id: "rule-v1",
        name: "Rule V1",
        event: "UserPromptSubmit",
        enabled: true,
        matcher: "*",
        command: "mock-node",
        args: ["v1"],
        onFailure: "warn"
      }
    ]
  });

  const bridge = createRuntimeHooksBridge({
    cwd: workspace,
    homeDir,
    spawnImpl
  });

  // 首次触发加载配置
  const r1 = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p1" });
  assert.equal(r1.executed, 1);
  assert.equal(r1.results[0].ruleId, "rule-v1");
  assert.equal(bridge.getStats().loads, 1);
  assert.equal(bridge.getStats().cacheHits, 0);
  assert.equal(bridge.getStats().runs, 1);

  // 未修改配置时连续调用，命中缓存不重载
  const r2 = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p2" });
  const r3 = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p3" });
  assert.equal(r2.results[0].ruleId, "rule-v1");
  assert.equal(r3.results[0].ruleId, "rule-v1");
  assert.equal(bridge.getStats().loads, 1);
  assert.equal(bridge.getStats().cacheHits, 2);
  assert.equal(bridge.getStats().runs, 3);
  assert.equal(calls.length, 3);

  // 修改项目 hooks.json 并推进 mtimeMs -> 触发热重载生效
  lastMtimeMs = writeConfigWithDistinctMtime(
    projectCfg,
    {
      version: 1,
      hooks: [
        {
          id: "rule-v2",
          name: "Rule V2 Hot Reloaded",
          event: "UserPromptSubmit",
          enabled: true,
          matcher: "*",
          command: "mock-node",
          args: ["v2", "--extra"],
          onFailure: "warn"
        }
      ]
    },
    lastMtimeMs
  );

  const r4 = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p4" });
  assert.equal(r4.executed, 1);
  assert.equal(r4.results[0].ruleId, "rule-v2");
  assert.deepEqual(calls[3].args, ["v2", "--extra"]);
  assert.equal(bridge.getStats().loads, 2);
  assert.equal(bridge.getStats().runs, 4);

  // 写入损坏配置返回 error 而不抛出异常，修复后自动重载恢复
  fs.writeFileSync(projectCfg, "{ invalid json", "utf8");
  const bumpedErrSec = Math.ceil((lastMtimeMs + 2000) / 1000);
  fs.utimesSync(projectCfg, bumpedErrSec, bumpedErrSec);
  lastMtimeMs = fs.statSync(projectCfg).mtimeMs;

  const badRes = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p5" });
  assert.equal(badRes.executed, 0);
  assert.ok(typeof badRes.error === "string" && badRes.error.length > 0);
  assert.equal(bridge.getStats().loads, 3);

  const badCachedRes = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p6" });
  assert.equal(badCachedRes.error, badRes.error);
  assert.equal(bridge.getStats().cacheHits, 3);

  lastMtimeMs = writeConfigWithDistinctMtime(
    projectCfg,
    {
      version: 1,
      hooks: [
        {
          id: "rule-v3",
          name: "Rule V3 Recovered",
          event: "UserPromptSubmit",
          enabled: true,
          matcher: "*",
          command: "mock-node",
          args: ["v3"],
          onFailure: "warn"
        }
      ]
    },
    lastMtimeMs
  );

  const recovered = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p7" });
  assert.equal(recovered.executed, 1);
  assert.equal(recovered.results[0].ruleId, "rule-v3");
  assert.equal(bridge.getStats().loads, 4);

  // 移除配置文件后回退零副作用 no-op；dispose 后停止运行
  fs.rmSync(projectCfg, { force: true });
  const afterDelete = await bridge.runEvent("UserPromptSubmit", { promptSummary: "p8" });
  assert.equal(afterDelete.executed, 0);
  assert.equal(bridge.getStats().active, false);

  bridge.dispose();
  assert.equal(bridge.getStats().disposed, true);
});

// ---------------------------------------------------------------------------
// 3. 真实扩展加载与五大生命周期顺序、实时写盘、桌面端格式与脱敏验证
// ---------------------------------------------------------------------------

test("reliability-harness drives all 5 lifecycle hooks in order, persists desktop-compatible logs, and redacts secrets", async (t) => {
  const { root, homeDir, workspace, addCleanup } = setupIsolatedWorkspace(t, "equaxis-hooks-lifecycle-", {
    chdirToWorkspace: true
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(homeDir, ".pi-agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  assert.ok(harness, "reliability-harness.ts must load");

  const sessionStart = (harness.handlers.get("session_start") ?? [])[0];
  const beforeAgentStart = (harness.handlers.get("before_agent_start") ?? [])[0];
  const toolCall = (harness.handlers.get("tool_call") ?? [])[0];
  const toolResult = (harness.handlers.get("tool_result") ?? [])[0];
  const sessionShutdown = (harness.handlers.get("session_shutdown") ?? [])[0];
  const modeCmd = harness.commands.get("equaxis-mode")?.handler;
  assert.ok(sessionStart && beforeAgentStart && toolCall && toolResult && sessionShutdown && modeCmd);

  const traceSink = () => getExtensionTelemetrySink("reliability", workspace);
  const ctx = createHarnessCtx(workspace, { sessionId: "lifecycle-sess-1" });
  addCleanup(async () => {
    await sessionShutdown({ reason: "quit" }, ctx);
  });

  // 无配置试跑：不得写入 hooks-log.jsonl
  await sessionStart({ type: "session_start", reason: "startup" }, ctx);
  await beforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "warmup", systemPrompt: "SYS" }, ctx);
  assert.equal(fs.existsSync(defaultHooksLogPath(workspace)), false);
  await sessionShutdown({ reason: "restart" }, ctx);
  assert.equal(fs.existsSync(defaultHooksLogPath(workspace)), false);

  // 写入跨平台 Node Hook 脚本：记录事件序列与收到的脱敏 stdin payload
  trustWorkspace(workspace, { homeDir });
  const recordsFile = path.join(root, "hook-invocations.jsonl");
  const hookScript = path.join(root, "lifecycle-hook.mjs");
  fs.writeFileSync(
    hookScript,
    [
      'import fs from "node:fs";',
      'let raw = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { raw += chunk; });',
      'process.stdin.on("end", () => {',
      "  const payload = JSON.parse(raw);",
      `  fs.appendFileSync(${JSON.stringify(recordsFile)}, JSON.stringify(payload) + "\\n", "utf8");`,
      '  process.stdout.write("hook-ok:" + payload.event + ":" + payload.hook.id);',
      "});"
    ].join("\n"),
    "utf8"
  );

  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: HOOK_LIFECYCLE_EVENTS.map((event) => ({
        id: `wire-${event}`,
        name: `Wire ${event}`,
        event,
        enabled: true,
        matcher: event === "PreToolUse" || event === "PostToolUse" ? "write" : "*",
        command: process.execPath,
        args: [hookScript],
        timeoutMs: 5000,
        onFailure: "warn"
      }))
    },
    { scope: "project" }
  );

  const logPath = defaultHooksLogPath(workspace);

  // 1) SessionStart
  await sessionStart({ type: "session_start", reason: "startup" }, ctx);
  let persisted = readJsonlFile(logPath);
  assert.equal(persisted.length, 1, "SessionStart log must persist immediately");
  assert.equal(persisted[0].event, "SessionStart");
  assertDesktopCompatibleLogEntry(persisted[0]);

  // 2) UserPromptSubmit (传入含凭据的提示词验证脱敏)
  await beforeAgentStart(
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "deploy with token=sk-ant-prompt-secret-1234567890",
      systemPrompt: "BASE_PROMPT"
    },
    ctx
  );
  persisted = readJsonlFile(logPath);
  assert.equal(persisted.length, 2, "UserPromptSubmit log must persist immediately");
  assert.equal(persisted[1].event, "UserPromptSubmit");
  assertDesktopCompatibleLogEntry(persisted[1]);

  // 验证策略校验拦截与用户拒绝审批时，绝不提前触发 PreToolUse
  const protectedBlock = await toolCall(
    { toolCallId: "tc-protected", toolName: "write", input: { path: ".env", content: "SECRET=1" } },
    ctx
  );
  assert.equal(protectedBlock?.block, true);
  assert.equal(readJsonlFile(logPath).length, 2, "policy-blocked call must not trigger PreToolUse");

  const deniedHighRisk = await toolCall(
    { toolCallId: "tc-denied", toolName: "bash", input: { command: "rm -rf /tmp/never-run" } },
    createHarnessCtx(workspace, { selectChoice: "Deny this call", sessionId: "lifecycle-sess-1" })
  );
  assert.equal(deniedHighRisk?.block, true);
  assert.equal(readJsonlFile(logPath).length, 2, "approval-denied call must not trigger PreToolUse");

  // 3) PreToolUse (策略与审批放行后触发)
  const allowedRes = await toolCall(
    {
      toolCallId: "tc-write-1",
      toolName: "write",
      input: {
        path: "src/app.ts",
        content: "export const ok = true;"
      }
    },
    ctx
  );
  assert.equal(allowedRes, undefined);
  persisted = readJsonlFile(logPath);
  assert.equal(persisted.length, 3, "PreToolUse log must persist immediately");
  assert.equal(persisted[2].event, "PreToolUse");
  assert.equal(persisted[2].target, "write");
  assertDesktopCompatibleLogEntry(persisted[2]);

  // 4) PostToolUse (携带 isError 与含敏感凭据的输出摘要)
  await toolResult(
    {
      type: "tool_result",
      toolCallId: "tc-write-1",
      toolName: "write",
      isError: true,
      content: [{ type: "text", text: "failed with OPENAI_API_KEY=sk-proj-secretoutput1234567890" }]
    },
    ctx
  );
  persisted = readJsonlFile(logPath);
  assert.equal(persisted.length, 4, "PostToolUse log must persist immediately");
  assert.equal(persisted[3].event, "PostToolUse");
  assert.equal(persisted[3].target, "write");
  assertDesktopCompatibleLogEntry(persisted[3]);

  // 5) SessionShutdown
  await sessionShutdown({ reason: "quit" }, ctx);
  persisted = readJsonlFile(logPath);
  assert.equal(persisted.length, 5, "SessionShutdown log must persist immediately");
  assert.equal(persisted[4].event, "SessionShutdown");
  assertDesktopCompatibleLogEntry(persisted[4]);

  // 验证触发顺序与 stdin 上下文脱敏
  const invocations = readJsonlFile(recordsFile);
  assert.deepEqual(
    invocations.map((item) => item.event),
    ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionShutdown"]
  );
  const promptInvocation = invocations[1];
  assert.equal(String(promptInvocation.context.promptSummary).includes("sk-ant-prompt-secret-1234567890"), false);

  const preInvocation = invocations[2];
  assert.equal(preInvocation.context.toolName, "write");
  assert.equal(preInvocation.context.toolInput.path, "src/app.ts");

  const postInvocation = invocations[3];
  assert.equal(postInvocation.context.isError, true);
  assert.equal(String(postInvocation.context.contentSummary).includes("sk-proj-secretoutput1234567890"), false);

  // 验证在 off 模式下自定义工具参数中的敏感凭据传入 PreToolUse 前也被彻底脱敏
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "wire-pre-redact",
          event: "PreToolUse",
          enabled: true,
          matcher: "custom_api",
          command: process.execPath,
          args: [hookScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );
  await modeCmd("off", ctx);
  const offToolCall = await toolCall(
    {
      toolCallId: "tc-custom-off",
      toolName: "custom_api",
      input: {
        endpoint: "https://example.local/v1",
        apiKey: "sk-ant-offmode-secret-9876543210",
        note: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123456"
      }
    },
    ctx
  );
  assert.equal(offToolCall, undefined);
  const latestInvocation = readJsonlFile(recordsFile).at(-1);
  assert.equal(latestInvocation.event, "PreToolUse");
  assert.equal(latestInvocation.context.toolInput.apiKey, "[REDACTED]");
  assert.equal(String(latestInvocation.context.toolInput.note).includes("sig123456"), false);

  // 验证日志全文不包含任何明文测试密钥，且 telemetry 记录了 hooks_executed
  const rawLogText = fs.readFileSync(logPath, "utf8");
  for (const secret of [
    "sk-ant-prompt-secret-1234567890",
    "sk-proj-secretoutput1234567890",
    "sk-ant-offmode-secret-9876543210"
  ]) {
    assert.equal(rawLogText.includes(secret), false, `log file leaked raw secret: ${secret}`);
  }
  const hookEvents = (traceSink()?.query({ event: "hooks_executed" }) ?? []).map((rec) => rec.data.hookEvent);
  assert.deepEqual(hookEvents, ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionShutdown", "PreToolUse"]);
});

// ---------------------------------------------------------------------------
// 4. PreToolUse block（非零退出/超时）与 warn 行为验证
// ---------------------------------------------------------------------------

test("PreToolUse blocks tool_call on non-zero exit or timeout when onFailure=block, and allows with warning when onFailure=warn", async (t) => {
  const { homeDir, workspace, addCleanup } = setupIsolatedWorkspace(t, "equaxis-hooks-policy-", {
    chdirToWorkspace: true
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(homeDir, ".pi-agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  const sessionStart = (harness.handlers.get("session_start") ?? [])[0];
  const toolCall = (harness.handlers.get("tool_call") ?? [])[0];
  const sessionShutdown = (harness.handlers.get("session_shutdown") ?? [])[0];
  const modeCmd = harness.commands.get("equaxis-mode")?.handler;
  assert.ok(sessionStart && toolCall && sessionShutdown && modeCmd);

  const ctx = createHarnessCtx(workspace, { sessionId: "policy-sess-1" });
  addCleanup(async () => {
    await sessionShutdown({ reason: "quit" }, ctx);
  });

  await sessionStart({ type: "session_start", reason: "startup" }, ctx);

  const cfgPath = projectHooksConfigPath(workspace);
  let lastMtimeMs = 0;

  // 4a. PreToolUse 非零退出 + onFailure: "block" -> 真实阻断 tool_call 并记审计
  trustWorkspace(workspace, { homeDir });
  lastMtimeMs = writeConfigWithDistinctMtime(
    cfgPath,
    {
      version: 1,
      hooks: [
        {
          id: "pre-block-exit",
          name: "Pre Block NonZero",
          event: "PreToolUse",
          enabled: true,
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.stderr.write('custom policy blocked'); process.exit(2);"],
          timeoutMs: 5000,
          onFailure: "block"
        }
      ]
    },
    lastMtimeMs
  );

  const exitBlockRes = await toolCall(
    { toolCallId: "tc-block-exit", toolName: "bash", input: { command: "echo safe" } },
    ctx
  );
  assert.equal(exitBlockRes?.block, true);
  assert.match(exitBlockRes.reason, /Reliability Harness:/);
  assert.match(exitBlockRes.reason, /Pre Block NonZero/);
  assert.match(exitBlockRes.reason, /custom policy blocked/);

  const blockedTraces = getExtensionTelemetrySink("reliability", workspace)?.query({ event: "tool_blocked" }) ?? [];
  assert.ok(
    blockedTraces.some(
      (rec) => rec.data?.toolCallId === "tc-block-exit" && rec.data?.source === "hooks" && rec.data?.hookEvent === "PreToolUse"
    )
  );

  // 4b. PreToolUse 超时 + onFailure: "block" -> 超时强杀并阻断
  lastMtimeMs = writeConfigWithDistinctMtime(
    cfgPath,
    {
      version: 1,
      hooks: [
        {
          id: "pre-block-timeout",
          name: "Pre Block Timeout",
          event: "PreToolUse",
          enabled: true,
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 20000);"],
          timeoutMs: 500,
          onFailure: "block"
        }
      ]
    },
    lastMtimeMs
  );

  const timeoutBlockRes = await toolCall(
    { toolCallId: "tc-block-timeout", toolName: "bash", input: { command: "echo slow" } },
    ctx
  );
  assert.equal(timeoutBlockRes?.block, true);
  assert.match(timeoutBlockRes.reason, /Pre Block Timeout/);
  assert.match(timeoutBlockRes.reason, /timed out/i);

  // 4c. PreToolUse onFailure: "warn" -> 放行并写入告警日志与 UI notify
  lastMtimeMs = writeConfigWithDistinctMtime(
    cfgPath,
    {
      version: 1,
      hooks: [
        {
          id: "pre-warn-allow",
          name: "Pre Warn Allow",
          event: "PreToolUse",
          enabled: true,
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.stderr.write('soft lint warning'); process.exit(3);"],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    lastMtimeMs
  );

  const warnAllowCtx = createHarnessCtx(workspace, { sessionId: "policy-sess-1" });
  const warnAllowRes = await toolCall(
    { toolCallId: "tc-warn-allow", toolName: "bash", input: { command: "echo warn-ok" } },
    warnAllowCtx
  );
  assert.equal(warnAllowRes, undefined, "onFailure=warn must allow tool_call");
  assert.ok(
    warnAllowCtx.notifications.some(
      (n) => n.level === "warning" && n.message.includes("Hook warning (PreToolUse)") && n.message.includes("soft lint warning")
    )
  );

  // 4d. 在 equaxis-mode off 下 PreToolUse onFailure=block 仍必须阻断
  lastMtimeMs = writeConfigWithDistinctMtime(
    cfgPath,
    {
      version: 1,
      hooks: [
        {
          id: "pre-off-mode-block",
          name: "Pre Off Mode Block",
          event: "PreToolUse",
          enabled: true,
          matcher: "write",
          command: process.execPath,
          args: ["-e", "process.stderr.write('blocked even in off mode'); process.exit(4);"],
          timeoutMs: 5000,
          onFailure: "block"
        }
      ]
    },
    lastMtimeMs
  );

  await modeCmd("off", ctx);
  const offBlockRes = await toolCall(
    { toolCallId: "tc-off-block", toolName: "write", input: { path: "note.txt", content: "hi" } },
    ctx
  );
  assert.equal(offBlockRes?.block, true);
  assert.match(offBlockRes.reason, /Pre Off Mode Block/);

  const logs = readJsonlFile(defaultHooksLogPath(workspace));
  assert.equal(logs.length, 4);
  assert.deepEqual(
    logs.map((l) => ({ id: l.ruleId, status: l.status, blocked: l.blocked, timedOut: l.timedOut })),
    [
      { id: "pre-block-exit", status: "blocked", blocked: true, timedOut: false },
      { id: "pre-block-timeout", status: "timeout", blocked: true, timedOut: true },
      { id: "pre-warn-allow", status: "warn", blocked: false, timedOut: false },
      { id: "pre-off-mode-block", status: "blocked", blocked: true, timedOut: false }
    ]
  );
});

// ---------------------------------------------------------------------------
// 5. KV Prefix 字节级稳定 & --mode rpc / minimal 模式零 stdout 污染验证
// ---------------------------------------------------------------------------

test("before_agent_start keeps systemPrompt byte-stable with UserPromptSubmit hooks", async (t) => {
  const { homeDir, workspace, addCleanup } = setupIsolatedWorkspace(t, "equaxis-hooks-kvprefix-", {
    chdirToWorkspace: true
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(homeDir, ".pi-agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  const sessionStart = (harness.handlers.get("session_start") ?? [])[0];
  const beforeAgentStart = (harness.handlers.get("before_agent_start") ?? [])[0];
  const sessionShutdown = (harness.handlers.get("session_shutdown") ?? [])[0];
  const modeCmd = harness.commands.get("equaxis-mode")?.handler;

  const ctx = createHarnessCtx(workspace, { sessionId: "kv-sess-1" });
  addCleanup(async () => {
    await sessionShutdown({ reason: "quit" }, ctx);
  });

  await sessionStart({ type: "session_start", reason: "startup" }, ctx);

  const upstreamRawPrompt =
    "You are an expert coding assistant operating inside pi, a coding agent harness.\n<tools>\nread\n</tools>";
  const customRawPrompt = "You are a custom domain verifier.\n<tools>\nread\n</tools>";

  const baselineEnforce = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt alpha", systemPrompt: upstreamRawPrompt },
    ctx
  );
  await modeCmd("off", ctx);
  const baselineOffStripped = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt alpha", systemPrompt: upstreamRawPrompt },
    ctx
  );
  const baselineOffCustom = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt alpha", systemPrompt: customRawPrompt },
    ctx
  );
  assert.equal(baselineOffCustom, undefined);
  await modeCmd("enforce", ctx);

  // 挂载往 stdout/stderr 打印动态随机内容的 UserPromptSubmit Hook
  trustWorkspace(workspace);
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "dynamic-prompt-hook",
          event: "UserPromptSubmit",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [
            "-e",
            "process.stdout.write('DYNAMIC_HOOK_STDOUT_' + Math.random()); process.stderr.write('DYNAMIC_ERR_' + Date.now());"
          ],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );

  const hookedEnforce1 = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt beta", systemPrompt: upstreamRawPrompt },
    ctx
  );
  const hookedEnforce2 = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt gamma", systemPrompt: upstreamRawPrompt },
    ctx
  );
  assert.equal(
    Buffer.compare(Buffer.from(hookedEnforce1.systemPrompt, "utf8"), Buffer.from(baselineEnforce.systemPrompt, "utf8")),
    0
  );
  assert.equal(
    Buffer.compare(Buffer.from(hookedEnforce2.systemPrompt, "utf8"), Buffer.from(baselineEnforce.systemPrompt, "utf8")),
    0
  );
  assert.equal(hookedEnforce1.systemPrompt.includes("DYNAMIC_HOOK_STDOUT_"), false);

  await modeCmd("off", ctx);
  const hookedOffStripped = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt delta", systemPrompt: upstreamRawPrompt },
    ctx
  );
  assert.equal(
    Buffer.compare(Buffer.from(hookedOffStripped.systemPrompt, "utf8"), Buffer.from(baselineOffStripped.systemPrompt, "utf8")),
    0
  );
  assert.equal(hookedOffStripped.systemPrompt.includes("DYNAMIC_HOOK_STDOUT_"), false);

  const hookedOffCustom = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "prompt epsilon", systemPrompt: customRawPrompt },
    ctx
  );
  assert.equal(hookedOffCustom, undefined);
});

test("real --mode rpc --profile minimal subprocess maintains zero non-JSON stdout pollution with and without hooks", async (t) => {
  // 场景 A：无 Hooks 配置时启动 --mode rpc --profile minimal，stdout 全为合法 JSON 且不生成 hooks-log.jsonl
  const noHooksEnv = setupIsolatedWorkspace(t, "equaxis-rpc-nohooks-");

  const noHooksRes = await runRpcCliSubprocess({ cwd: noHooksEnv.workspace, homeDir: noHooksEnv.homeDir });
  assert.equal(noHooksRes.code, 0, `rpc subprocess failed: ${noHooksRes.stderr}`);
  assert.equal(noHooksRes.stderr, "");
  assert.ok(noHooksRes.stdoutLines.length > 0);
  const parsedNoHooks = noHooksRes.stdoutLines.map((line) => JSON.parse(line));
  assert.ok(parsedNoHooks.some((msg) => msg.type === "response" && msg.id === "rpc-state-1" && msg.success === true));
  assert.equal(fs.existsSync(defaultHooksLogPath(noHooksEnv.workspace, { homeDir: noHooksEnv.homeDir })), false);

  // 场景 B：挂载会输出非 JSON 杂散文本的 SessionStart / SessionShutdown Hooks，验证 RPC 协议流零污染且落盘
  const withHooksEnv = setupIsolatedWorkspace(t, "equaxis-rpc-hooks-");
  trustWorkspace(withHooksEnv.workspace, { homeDir: withHooksEnv.homeDir });

  const noisyHookScript = path.join(withHooksEnv.root, "noisy-hook.mjs");
  fs.writeFileSync(
    noisyHookScript,
    [
      'let raw = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { raw += c; });',
      'process.stdin.on("end", () => {',
      "  const payload = JSON.parse(raw);",
      '  process.stdout.write("NOISY_HOOK_STDOUT_" + payload.event + "\\n");',
      '  process.stderr.write("NOISY_HOOK_STDERR_" + payload.event + "\\n");',
      "});"
    ].join("\n"),
    "utf8"
  );

  saveHooksConfig(
    withHooksEnv.workspace,
    {
      version: 1,
      hooks: [
        {
          id: "rpc-start",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [noisyHookScript],
          timeoutMs: 5000,
          onFailure: "warn"
        },
        {
          id: "rpc-shutdown",
          event: "SessionShutdown",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [noisyHookScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );

  const withHooksRes = await runRpcCliSubprocess({ cwd: withHooksEnv.workspace, homeDir: withHooksEnv.homeDir });
  assert.equal(withHooksRes.code, 0, `rpc subprocess with hooks failed: ${withHooksRes.stderr}`);
  assert.equal(withHooksRes.stderr, "");
  assert.ok(withHooksRes.stdoutLines.length > 0);
  for (const line of withHooksRes.stdoutLines) {
    assert.equal(line.includes("NOISY_HOOK_STDOUT_"), false, `stdout polluted by hook output: ${line}`);
    assert.equal(line.includes("NOISY_HOOK_STDERR_"), false, `stdout polluted by hook stderr: ${line}`);
    assert.doesNotThrow(() => JSON.parse(line), `non-JSON stdout line in --mode rpc: ${line}`);
  }

  const rpcLogs = readJsonlFile(defaultHooksLogPath(withHooksEnv.workspace, { homeDir: withHooksEnv.homeDir }));
  assert.deepEqual(
    rpcLogs.map((entry) => entry.event),
    ["SessionStart", "SessionShutdown"]
  );
  assertDesktopCompatibleLogEntry(rpcLogs[0]);
  assertDesktopCompatibleLogEntry(rpcLogs[1]);
  assert.match(rpcLogs[0].stdout, /NOISY_HOOK_STDOUT_SessionStart/);
  assert.match(rpcLogs[1].stdout, /NOISY_HOOK_STDOUT_SessionShutdown/);
});

test("BUG-014: boundValueForHook 保留共享兄弟引用并仅对真环引用标记 [CIRCULAR]", () => {
  const sharedLeaf = { command: "git status", target: "README.md" };
  const bounded = boundValueForHook(
    {
      primary: sharedLeaf,
      secondary: sharedLeaf,
      list: [sharedLeaf, sharedLeaf]
    },
    400
  );
  assert.equal(bounded.primary.command, "git status");
  assert.equal(bounded.secondary.command, "git status");
  assert.equal(bounded.list[0].target, "README.md");
  assert.equal(bounded.list[1].target, "README.md");
  assert.notEqual(bounded.secondary, "[CIRCULAR]");

  const cyclic = { label: "root" };
  cyclic.self = cyclic;
  const cyclicOut = boundValueForHook(cyclic, 400);
  assert.equal(cyclicOut.label, "root");
  assert.equal(cyclicOut.self, "[CIRCULAR]");
});

test("BUG-017: hooks-bridge 无匹配启用事件的生命周期走快速路径，跳过冗余信任检查与引擎调度", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hooks-fastpath-"));
  const homeDir = path.join(root, "home");
  const workspace = path.join(root, "repo");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "post-only",
          name: "PostOnly",
          event: "PostToolUse",
          enabled: true,
          matcher: "read",
          command: "mock-node",
          args: ["post.mjs"],
          onFailure: "warn"
        }
      ]
    },
    { scope: "project", homeDir }
  );

  let trustCalls = 0;
  let spawnCalls = 0;
  const bridge = createRuntimeHooksBridge({
    cwd: workspace,
    homeDir,
    trustEvaluator: () => {
      trustCalls += 1;
      return { trusted: true, reason: "trusted" };
    },
    spawnImpl: () => {
      spawnCalls += 1;
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      process.nextTick(() => proc.emit("close", 0, null));
      return proc;
    }
  });

  const pre1 = await bridge.runEvent("PreToolUse", { toolName: "read" });
  assert.equal(pre1.executed, 0);
  assert.equal(trustCalls, 1);
  assert.equal(bridge.getStats().loads, 1);
  assert.equal(bridge.getStats().runs, 0);

  for (let i = 0; i < 20; i += 1) {
    const preHit = await bridge.runEvent("PreToolUse", { toolName: "read" });
    assert.equal(preHit.executed, 0);
  }
  assert.equal(trustCalls, 1, "unhooked PreToolUse fast path must not re-run trustEvaluator");
  assert.equal(bridge.getStats().cacheHits, 20);
  assert.equal(bridge.getStats().runs, 0);
  assert.equal(spawnCalls, 0);

  const post1 = await bridge.runEvent("PostToolUse", { toolName: "read" });
  assert.equal(post1.executed, 1);
  assert.equal(trustCalls, 2);
  assert.equal(bridge.getStats().runs, 1);
  assert.equal(spawnCalls, 1);
});

test("malformed hooks.json fails closed on PreToolUse (with opt-out) and forwards AbortSignal through hooks-bridge", async (t) => {
  const { homeDir, workspace } = setupIsolatedWorkspace(t, "equaxis-hooks-failclosed-");
  trustWorkspace(workspace, { homeDir });

  const projectCfg = projectHooksConfigPath(workspace);
  fs.mkdirSync(path.dirname(projectCfg), { recursive: true });
  fs.writeFileSync(projectCfg, "{ malformed json", "utf8");

  // 1) 默认 fail-closed：损坏的受信任 hooks.json 阻断 PreToolUse，同时保持 UserPromptSubmit 不阻断
  const bridge = createRuntimeHooksBridge({ cwd: workspace, homeDir });
  const preBlocked = await bridge.runEvent("PreToolUse", { toolName: "bash" });
  assert.equal(preBlocked.blocked, true);
  assert.equal(preBlocked.configError, true);
  assert.match(preBlocked.reason ?? "", /invalid/i);
  assert.ok(typeof preBlocked.error === "string" && preBlocked.error.length > 0);

  const promptOutcome = await bridge.runEvent("UserPromptSubmit", { promptSummary: "hello" });
  assert.equal(promptOutcome.blocked, false);
  assert.equal(promptOutcome.error, preBlocked.error);

  // 显式 failClosedOnConfigError: false 时允许降级放行但保留 error
  const lenientOutcome = await bridge.runEvent("PreToolUse", { toolName: "bash" }, { failClosedOnConfigError: false });
  assert.equal(lenientOutcome.blocked, false);
  assert.equal(lenientOutcome.error, preBlocked.error);

  // 2) createHarnessHooksRunner.onPreToolUse 阻断调用、写入 hooks_config_error trace 并推送 UI error 通知
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = homeDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const traces = [];
  const runner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trace: (_ctx, ev, data) => traces.push({ ev, data }),
    blockToolCall: (_ctx, _ev, _cls, _risk, reason, extra) => ({ block: true, reason, extra })
  });
  const ctx = createHarnessCtx(workspace, { sessionId: "cfg-err-sess" });
  const blockedCall = await runner.onPreToolUse(ctx, { toolCallId: "tc-cfg-err", toolName: "bash" }, { command: "echo hi" });
  assert.equal(blockedCall?.block, true);
  assert.match(blockedCall.reason, /invalid/i);
  assert.ok(traces.some((tr) => tr.ev === "hooks_config_error" && tr.data?.blocked === true));
  assert.ok(ctx.notifications.some((n) => n.level === "error" && /Hooks config error/.test(n.message)));

  // 3) 修复配置后透传 AbortSignal 至底层 HooksEngine
  writeConfigWithDistinctMtime(
    projectCfg,
    {
      version: 1,
      hooks: [
        {
          id: "bridge-abort-rule",
          name: "Bridge Abort Rule",
          event: "PreToolUse",
          enabled: true,
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 20000)"],
          timeoutMs: 20_000,
          onFailure: "block"
        }
      ]
    },
    fs.statSync(projectCfg).mtimeMs
  );
  const ac = new AbortController();
  ac.abort("cancel tool");
  const abortedCall = await runner.onPreToolUse(
    { ...ctx, signal: ac.signal },
    { toolCallId: "tc-bridge-abort", toolName: "bash" },
    { command: "echo hi" }
  );
  assert.equal(abortedCall?.block, true);
  assert.match(abortedCall.reason, /aborted/i);
});
