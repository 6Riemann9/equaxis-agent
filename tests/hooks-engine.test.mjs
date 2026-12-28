import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { registeredChildren } from "#sandbox/process-tree";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-hooks-engine-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import {
  DEFAULT_HOOK_MAX_LOG_ENTRIES,
  HOOK_FAILURE_POLICIES,
  HOOK_LIFECYCLE_EVENTS,
  clampHookTimeout,
  createHooksEngine,
  defaultHooksLogPath,
  globalHooksConfigPath,
  loadHooksConfig,
  matchHookPattern,
  projectHooksConfigPath,
  saveHooksConfig,
  validateHooksConfig
} from "../src/hooks-engine.mjs";

function makeTempDir(t, prefix = "equaxis-hooks-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitForPidGone(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidRunning(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidRunning(pid);
}

test("constants, timeout clamping, matcher semantics, and validateHooksConfig reject invalid configs", () => {
  assert.deepEqual(HOOK_LIFECYCLE_EVENTS, [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "SessionShutdown"
  ]);
  assert.deepEqual(HOOK_FAILURE_POLICIES, ["block", "warn", "ignore"]);

  assert.equal(clampHookTimeout(undefined), 5000);
  assert.equal(clampHookTimeout(10), 500);
  assert.equal(clampHookTimeout(500), 500);
  assert.equal(clampHookTimeout(12345.9), 12345);
  assert.equal(clampHookTimeout(999999), 60000);

  assert.equal(matchHookPattern("*", "anything"), true);
  assert.equal(matchHookPattern("*", ""), true);
  assert.equal(matchHookPattern("bash", "bash"), true);
  assert.equal(matchHookPattern("bash", "bash2"), false);
  assert.equal(matchHookPattern("mcp__*", "mcp__github__create_issue"), true);
  assert.equal(matchHookPattern("mcp__*", "bash"), false);
  assert.equal(matchHookPattern("bash", ""), false);

  // 合法配置（含所有 5 大生命周期与超时夹紧）
  const valid = validateHooksConfig({
    version: 1,
    hooks: [
      {
        id: "session-init",
        name: "Session Init",
        event: "SessionStart",
        enabled: true,
        matcher: "*",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        timeoutMs: 120,
        onFailure: "ignore"
      },
      {
        id: "pre-bash-guard",
        name: "Pre Bash Guard",
        event: "PreToolUse",
        enabled: true,
        matcher: "bash",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        timeoutMs: 120000,
        onFailure: "block"
      }
    ]
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.valid, true);
  assert.equal(valid.errors.length, 0);
  assert.equal(valid.config.hooks[0].timeoutMs, 500);
  assert.equal(valid.config.hooks[1].timeoutMs, 60000);

  // 拦截非法根字段、未知规则字段、空命令、非法事件、非法策略、非法 matcher、重复 ID 等
  const badCases = [
    null,
    [],
    {},
    { version: 2, hooks: [] },
    { version: 1, unknownRoot: true, hooks: [] },
    { hooks: "not-array" },
    {
      hooks: [
        {
          id: "bad-shell",
          event: "PreToolUse",
          command: "node",
          shell: true
        }
      ]
    },
    {
      hooks: [
        {
          id: "empty-cmd",
          event: "PreToolUse",
          command: "   "
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-event",
          event: "UnknownEvent",
          command: "node"
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-policy",
          event: "PreToolUse",
          command: "node",
          onFailure: "panic"
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-matcher-mid",
          event: "PreToolUse",
          matcher: "foo*bar",
          command: "node"
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-matcher-suffix",
          event: "PreToolUse",
          matcher: "*bar",
          command: "node"
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-args",
          event: "PreToolUse",
          command: "node",
          args: "--help"
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-enabled",
          event: "PreToolUse",
          command: "node",
          enabled: "yes"
        }
      ]
    },
    {
      hooks: [
        {
          id: "bad-timeout",
          event: "PreToolUse",
          command: "node",
          timeoutMs: "5000"
        }
      ]
    },
    {
      hooks: [
        { id: "dup", event: "SessionStart", command: "node" },
        { id: "dup", event: "PostToolUse", command: "node" }
      ]
    },
    {
      hooks: [
        { id: "../escape", event: "SessionStart", command: "node" }
      ]
    }
  ];

  for (const bad of badCases) {
    const res = validateHooksConfig(bad);
    assert.equal(res.ok, false, `expected invalid config: ${JSON.stringify(bad)}`);
    assert.ok(res.errors.length > 0);
  }
});

test("loadHooksConfig & saveHooksConfig safely merge ~/.equaxis/hooks.json and .pi/hooks.json", (t) => {
  const root = makeTempDir(t, "equaxis-hooks-merge-");
  const homeDir = path.join(root, "home");
  const projectDir = path.join(root, "workspace");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  // 不存在时不报错且不产生磁盘副作用
  const empty = loadHooksConfig(projectDir, { homeDir });
  assert.deepEqual(empty.hooks, []);
  assert.equal(empty.sources.globalExists, false);
  assert.equal(empty.sources.projectExists, false);
  assert.equal(fs.existsSync(projectHooksConfigPath(projectDir)), false);

  // saveHooksConfig 拒绝非法配置且不写文件
  assert.throws(
    () => saveHooksConfig(projectDir, { version: 1, hooks: [{ id: "x", event: "PreToolUse", command: "" }] }),
    /Invalid hooks config/i
  );
  assert.equal(fs.existsSync(projectHooksConfigPath(projectDir)), false);

  saveHooksConfig(
    projectDir,
    {
      version: 1,
      hooks: [
        {
          id: "global-audit",
          name: "Global Audit",
          event: "PostToolUse",
          matcher: "*",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          timeoutMs: 1000,
          onFailure: "warn"
        },
        {
          id: "shared-guard",
          name: "Global Shared Guard",
          event: "PreToolUse",
          enabled: true,
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.exit(1)"],
          timeoutMs: 1000,
          onFailure: "block"
        }
      ]
    },
    { scope: "global", homeDir }
  );

  saveHooksConfig(
    projectDir,
    {
      version: 1,
      hooks: [
        {
          id: "shared-guard",
          name: "Project Override Shared Guard",
          event: "PreToolUse",
          enabled: false,
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          timeoutMs: 2500,
          onFailure: "warn"
        },
        {
          id: "project-shutdown",
          name: "Project Shutdown",
          event: "SessionShutdown",
          matcher: "*",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          timeoutMs: 1500,
          onFailure: "ignore"
        }
      ]
    },
    { scope: "project" }
  );

  assert.equal(fs.existsSync(globalHooksConfigPath(homeDir)), true);
  assert.equal(fs.existsSync(projectHooksConfigPath(projectDir)), true);

  const merged = loadHooksConfig(projectDir, { homeDir });
  assert.equal(merged.sources.globalExists, true);
  assert.equal(merged.sources.projectExists, true);
  assert.equal(merged.hooks.length, 3);
  assert.deepEqual(
    merged.hooks.map((h) => ({ id: h.id, name: h.name, enabled: h.enabled, scope: h.scope })),
    [
      { id: "global-audit", name: "Global Audit", enabled: true, scope: "global" },
      { id: "shared-guard", name: "Project Override Shared Guard", enabled: false, scope: "project" },
      { id: "project-shutdown", name: "Project Shutdown", enabled: true, scope: "project" }
    ]
  );
});

test("createHooksEngine runs all 5 lifecycle events with sanitized stdin/env, shell:false, and output truncation", async (t) => {
  const workspace = makeTempDir(t, "equaxis-hooks-exec-");
  const scriptPath = path.join(workspace, "inspect-hook.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      'let stdinData = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { stdinData += c; });',
      'process.stdin.on("end", () => {',
      "  const payload = JSON.parse(stdinData);",
      "  const out = {",
      "    event: payload.event,",
      "    hookId: payload.hook.id,",
      "    context: payload.context,",
      "    argv: process.argv.slice(2),",
      "    envMeta: {",
      "      event: process.env.EQUAXIS_HOOK_EVENT,",
      "      id: process.env.EQUAXIS_HOOK_ID,",
      "      name: process.env.EQUAXIS_HOOK_NAME,",
      "      tool: process.env.EQUAXIS_HOOK_TOOL_NAME",
      "    },",
      "    leakedSecrets: {",
      "      openai: process.env.OPENAI_API_KEY ?? null,",
      "      github: process.env.GITHUB_TOKEN ?? null,",
      "      aws: process.env.AWS_SECRET_ACCESS_KEY ?? null,",
      "      pwd: process.env.DB_PASSWORD ?? null,",
      "      bearerVal: process.env.BENIGN_VAR_WITH_TOKEN ?? null",
      "    }",
      "  };",
      "  process.stdout.write(JSON.stringify(out));",
      "});"
    ].join("\n"),
    "utf8"
  );

  const spamScriptPath = path.join(workspace, "spam-hook.mjs");
  fs.writeFileSync(
    spamScriptPath,
    [
      'process.stdout.write("A".repeat(4000));',
      'process.stderr.write("B".repeat(4000));'
    ].join("\n"),
    "utf8"
  );

  const hooks = HOOK_LIFECYCLE_EVENTS.map((event) => ({
    id: `hook-${event}`,
    name: `Hook ${event}`,
    event,
    enabled: true,
    matcher: event === "PreToolUse" || event === "PostToolUse" ? "mcp__*" : "*",
    command: process.execPath,
    args: [scriptPath, "--arg", "safe && echo NOT_INJECTED"],
    timeoutMs: 5000,
    onFailure: "warn"
  }));
  hooks.push({
    id: "hook-spam",
    name: "Spam Truncate Hook",
    event: "PostToolUse",
    enabled: true,
    matcher: "mcp__github__create_issue",
    command: process.execPath,
    args: [spamScriptPath],
    timeoutMs: 5000,
    onFailure: "warn"
  });
  hooks.push({
    id: "hook-disabled",
    name: "Disabled Hook",
    event: "SessionStart",
    enabled: false,
    matcher: "*",
    command: process.execPath,
    args: ["-e", "process.exit(1)"],
    timeoutMs: 5000,
    onFailure: "block"
  });

  const engine = createHooksEngine({
    cwd: workspace,
    config: { version: 1, hooks },
    maxOutputBytes: 512,
    env: {
      ...process.env,
      OPENAI_API_KEY: "sk-proj-supersecret1234567890",
      GITHUB_TOKEN: "ghp_supersecret1234567890",
      AWS_SECRET_ACCESS_KEY: "AKIAIOSFODNN7EXAMPLE",
      DB_PASSWORD: "top-secret-password",
      BENIGN_VAR_WITH_TOKEN: "Bearer sk-ant-1234567890abcdef"
    },
    envAllowlist: ["OPENAI_API_KEY", "BENIGN_VAR_WITH_TOKEN"]
  });

  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "SessionShutdown"]) {
    const res = await engine.runEvent(event, {
      sessionId: "sess-1",
      toolName: "mcp__github__create_issue",
      apiKey: "sk-ant-inline-123456789012",
      authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      prompt: "deploy with token=supersecret12345"
    });
    assert.equal(res.blocked, false);
    assert.equal(res.results.length, 1);
    const parsed = JSON.parse(res.results[0].stdout);
    assert.equal(parsed.event, event);
    assert.equal(parsed.hookId, `hook-${event}`);
    assert.deepEqual(parsed.argv, ["--arg", "safe && echo NOT_INJECTED"]);
    assert.equal(parsed.envMeta.event, event);
    assert.equal(parsed.envMeta.id, `hook-${event}`);
    assert.equal(parsed.context.apiKey, "[REDACTED]");
    assert.equal(parsed.context.authorization, "[REDACTED]");
    assert.equal(parsed.context.prompt.includes("supersecret12345"), false);
    assert.deepEqual(parsed.leakedSecrets, {
      openai: null,
      github: null,
      aws: null,
      pwd: null,
      bearerVal: null
    });
  }

  // PostToolUse 同时命中前缀 mcp__* 与精确 mcp__github__create_issue（触发输出截断）
  const postRes = await engine.runEvent("PostToolUse", { toolName: "mcp__github__create_issue" });
  assert.equal(postRes.blocked, false);
  assert.equal(postRes.results.length, 2);
  assert.equal(postRes.results[1].ruleId, "hook-spam");
  assert.equal(postRes.results[1].stdoutTruncated, true);
  assert.equal(postRes.results[1].stderrTruncated, true);
  assert.equal(Buffer.byteLength(postRes.results[1].stdout, "utf8"), 512);
  assert.equal(Buffer.byteLength(postRes.results[1].stderr, "utf8"), 512);
});

