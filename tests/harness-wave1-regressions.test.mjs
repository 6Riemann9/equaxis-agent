import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { StaleEditGuard } from "#sandbox/workspace-guard";
import { checkExtensionContracts, extensionPaths } from "../src/extension-compat.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import {
  checkRepeatedCallLimit,
  computeCallSignature,
  createLoopGuardState,
  resetLoopGuardTurn,
  validateStaleEditAfterPolicy
} from "../src/harness/loop-guard.mjs";
import { RISK } from "../src/policy.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("P0-7 & P1-6: contracts.json orders sandbox before reliability and context-hygiene before task-todos", () => {
  const report = checkExtensionContracts({ projectRoot: repoRoot });
  assert.equal(report.ok, true, report.errors.map((e) => e.message).join("; "));

  const ids = report.manifest.extensions.map((ext) => ext.id);
  const sandboxIdx = ids.indexOf("sandbox");
  const reliabilityIdx = ids.indexOf("reliability");
  const hygieneIdx = ids.indexOf("context-hygiene");
  const todosIdx = ids.indexOf("task-todos");

  assert.ok(sandboxIdx >= 0 && reliabilityIdx >= 0 && hygieneIdx >= 0 && todosIdx >= 0);
  assert.ok(sandboxIdx < reliabilityIdx, `sandbox (${sandboxIdx}) must run before reliability (${reliabilityIdx})`);
  assert.ok(hygieneIdx < todosIdx, `context-hygiene (${hygieneIdx}) must run before task-todos (${todosIdx})`);

  const resolved = extensionPaths(repoRoot, report.manifest).map((p) => path.basename(p));
  assert.ok(resolved.indexOf("sandbox.ts") < resolved.indexOf("reliability-harness.ts"));
  assert.ok(resolved.indexOf("context-hygiene.ts") < resolved.indexOf("task-todos.ts"));
});

test("P1-19: loop-guard canonicalizes JSON keys, relaxes polling tools, scopes repairKey by file path, and validates multi_edit in O(N) across roots", (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-loop-p119-"));
  const extA = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-loop-ext-a-"));
  const extB = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-loop-ext-b-"));
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(extA, { recursive: true, force: true });
    fs.rmSync(extB, { recursive: true, force: true });
  });

  // 1) 规范化 JSON key 顺序生成重复签名防绕过
  const sig1 = computeCallSignature("bash", { command: "ls", meta: { b: 2, a: 1 } });
  const sig2 = computeCallSignature("bash", { meta: { a: 1, b: 2 }, command: "ls" });
  assert.equal(sig1, sig2);

  const loopState = createLoopGuardState();
  const r1 = checkRepeatedCallLimit(loopState, {
    toolName: "bash",
    input: { command: "echo hi", env: { y: "2", x: "1" } },
    maxRepeatedCalls: 2,
    mode: "enforce"
  });
  const r2 = checkRepeatedCallLimit(loopState, {
    toolName: "bash",
    input: { env: { x: "1", y: "2" }, command: "echo hi" },
    maxRepeatedCalls: 2,
    mode: "enforce"
  });
  assert.equal(r1.stopped, false);
  assert.equal(r2.stopped, true);

  // 2) 合法轮询工具在 maxRepeatedCalls=3 时不得误杀
  for (const pollTool of ["subagent_check", "subagent_wait", "swarm_wait", "read_board"]) {
    const pollState = createLoopGuardState();
    for (let i = 0; i < 8; i += 1) {
      const check = checkRepeatedCallLimit(pollState, {
        toolName: pollTool,
        input: { id: "job-1", since: 0 },
        maxRepeatedCalls: 3,
        mode: "enforce"
      });
      assert.equal(check.stopped, false, `${pollTool} poll #${i + 1} must not be falsely blocked`);
    }
  }

  // 3) repairKey 纳入规范化文件路径，防止 A 文件 STALE_EDIT 耗尽 B 文件修复次数
  const fileA = path.join(ws, "a.ts");
  const fileB = path.join(ws, "b.ts");
  fs.writeFileSync(fileA, "v1\n", "utf8");
  fs.writeFileSync(fileB, "v1\n", "utf8");
  const guard = new StaleEditGuard();
  guard.recordRead("a.ts", ws);
  guard.recordRead("b.ts", ws);
  fs.writeFileSync(fileA, "v2\n", "utf8");
  fs.writeFileSync(fileB, "v2\n", "utf8");

  const repairState = createLoopGuardState({ staleEdit: guard });
  const a1 = validateStaleEditAfterPolicy(repairState, {
    toolName: "edit",
    input: { path: "a.ts" },
    cwd: ws,
    config: {},
    classification: { risk: RISK.MEDIUM, approval: false },
    desktopMode: null,
    maxRepairAttemptsPerError: 1
  });
  const a2 = validateStaleEditAfterPolicy(repairState, {
    toolName: "edit",
    input: { path: "./a.ts" },
    cwd: ws,
    config: {},
    classification: { risk: RISK.MEDIUM, approval: false },
    desktopMode: null,
    maxRepairAttemptsPerError: 1
  });
  const b1 = validateStaleEditAfterPolicy(repairState, {
    toolName: "edit",
    input: { path: "b.ts" },
    cwd: ws,
    config: {},
    classification: { risk: RISK.MEDIUM, approval: false },
    desktopMode: null,
    maxRepairAttemptsPerError: 1
  });
  assert.equal(a1.repair.allowed, true);
  assert.equal(a2.repair.allowed, false, "same normalized file should hit repair limit");
  assert.equal(b1.repair.allowed, true, "different file must have independent repair budget");
  assert.equal(b1.feedback.field, "path", "feedback.field must remain clean");

  // turn_start 复位 repairAttempts 但保留跨步 consecutiveCalls
  repairState.consecutiveCalls = { signature: "bash:abc", count: 2 };
  resetLoopGuardTurn(repairState, { preserveConsecutiveCalls: true });
  assert.equal(repairState.repairAttempts.size, 0);
  assert.equal(repairState.consecutiveCalls.count, 2);

  // 4) validateStaleEditAfterPolicy 单次 O(N) 校验 + 跨外部根 multi_edit 不误拒
  const extFileA = path.join(extA, "one.ts");
  const extFileB = path.join(extB, "two.ts");
  fs.writeFileSync(extFileA, "export const a = 1;\n", "utf8");
  fs.writeFileSync(extFileB, "export const b = 2;\n", "utf8");
  let validateCalls = 0;
  const realGuard = new StaleEditGuard();
  const countingGuard = {
    validateBeforeEdit(toolName, input, opts) {
      validateCalls += 1;
      return realGuard.validateBeforeEdit(toolName, input, opts);
    }
  };
  const multiState = createLoopGuardState({ staleEdit: countingGuard });
  const multiPromptCheck = validateStaleEditAfterPolicy(multiState, {
    toolName: "multi_edit",
    input: {
      files: [
        { path: extFileA, edits: [{ oldText: "1", newText: "10" }] },
        { path: extFileB, edits: [{ oldText: "2", newText: "20" }] }
      ]
    },
    cwd: ws,
    config: { approval: { externalEditPolicy: "prompt", externalEditRoots: [] } },
    classification: { risk: RISK.HIGH, approval: true },
    desktopMode: null,
    maxRepairAttemptsPerError: 2
  });
  assert.equal(multiPromptCheck.ok, true, "cross-root multi_edit awaiting approval must not be falsely rejected");
  assert.equal(validateCalls, 1, "validateBeforeEdit must be called once (O(N)), not once per file (O(N^2))");

  // externalEditPolicy=auto 且仅授权 extA 时，触及未授权 extB 仍应抛出路径拒绝
  assert.throws(() =>
    validateStaleEditAfterPolicy(multiState, {
      toolName: "multi_edit",
      input: {
        files: [
          { path: extFileA, edits: [{ oldText: "1", newText: "10" }] },
          { path: extFileB, edits: [{ oldText: "2", newText: "20" }] }
        ]
      },
      cwd: ws,
      config: { approval: { externalEditPolicy: "auto", externalEditRoots: [extA] } },
      classification: { risk: RISK.MEDIUM, approval: false },
      desktopMode: null,
      maxRepairAttemptsPerError: 2
    })
  );
});

