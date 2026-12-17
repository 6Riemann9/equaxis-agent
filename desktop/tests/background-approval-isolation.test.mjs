import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readApprovalDecision, writeApprovalRequest } from "../../src/approval-queue.mjs";
import { build } from "esbuild";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-bg-apr-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

test("background file approvals require a workspace, reject stale session targets and preserve settled decisions", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bg-approvals-"));
  const cwd = path.join(root, "project");
  const other = path.join(root, "other");
  for (const dir of [cwd, other]) fs.mkdirSync(dir);
  const runtime = new DesktopRuntime({
    defaultCwd: cwd, repoRoot, piAgentHomeDir: root, settingsFile: path.join(root, "settings.json"),
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const traceDir = ".equaxis/runtime";
  const approvalId = "test-pending";
  const request = { requestId: approvalId, toolCallId: "call", toolName: "write", risk: "medium" };
  for (const dir of [cwd, other]) writeApprovalRequest(dir, traceDir, request);
  const resolve = args => runtime.invokeRpc("backgroundApprovalResolve", {
    approvalId, decision: "approve", ...args
  });
  const read = dir => readApprovalDecision(dir, traceDir, approvalId);
  assert.equal((await resolve({})).ok, false);
  assert.equal((await resolve({ cwd, sessionId: "stale-session" })).ok, false);
  const foreground = args => runtime.invokeRpc("approvalsResolve", { cwd, id: approvalId, decision: "approve", ...args });
  assert.equal((await foreground({ sessionId: "stale-session" })).ok, false);
  const approvals = await runtime.invokeRpc("approvalsList", { cwd });
  assert.equal(approvals.find(item => item.id === approvalId)?.cwd, cwd);
  await assert.rejects(resolve({ cwd: other }), /Unauthorized workspace/);
  assert.equal(read(cwd), null);
  const snapshot = await runtime.invokeRpc("backgroundTasksSnapshot", { cwd });
  assert.equal(snapshot.pendingApprovals.find(item => item.id === approvalId)?.toolCallId, "call");
  assert.equal((await resolve({ cwd, decision: "deny" })).source, "queue");
  assert.equal((await resolve({ cwd })).ok, false);
  assert.equal((await foreground({})).ok, false);
  assert.equal(read(cwd)?.decision, "deny");
  assert.equal(read(other), null);
  const duplicateId = "simultaneous";
  writeApprovalRequest(cwd, traceDir, { ...request, requestId: duplicateId });
  const contested = await Promise.all([
    foreground({ id: duplicateId, decision: "deny" }),
    resolve({ cwd, approvalId: duplicateId })
  ]);
  assert.equal(contested.filter(row => row.ok).length, 1);
  const winner = readApprovalDecision(cwd, traceDir, duplicateId);
  assert.equal(winner.decision, contested[0].ok ? "deny" : "approve");
  const blockedId = "blocked";
  writeApprovalRequest(cwd, traceDir, { ...request, requestId: blockedId, risk: "blocked" });
  assert.equal((await foreground({ id: blockedId })).ok, false);
  assert.equal((await resolve({ cwd, approvalId: blockedId })).ok, false);
  assert.equal((await resolve({ cwd, approvalId: blockedId, decision: "deny" })).ok, true);
});

test("resolving one structured request leaves other requests with the same tool ID staged", async () => {
  const { removeStagedStructuredEvent } = await loadMainModule("pi-rpc/structured-approval-staging");
  const staged = ["first", "second"].map(approvalId => ({
    event: { approvalId, toolCallId: "same-call" }, receivedAt: Date.now()
  }));
  assert.equal(removeStagedStructuredEvent(staged, "first", "same-call"), 1);
  assert.equal(staged[0].event.approvalId, "second");
});

test("M20: file queue retains original sessionId across restart and filterApprovalsForSession isolates unowned items", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-apr-session-keep-"));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const runtime = new DesktopRuntime({
    defaultCwd: cwd,
    repoRoot,
    piAgentHomeDir: root,
    settingsFile: path.join(root, "settings.json"),
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) 重启恢复时无活跃 runtime 的文件队列审批保留原 sessionId，不再抹为 ""
  writeApprovalRequest(cwd, ".equaxis/runtime", {
    requestId: "apr-restored-owner",
    sessionId: "sess-before-restart",
    toolCallId: "tc-restored",
    toolName: "bash",
    summary: "ls",
    risk: "medium"
  });
  const snap = await runtime.invokeRpc("backgroundTasksSnapshot", { cwd });
  const restored = snap.pendingApprovals.find((item) => item.id === "apr-restored-owner");
  assert.equal(restored?.sessionId, "sess-before-restart");

  // 2) filterApprovalsForSession：无 owner（sessionId 为空/缺失）审批绝不在同项目多会话间串扰
  const bundle = await build({
    stdin: {
      contents: 'export { filterApprovalsForSession } from "./src/renderer/store/slices/session-helpers";',
      resolveDir: desktopRoot
    },
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    bundle: true,
    platform: "node",
    format: "esm",
    write: false
  });
  const { filterApprovalsForSession } = await import(
    "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
  );
  const items = [
    { id: "ap-s1", sessionId: "s-1", toolName: "bash", summary: "s1", risk: "medium", createdAt: "", status: "pending" },
    { id: "ap-s2", sessionId: "s-2", toolName: "bash", summary: "s2", risk: "medium", createdAt: "", status: "pending" },
    { id: "ap-orphan-empty", sessionId: "", toolName: "write", summary: "orphan1", risk: "high", createdAt: "", status: "pending" },
    { id: "ap-orphan-none", toolName: "write", summary: "orphan2", risk: "high", createdAt: "", status: "pending" }
  ];
  assert.deepEqual(filterApprovalsForSession(items, "s-1", undefined, "s-1").map((a) => a.id), ["ap-s1"]);
  assert.deepEqual(filterApprovalsForSession(items, "s-2", undefined, "s-2").map((a) => a.id), ["ap-s2"]);
  const mapped = new Map([["ap-orphan-empty", "s-2"]]);
  assert.deepEqual(filterApprovalsForSession(items, "s-2", mapped, "s-2").map((a) => a.id), ["ap-s2", "ap-orphan-empty"]);
});