test("PreToolUse non-zero exit with onFailure=block short-circuits and returns blocked:true", async (t) => {
  const workspace = makeTempDir(t, "equaxis-hooks-block-");
  const markerFile = path.join(workspace, "should-not-run.txt");

  const engine = createHooksEngine({
    cwd: workspace,
    config: {
      version: 1,
      hooks: [
        {
          id: "warn-first",
          name: "Warn First",
          event: "PreToolUse",
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.stderr.write('soft warning'); process.exit(2);"],
          timeoutMs: 5000,
          onFailure: "warn"
        },
        {
          id: "block-second",
          name: "Block Second",
          event: "PreToolUse",
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.stderr.write('policy violation'); process.exit(3);"],
          timeoutMs: 5000,
          onFailure: "block"
        },
        {
          id: "after-block",
          name: "Must Not Execute",
          event: "PreToolUse",
          matcher: "*",
          command: process.execPath,
          args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')`],
          timeoutMs: 5000,
          onFailure: "ignore"
        }
      ]
    }
  });

  const outcome = await engine.runEvent("PreToolUse", { toolName: "bash" });
  assert.equal(outcome.blocked, true);
  assert.match(outcome.reason, /Block Second/);
  assert.match(outcome.reason, /policy violation/);
  assert.equal(outcome.results.length, 2);
  assert.equal(outcome.results[0].status, "warn");
  assert.equal(outcome.results[0].blocked, false);
  assert.equal(outcome.results[1].status, "blocked");
  assert.equal(outcome.results[1].blocked, true);
  assert.equal(outcome.results[1].exitCode, 3);
  assert.equal(fs.existsSync(markerFile), false);
});

