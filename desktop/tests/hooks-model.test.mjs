import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hooks-model-test-"));

let modelPromise = null;
async function loadHooksModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      const entry = path.join(desktopRoot, "src", "renderer", "lib", "hooks-model.ts");
      await build({
        entryPoints: [entry],
        outdir: tmpOutDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });
      const outFile = path.join(tmpOutDir, "hooks-model.mjs");
      return await import(pathToFileURL(outFile).href);
    })();
  }
  return await modelPromise;
}

after(() => {
  try {
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译产物失败时静默忽略
  }
});

test("hooks-model exports lifecycle constants, timeout clamping, matcher & Windows-safe args parsing", async () => {
  const m = await loadHooksModel();

  assert.deepEqual(m.HOOK_LIFECYCLE_EVENTS, [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "SessionShutdown"
  ]);
  assert.deepEqual(m.HOOK_FAILURE_POLICIES, ["block", "warn", "ignore"]);

  assert.equal(m.clampHookTimeout(undefined), 5000);
  assert.equal(m.clampHookTimeout(100), 500);
  assert.equal(m.clampHookTimeout(90000), 60000);
  assert.equal(m.clampHookTimeout(3200), 3200);

  assert.equal(m.isValidHookMatcher("*"), true);
  assert.equal(m.isValidHookMatcher("bash"), true);
  assert.equal(m.isValidHookMatcher("mcp__*"), true);
  assert.equal(m.isValidHookMatcher("*bash"), false);
  assert.equal(m.isValidHookMatcher("a*b"), false);
  assert.equal(m.isValidHookMatcher(""), false);

  assert.equal(m.matchHookPattern("mcp__*", "mcp__github__list_issues"), true);
  assert.equal(m.matchHookPattern("bash", "bash"), true);
  assert.equal(m.matchHookPattern("bash", "write"), false);

  // 保留 Windows 反斜杠路径并支持引号与 JSON 数组
  const winArgs = m.parseArgsText('C:\\work\\scripts\\guard.mjs --msg "hello world"');
  assert.equal(winArgs.ok, true);
  assert.deepEqual(winArgs.args, ["C:\\work\\scripts\\guard.mjs", "--msg", "hello world"]);

  const jsonArgs = m.parseArgsText('["-e", "console.log(1)"]');
  assert.equal(jsonArgs.ok, true);
  assert.deepEqual(jsonArgs.args, ["-e", "console.log(1)"]);

  assert.equal(m.parseArgsText('"unclosed quote').ok, false);
  assert.equal(m.parseArgsText("bad\0arg").ok, false);
  assert.equal(
    m.formatArgsText(["scripts/check.mjs", "two words"]),
    'scripts/check.mjs "two words"'
  );
});