test("P1-17 & P1-19: reliability-harness recovers phase on approval transport error and resets per-turn repairAttempts on turn_start", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-harness-w1-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
    fs.rmSync(ws, { recursive: true, force: true });
  });

  process.chdir(ws);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};
  const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  const sessionStart = harness.handlers.get("session_start")[0];
  const turnStart = harness.handlers.get("turn_start")[0];
  const toolCall = harness.handlers.get("tool_call")[0];
  const statusCmd = harness.commands.get("equaxis").handler;

  const notices = [];
  const ctx = {
    cwd: ws,
    hasUI: true,
    sessionManager: { getSessionId: () => "w1-harness-sess", getBranch: () => [] },
    ui: {
      notify: (msg) => notices.push(msg),
      setStatus: () => {},
      select: async () => {
        throw new Error("rpc transport closed");
      }
    }
  };

  await sessionStart({ reason: "startup" }, ctx);
  await turnStart({ turnIndex: 1 }, ctx);

  // 审批弹窗抛出传输异常时，tool_call 必须安全拦截且 phase 绝不卡死在 awaiting_approval
  const res = await toolCall(
    { toolCallId: "tc-err-1", toolName: "bash", input: { command: "rm -rf /tmp/x" } },
    ctx
  );
  assert.equal(res?.block, true);
  assert.match(res.reason, /rpc transport closed|cancelled/i);
  await statusCmd("", ctx);
  assert.doesNotMatch(notices.at(-1), /phase=awaiting_approval/);

  // 同一轮连续失败触发 REPAIR_EXHAUSTED 后，新 turn_start 必须重置 repairAttempts
  const v1 = await toolCall({ toolCallId: "v-1", toolName: "write", input: {} }, ctx);
  const v2 = await toolCall({ toolCallId: "v-2", toolName: "write", input: {} }, ctx);
  const v3 = await toolCall({ toolCallId: "v-3", toolName: "write", input: {} }, ctx);
  assert.match(v1.reason, /INVALID_ARGUMENT/);
  assert.match(v2.reason, /INVALID_ARGUMENT/);
  assert.match(v3.reason, /REPAIR_EXHAUSTED/);

  await turnStart({ turnIndex: 2 }, ctx);
  const vNextTurn = await toolCall({ toolCallId: "v-4", toolName: "write", input: {} }, ctx);
  assert.match(vNextTurn.reason, /INVALID_ARGUMENT/, "turn_start must reset per-turn repairAttempts");

  for (const h of harness.handlers.get("session_shutdown") ?? []) await h({}, ctx);
});