test("timeout kills real child and grandchild process tree via killProcessTree and blocks when PreToolUse+block", async (t) => {
  const workspace = makeTempDir(t, "equaxis-hooks-timeout-");
  const pidsFile = path.join(workspace, "pids.json");
  const sleeperScript = path.join(workspace, "spawn-grandchild.mjs");
  fs.writeFileSync(
    sleeperScript,
    [
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      `const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });`,
      `fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
      "setTimeout(() => {}, 30000);"
    ].join("\n"),
    "utf8"
  );

  const engine = createHooksEngine({
    cwd: workspace,
    config: {
      version: 1,
      hooks: [
        {
          id: "slow-pretool",
          name: "Slow PreTool Hook",
          event: "PreToolUse",
          matcher: "write",
          command: process.execPath,
          args: [sleeperScript],
          timeoutMs: 500,
          onFailure: "block"
        }
      ]
    }
  });

  const outcome = await engine.runEvent("PreToolUse", { toolName: "write" });
  assert.equal(outcome.blocked, true);
  assert.equal(outcome.results.length, 1);
  assert.equal(outcome.results[0].timedOut, true);
  assert.equal(outcome.results[0].status, "timeout");
  assert.equal(outcome.results[0].blocked, true);
  assert.match(outcome.reason, /timed out/i);

  assert.equal(fs.existsSync(pidsFile), true);
  const { parentPid, childPid } = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
  assert.equal(await waitForPidGone(parentPid, 5000), true, `parent pid ${parentPid} should be killed`);
  assert.equal(await waitForPidGone(childPid, 5000), true, `grandchild pid ${childPid} should be killed`);
});

test("bounded ring-buffer logs enforce cap (default 200 & custom cap) and persist to .pi/runtime/hooks-log.jsonl", async (t) => {
  const workspace = makeTempDir(t, "equaxis-hooks-log-");

  // 1. 真实子进程落盘至默认 .pi/runtime/hooks-log.jsonl + 自定义环形上限 3
  const diskEngine = createHooksEngine({
    cwd: workspace,
    maxLogEntries: 3,
    persistLog: true,
    config: {
      version: 1,
      hooks: [
        {
          id: "echo-hook",
          name: "Echo Hook",
          event: "PostToolUse",
          matcher: "*",
          command: process.execPath,
          args: ["-e", "process.stdout.write('ok')"],
          timeoutMs: 5000,
          onFailure: "ignore"
        }
      ]
    }
  });

  for (let i = 1; i <= 5; i += 1) {
    await diskEngine.runEvent("PostToolUse", { toolName: `tool_${i}` });
  }
  const ring = diskEngine.getLogs();
  assert.equal(ring.length, 3);
  assert.deepEqual(
    ring.map((entry) => entry.target),
    ["tool_3", "tool_4", "tool_5"]
  );

  const expectedLogPath = defaultHooksLogPath(workspace);
  assert.equal(fs.existsSync(expectedLogPath), true);
  const lines = fs
    .readFileSync(expectedLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 5);
  assert.equal(lines[0].target, "tool_1");
  assert.equal(lines[4].target, "tool_5");

  // 2. 验证默认环形日志上限 200 条裁剪（使用轻量模拟 spawn 快速执行 205 次）
  const mockSpawn = () => {
    const proc = new EventEmitter();
    proc.pid = 99999;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    queueMicrotask(() => {
      proc.stdout.end("done");
      proc.stderr.end();
      proc.emit("close", 0, null);
    });
    return proc;
  };

  const defaultCapEngine = createHooksEngine({
    cwd: workspace,
    spawnImpl: mockSpawn,
    config: {
      version: 1,
      hooks: [
        {
          id: "fast-hook",
          name: "Fast Hook",
          event: "UserPromptSubmit",
          matcher: "*",
          command: "mock-node",
          args: [],
          timeoutMs: 1000,
          onFailure: "warn"
        }
      ]
    }
  });
  assert.equal(defaultCapEngine.maxLogEntries, DEFAULT_HOOK_MAX_LOG_ENTRIES);
  assert.equal(defaultCapEngine.maxLogEntries, 200);

  for (let i = 1; i <= 205; i += 1) {
    await defaultCapEngine.runEvent("UserPromptSubmit", { target: `prompt-${i}` });
  }
  const defaultLogs = defaultCapEngine.getLogs();
  assert.equal(defaultLogs.length, 200);
  assert.equal(defaultLogs[0].target, "prompt-6");
  assert.equal(defaultLogs[199].target, "prompt-205");
});

test("executeSingleHook supports AbortSignal (pre-aborted & mid-flight tree kill) and tracks child via trackProcessTree", async (t) => {
  const workspace = makeTempDir(t, "equaxis-hooks-abort-");
  const pidsFile = path.join(workspace, "abort-pids.json");
  const sleeperScript = path.join(workspace, "abort-grandchild.mjs");
  fs.writeFileSync(
    sleeperScript,
    [
      'import { spawn } from "node:child_process";',
      'import fs from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });',
      `fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
      "setTimeout(() => {}, 30000);"
    ].join("\n"),
    "utf8"
  );

  // 1) 已中止的 AbortSignal 在派生前拦截（零子进程）并对 PreToolUse+block 按 fail-closed 阻断
  let spawnCount = 0;
  const preAbortedEngine = createHooksEngine({
    cwd: workspace,
    spawnImpl: () => {
      spawnCount += 1;
      throw new Error("must not spawn when already aborted");
    },
    config: {
      version: 1,
      hooks: [
        {
          id: "pre-abort-block",
          name: "Pre Abort Block",
          event: "PreToolUse",
          matcher: "bash",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          timeoutMs: 10_000,
          onFailure: "block"
        }
      ]
    }
  });
  const preAc = new AbortController();
  preAc.abort("user clicked stop");
  const preRes = await preAbortedEngine.runEvent("PreToolUse", { toolName: "bash" }, { signal: preAc.signal });
  assert.equal(spawnCount, 0);
  assert.equal(preRes.blocked, true);
  assert.equal(preRes.aborted, true);
  assert.equal(preRes.results[0].aborted, true);
  assert.match(preRes.reason, /aborted/i);

  // 2) 运行中触发 AbortSignal：验证子进程已在 process-tree 登记、立刻强杀进程树且退出后注销
  const liveEngine = createHooksEngine({
    cwd: workspace,
    config: {
      version: 1,
      hooks: [
        {
          id: "mid-abort-hook",
          name: "Mid Abort Hook",
          event: "PreToolUse",
          matcher: "write",
          command: process.execPath,
          args: [sleeperScript],
          timeoutMs: 30_000,
          onFailure: "block"
        }
      ]
    }
  });

  const liveAc = new AbortController();
  const startedAt = Date.now();
  const runPromise = liveEngine.runEvent("PreToolUse", { toolName: "write" }, { signal: liveAc.signal });

  // 等真实子进程写完 pids.json，检查其已登记在 registeredChildren()
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(pidsFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(fs.existsSync(pidsFile), true);
  const { parentPid, childPid } = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
  assert.ok(
    registeredChildren().some((c) => c.pid === parentPid && c.label === "hook:mid-abort-hook"),
    "running hook process must be tracked via trackProcessTree: true"
  );

  liveAc.abort("stop requested");
  const liveRes = await runPromise;
  assert.ok(Date.now() - startedAt < 5000, "mid-flight abort must resolve promptly without waiting for 30s timeout");
  assert.equal(liveRes.blocked, true);
  assert.equal(liveRes.aborted, true);
  assert.equal(liveRes.results[0].aborted, true);
  assert.equal(liveRes.results[0].timedOut, false);
  assert.equal(await waitForPidGone(parentPid, 5000), true);
  assert.equal(await waitForPidGone(childPid, 5000), true);
  assert.equal(
    registeredChildren().some((c) => c.pid === parentPid),
    false,
    "hook PID must be unregistered after exit"
  );
});