test("hooks-model CRUD operations: create, update, toggle, reorder, delete, group and filter", async () => {
  const m = await loadHooksModel();

  let rules = [];

  // 空命令拦截
  const badCreate = m.createHookRule(rules, {
    name: "Invalid Empty Command",
    event: "PreToolUse",
    enabled: true,
    matcher: "bash",
    command: "   ",
    argsText: "",
    timeoutMs: 3000,
    onFailure: "block"
  });
  assert.equal(badCreate.ok, false);
  assert.ok(badCreate.fieldErrors.command);

  // 创建 2 条不同生命周期规则（自动生成唯一 ID + 超时夹紧）
  const r1 = m.createHookRule(rules, {
    name: "Bash Guard",
    event: "PreToolUse",
    enabled: true,
    matcher: "bash",
    command: "node",
    argsText: ".pi/hooks/bash-guard.mjs --strict",
    timeoutMs: 50,
    onFailure: "block"
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.rule.id, "bash-guard");
  assert.equal(r1.rule.timeoutMs, 500);
  assert.deepEqual(r1.rule.args, [".pi/hooks/bash-guard.mjs", "--strict"]);
  rules = r1.rules;

  const r2 = m.createHookRule(rules, {
    id: "session-init",
    name: "Session Preflight",
    event: "SessionStart",
    enabled: true,
    matcher: "*",
    command: "node",
    argsText: ".pi/hooks/preflight.mjs",
    timeoutMs: 120000,
    onFailure: "warn"
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.rule.timeoutMs, 60000);
  rules = r2.rules;

  // 重复 ID 拦截
  const dup = m.createHookRule(rules, {
    id: "bash-guard",
    name: "Duplicate",
    event: "PostToolUse",
    enabled: true,
    matcher: "*",
    command: "node",
    argsText: "",
    timeoutMs: 1000,
    onFailure: "ignore"
  });
  assert.equal(dup.ok, false);
  assert.ok(dup.fieldErrors.id);

  // 分组与计数
  const grouped = m.groupHooksByLifecycle(rules);
  assert.equal(grouped.PreToolUse.length, 1);
  assert.equal(grouped.SessionStart.length, 1);
  assert.equal(grouped.UserPromptSubmit.length, 0);
  assert.equal(grouped.PostToolUse.length, 0);
  assert.equal(grouped.SessionShutdown.length, 0);

  const counts = m.countHooksByLifecycle(rules);
  assert.equal(counts.all, 2);
  assert.equal(counts.PreToolUse, 1);
  assert.equal(counts.SessionStart, 1);

  // 更新规则
  const updated = m.updateHookRule(rules, "bash-guard", {
    matcher: "mcp__*",
    timeoutMs: 4200,
    onFailure: "warn"
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.rule.matcher, "mcp__*");
  assert.equal(updated.rule.timeoutMs, 4200);
  assert.equal(updated.rule.onFailure, "warn");
  rules = updated.rules;

  // 启停与过滤
  rules = m.toggleHookRule(rules, "bash-guard", false);
  assert.equal(rules[0].enabled, false);
  assert.equal(m.filterHooks(rules, { enabledOnly: true }).length, 1);
  assert.equal(m.filterHooks(rules, { event: "PreToolUse" }).length, 1);
  assert.equal(m.filterHooks(rules, { query: "preflight" }).length, 1);

  // 排序与删除
  rules = m.reorderHookRule(rules, "session-init", "up");
  assert.deepEqual(
    rules.map((r) => r.id),
    ["session-init", "bash-guard"]
  );
  rules = m.deleteHookRule(rules, "bash-guard");
  assert.deepEqual(
    rules.map((r) => r.id),
    ["session-init"]
  );
});

test("hooks-model JSON import/export serialization & strict schema validation", async () => {
  const m = await loadHooksModel();

  const sampleRules = [
    {
      id: "pre-write",
      name: "Pre Write Guard",
      event: "PreToolUse",
      enabled: true,
      matcher: "write",
      command: "node",
      args: [".pi/hooks/check-write.mjs"],
      timeoutMs: 2500,
      onFailure: "block",
      description: "Guard writes",
      scope: "project"
    }
  ];

  const serialized = m.serializeHooksConfig(sampleRules, true);
  const parsedDoc = JSON.parse(serialized);
  assert.equal(parsedDoc.version, 1);
  assert.equal(parsedDoc.hooks[0].scope, undefined);

  const imported = m.parseAndValidateHooksConfigJson(serialized, "en");
  assert.equal(imported.ok, true);
  assert.equal(imported.hooks.length, 1);
  assert.equal(imported.hooks[0].id, "pre-write");
  assert.equal(imported.hooks[0].onFailure, "block");

  // 校验未知字段、非字符串字段、非法事件与超时夹紧
  const invalidPayloads = [
    "",
    "{broken json",
    "[]",
    JSON.stringify({ version: 2, hooks: [] }),
    JSON.stringify({ version: 1, extraRoot: 1, hooks: [] }),
    JSON.stringify({
      version: 1,
      hooks: [{ id: "h1", event: "PreToolUse", command: "node", shell: true }]
    }),
    JSON.stringify({
      version: 1,
      hooks: [{ id: "h1", event: "BadEvent", command: "node" }]
    }),
    JSON.stringify({
      version: 1,
      hooks: [{ id: "h1", event: "PreToolUse", command: "node", matcher: 123 }]
    }),
    JSON.stringify({
      version: 1,
      hooks: [
        { id: "dup", event: "SessionStart", command: "node" },
        { id: "dup", event: "SessionShutdown", command: "node" }
      ]
    })
  ];

  for (const raw of invalidPayloads) {
    const res = m.parseAndValidateHooksConfigJson(raw, "zh");
    assert.equal(res.ok, false, `expected invalid JSON payload: ${raw}`);
    assert.ok(res.errors.length > 0);
  }
});

test("hooks-model log timeline filtering and summary counts", async () => {
  const m = await loadHooksModel();
  const logs = [
    {
      runId: "r1",
      timestamp: "2026-12-04T10:00:00.000Z",
      event: "SessionStart",
      ruleId: "init",
      ruleName: "Init",
      matcher: "*",
      onFailure: "warn",
      ok: true,
      status: "ok",
      exitCode: 0,
      timedOut: false,
      blocked: false,
      durationMs: 12
    },
    {
      runId: "r2",
      timestamp: "2026-12-04T10:00:05.000Z",
      event: "PreToolUse",
      ruleId: "guard",
      ruleName: "Bash Guard",
      matcher: "bash",
      onFailure: "block",
      target: "bash",
      ok: false,
      status: "blocked",
      exitCode: 3,
      timedOut: false,
      blocked: true,
      durationMs: 45,
      reason: "Blocked dangerous command"
    },
    {
      runId: "r3",
      timestamp: "2026-12-04T10:00:10.000Z",
      event: "PreToolUse",
      ruleId: "slow",
      ruleName: "Slow Check",
      matcher: "write",
      onFailure: "block",
      target: "write",
      ok: false,
      status: "timeout",
      exitCode: null,
      timedOut: true,
      blocked: true,
      durationMs: 500,
      reason: "Timed out"
    }
  ];

  const summary = m.summarizeHookLogs(logs);
  assert.deepEqual(summary, {
    total: 3,
    ok: 1,
    blocked: 1,
    warn: 0,
    error: 0,
    timeout: 1
  });

  assert.equal(m.filterHookLogs(logs, { event: "PreToolUse" }).length, 2);
  assert.equal(m.filterHookLogs(logs, { status: "timeout" }).length, 1);
  assert.equal(m.filterHookLogs(logs, { query: "dangerous" }).length, 1);
});

test("hooks-model 过滤视图上下移仅交换可见邻项，saveDesktopHooksConfig 支持 clearLogs 清空后端日志", async (t) => {
  const m = await loadHooksModel();
  const baseRule = {
    enabled: true,
    matcher: "*",
    command: "node",
    args: ["check.mjs"],
    timeoutMs: 5000,
    onFailure: "warn"
  };
  const rules = [
    { ...baseRule, id: "a", name: "Rule A", event: "PostToolUse" },
    { ...baseRule, id: "b", name: "Rule B (Hidden)", event: "PreToolUse" },
    { ...baseRule, id: "c", name: "Rule C", event: "PostToolUse" }
  ];
  const visibleIds = ["a", "c"];
  const movedDown = m.reorderHookRule(rules, "a", "down", visibleIds);
  assert.deepEqual(
    movedDown.map((r) => r.id),
    ["c", "b", "a"]
  );
  const movedUp = m.reorderHookRule(movedDown, "a", "up", ["c", "a"]);
  assert.deepEqual(
    movedUp.map((r) => r.id),
    ["a", "b", "c"]
  );

  const { saveDesktopHooksConfig } = await (await import("./load-main.mjs")).loadMainModule("desktop-settings");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hooks-clear-logs-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const globalHooksFile = path.join(tempDir, "hooks.json");
  const logFile = path.join(tempDir, "hooks-log.jsonl");
  fs.writeFileSync(
    logFile,
    JSON.stringify({ runId: "1", timestamp: new Date().toISOString(), event: "PreToolUse", ruleId: "a", ruleName: "A", ok: true, status: "ok", durationMs: 1 }) + "\n",
    "utf8"
  );
  const cleared = saveDesktopHooksConfig(tempDir, [], {
    scope: "global",
    globalHooksFile,
    logFile,
    clearLogs: true
  });
  assert.equal(cleared.logs.length, 0);
});
