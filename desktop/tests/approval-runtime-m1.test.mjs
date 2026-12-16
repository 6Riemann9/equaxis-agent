import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-apr-m1-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-m1-runtime-build-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

await build({
  entryPoints: [
    "native-client.ts",
    "equaxis-services.ts",
    "pi-rpc-adapter.ts",
    "agent-bridge.ts",
    "desktop-runtime.ts",
    "hub-daemon-client.ts"
  ].map((file) => path.join(desktopRoot, "src", "main", file)),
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
  piRpcAdapterMod,
  desktopRuntimeMod,
  agentBridgeMod,
  equaxisServicesMod,
  nativeClientMod,
  hubDaemonClientMod
] = await Promise.all([
  importBuiltMain("pi-rpc-adapter"),
  importBuiltMain("desktop-runtime"),
  importBuiltMain("agent-bridge"),
  importBuiltMain("equaxis-services"),
  importBuiltMain("native-client"),
  importBuiltMain("hub-daemon-client")
]);

const { PiRpcAdapter, isApprovalDialogRequest } = piRpcAdapterMod;
const { DesktopRuntime } = desktopRuntimeMod;
const { AgentBridge } = agentBridgeMod;
const { EquaxisServices } = equaxisServicesMod;
const { NativeClient } = nativeClientMod;
const { HubDaemonBackend } = hubDaemonClientMod;

const protocolEventsMod = await import(
  pathToFileURL(path.join(repoRoot, "packages", "protocol", "approval-events.mjs")).href
);
const {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalRequestEvent,
  createApprovalResolvedEvent,
  encodeStructuredApprovalStatus
} = protocolEventsMod;

async function waitForCondition(checkFn, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await checkFn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

async function removeDirWithRetry(dirPath) {
  for (let i = 0; i < 8; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
}

function createFakeRpc(writtenLines, overrides = {}) {
  let listener = null;
  const fakeStdin = {
    writable: true,
    destroyed: false,
    write: (chunk) => writtenLines.push(JSON.parse(String(chunk).trim()))
  };
  return {
    process: {
      pid: 99999,
      stdin: fakeStdin,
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
    getCommands: async () => [],
    ...overrides
  };
}

test("A2: PiRpcAdapter.setMode hot-syncs via /mode without respawn, and AgentBridge falls back to respawn if unsynced", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-a2-"));
  const workspaceDir = path.join(tempDir, "ws");
  fs.mkdirSync(workspaceDir, { recursive: true });
  const mockCliPath = path.join(tempDir, "mock-mode-cli.mjs");
  const modeLogPath = path.join(tempDir, "mode-evals.jsonl");
  const policiesFile = path.join(tempDir, "policies.json");
  fs.writeFileSync(policiesFile, "{}", "utf8");

  // Child CLI implementing real /mode + evaluateDesktopPermissionMode on write tool calls
  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const repoRoot = ${JSON.stringify(repoRoot)};
const permMod = await import(pathToFileURL(path.join(repoRoot, "packages", "protocol", "permission.mjs")).href);
const outPath = ${JSON.stringify(modeLogPath)};
let activeMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE || "default";
const pid = process.pid;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_commands") {
    process.stdout.write(JSON.stringify({
      id: cmd.id,
      type: "response",
      command: "get_commands",
      success: true,
      data: { commands: [{ name: "mode", description: "Switch mode", source: "extension" }] }
    }) + "\\n");
    return;
  }
  if (cmd.type === "prompt") {
    const msg = String(cmd.message || "").trim();
    if (msg.startsWith("/mode ")) {
      activeMode = msg.slice("/mode ".length).trim();
      process.stdout.write(JSON.stringify({
        id: cmd.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "handled" }
      }) + "\\n");
      return;
    }
    const evalRes = permMod.evaluateDesktopPermissionMode({
      mode: activeMode,
      toolName: "write",
      input: { path: path.join(process.cwd(), "hello.txt") },
      sandboxed: false
    });
    fs.appendFileSync(outPath, JSON.stringify({ pid, mode: activeMode, decision: evalRes.decision, allowed: evalRes.allowed }) + "\\n");
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
});
    `.trim(),
    "utf8"
  );

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const piHomeDir = path.join(tempDir, "pi-home");
  fs.mkdirSync(piHomeDir, { recursive: true });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: policiesFile,
    settingsFile: path.join(tempDir, "desktop-settings.json"),
    hooksGlobalFile: path.join(tempDir, "hooks.json"),
    mcpServersFile: path.join(tempDir, "mcp-servers.json"),
    userSkillsDir: path.join(tempDir, "skills"),
    piAgentHomeDir: piHomeDir,
    cliPath: mockCliPath
  });

  let settledCount = 0;
  const offEvents = bridge.onAgentEvent((ev) => {
    if (ev.type === "status" && !ev.isRunning) settledCount += 1;
  });
  t.after(async () => {
    offEvents();
    await bridge.dispose();
    await nativeClient.dispose();
    await removeDirWithRetry(tempDir);
  });

  // 1) Start in plan -> write denied
  const created = await bridge.sessionsCreate({ cwd: workspaceDir, permissionMode: "plan" });
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "attempt write in plan",
    permissionMode: "plan"
  });
  await waitForCondition(() => settledCount >= 1);

  // 2) Hot switch to acceptEdits while idle (!isRunning) -> no respawn, write allowed
  const switch1 = await bridge.setPermissionMode({
    sessionId: created.session.id,
    cwd: workspaceDir,
    mode: "acceptEdits"
  });
  assert.equal(switch1.ok, true);
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "write in acceptEdits",
    permissionMode: "acceptEdits"
  });
  await waitForCondition(() => settledCount >= 2);

  // 3) Hot switch back to plan -> no respawn, write denied again
  const switch2 = await bridge.setPermissionMode({
    sessionId: created.session.id,
    cwd: workspaceDir,
    mode: "plan"
  });
  assert.equal(switch2.ok, true);
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "attempt write after returning to plan",
    permissionMode: "plan"
  });
  await waitForCondition(() => settledCount >= 3);

  const rows = await waitForCondition(() => {
    if (!fs.existsSync(modeLogPath)) return null;
    const lines = fs
      .readFileSync(modeLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return lines.length >= 3 ? lines : null;
  });
  assert.ok(rows);
  assert.equal(rows[0].mode, "plan");
  assert.equal(rows[0].allowed, false);
  assert.equal(rows[1].mode, "acceptEdits");
  assert.equal(rows[1].allowed, true);
  assert.equal(rows[2].mode, "plan");
  assert.equal(rows[2].allowed, false);
  assert.equal(rows[0].pid, rows[1].pid, "hot /mode sync should keep the same child pid");
  assert.equal(rows[1].pid, rows[2].pid, "hot /mode sync back to plan should keep the same child pid");

  // 4) Fallback respawn test: when child has NO /mode command (permissionModeSynced=false), ensureRuntime respawns child with updated env mode
  const fallbackCliPath = path.join(tempDir, "mock-no-mode-cli.mjs");
  const fallbackLogPath = path.join(tempDir, "fallback-evals.jsonl");
  fs.writeFileSync(
    fallbackCliPath,
    `
import fs from "node:fs";
import readline from "node:readline";
const outPath = ${JSON.stringify(fallbackLogPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_commands") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [] } }) + "\\n");
    return;
  }
  if (cmd.type === "prompt") {
    fs.appendFileSync(outPath, JSON.stringify({ pid: process.pid, envMode: process.env.EQUAXIS_DESKTOP_PERMISSION_MODE }) + "\\n");
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
});
    `.trim(),
    "utf8"
  );
  const fallbackBridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: policiesFile,
    cliPath: fallbackCliPath
  });
  let fallbackEnded = 0;
  const offFb = fallbackBridge.onAgentEvent((ev) => {
    if (ev.type === "agent_end") fallbackEnded += 1;
  });
  t.after(async () => {
    offFb();
    await fallbackBridge.dispose();
  });

  const fbSession = await fallbackBridge.sessionsCreate({ cwd: workspaceDir, permissionMode: "plan" });
  await fallbackBridge.agentSend({
    sessionId: fbSession.session.id,
    cwd: workspaceDir,
    sessionFile: fbSession.session.path,
    message: "first fallback turn",
    permissionMode: "plan"
  });
  await waitForCondition(() => fallbackEnded >= 1);
  await fallbackBridge.setPermissionMode({
    sessionId: fbSession.session.id,
    cwd: workspaceDir,
    mode: "acceptEdits"
  });
  await fallbackBridge.agentSend({
    sessionId: fbSession.session.id,
    cwd: workspaceDir,
    sessionFile: fbSession.session.path,
    message: "second fallback turn",
    permissionMode: "acceptEdits"
  });
  const fbRows = await waitForCondition(() => {
    if (!fs.existsSync(fallbackLogPath)) return null;
    const list = fs.readFileSync(fallbackLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    return list.length >= 2 ? list : null;
  });
  assert.ok(fbRows);
  assert.equal(fbRows[0].envMode, "plan");
  assert.equal(fbRows[1].envMode, "acceptEdits");
  assert.notEqual(fbRows[0].pid, fbRows[1].pid, "unsynced mode change must trigger ensureRuntime respawn");
});

test("A3: auto mode MUST NOT auto-approve risk === 'high', 'blocked', or isEscalation; medium non-escalation auto-approves", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-a3-"));
  t.after(async () => removeDirWithRetry(ws));

  const writes = [];
  const rpc = createFakeRpc(writes);
  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  t.after(() => adapter.stop());

  const events = [];
  adapter.onEvent((ev) => events.push(ev));
  await adapter.start({ sessionId: "s-a3", cwd: ws, permissionMode: "auto" });

  // 1) Structured HIGH risk -> MUST suspend!
  const highEv = createApprovalRequestEvent({
    approvalId: "apr-high-1",
    toolCallId: "apr-high-1",
    toolName: "bash",
    risk: "high",
    reason: "Destructive command",
    summary: "rm -rf ./tmp"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-high",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(highEv)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-high-1",
    method: "select",
    title: "[approval:apr-high-1] High-risk bash action: Destructive command",
    message: "rm -rf ./tmp",
    options: ["Approve this call", "Approve for this session", "Deny this call"]
  });

  // 2) Structured BLOCKED risk -> MUST suspend!
  const blockedEv = createApprovalRequestEvent({
    approvalId: "apr-blocked-1",
    toolCallId: "apr-blocked-1",
    toolName: "bash",
    risk: "blocked",
    reason: "Blocked policy",
    summary: "curl http://169.254.169.254/"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-blocked",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(blockedEv)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-blocked-1",
    method: "confirm",
    title: "[approval:apr-blocked-1] Blocked bash action",
    message: "Blocked request"
  });

  // 3) Structured MEDIUM risk (non-escalation) -> auto-approved!
  const medEv = createApprovalRequestEvent({
    approvalId: "apr-med-1",
    toolCallId: "apr-med-1",
    toolName: "write",
    risk: "medium",
    reason: "Write outside cwd",
    summary: "../shared/notes.md"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-med",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(medEv)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-med-1",
    method: "select",
    title: "[approval:apr-med-1] Medium-risk write action",
    message: "../shared/notes.md",
    options: ["Approve this call", "Deny this call"]
  });

  assert.equal(writes.length, 1, "only medium non-escalation should auto-approve in auto mode");
  assert.deepEqual(writes[0], {
    type: "extension_ui_response",
    id: "req-med-1",
    value: "Approve this call"
  });

  const pendingIds = adapter.getPendingApprovals().map((p) => p.id).sort();
  assert.deepEqual(pendingIds, ["apr-blocked-1", "apr-high-1"]);
  assert.equal(adapter.getPendingApprovals().find((p) => p.id === "apr-high-1")?.risk, "high");
  assert.equal(adapter.getPendingApprovals().find((p) => p.id === "apr-blocked-1")?.risk, "blocked");
});

test("A8: PiRpcAdapter timeout emits outcome='timeout', timeout=0 never expires, and harness approval.resolved cancels local timer", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-a8-"));
  t.after(async () => removeDirWithRetry(ws));

  const writes = [];
  const rpc = createFakeRpc(writes);
  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  t.after(() => adapter.stop());

  const events = [];
  adapter.onEvent((ev) => events.push(ev));
  await adapter.start({ sessionId: "s-a8", cwd: ws, permissionMode: "default" });

  // 1) Local timeout emits outcome: "timeout" & removes card
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-to-1",
    method: "confirm",
    title: "[approval:apr-to-1] High-risk bash action",
    message: "Slow command",
    timeout: 40
  });
  const toEvt = await waitForCondition(() =>
    events.find((e) => e.type === "approval_resolved" && e.id === "apr-to-1")
  );
  assert.equal(toEvt?.outcome, "timeout");
  assert.equal(toEvt?.reason, "审批已超时");
  assert.equal(adapter.getPendingApprovals().some((p) => p.id === "apr-to-1"), false);

  // 2) timeout: 0 -> no local timeout even after 120ms
  const evNoTimeout = createApprovalRequestEvent({
    approvalId: "apr-inf-1",
    toolCallId: "apr-inf-1",
    toolName: "bash",
    risk: "high",
    reason: "Wait indefinitely",
    summary: "sleep 1",
    timeoutMs: 0
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-inf",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(evNoTimeout)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-inf-1",
    method: "select",
    title: "[approval:apr-inf-1] High-risk bash action",
    message: "sleep 1",
    options: ["Approve this call", "Deny this call"]
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(adapter.getPendingApprovals().some((p) => p.id === "apr-inf-1"), true);

  // 3) Harness sends approval.resolved -> adapter dismisses card without writing stdin & emits resolved once
  const resolvedEv = createApprovalResolvedEvent({
    approvalId: "apr-inf-1",
    toolCallId: "apr-inf-1",
    toolName: "bash",
    outcome: "cancelled",
    reason: "Approval cancelled by signal"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-inf-res",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(resolvedEv)
  });
  assert.equal(adapter.getPendingApprovals().some((p) => p.id === "apr-inf-1"), false);
  const infResolved = events.filter((e) => e.type === "approval_resolved" && e.id === "apr-inf-1");
  assert.equal(infResolved.length, 1);
  assert.equal(infResolved[0].outcome, "cancelled");
  assert.equal(writes.some((w) => w.id === "req-inf-1"), false);
});

test("A9: approve_session records session rule, auto-approves duplicates, and DesktopRuntime RPC revokes rules", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-a9-"));
  const workspaceDir = path.join(tempDir, "ws");
  fs.mkdirSync(workspaceDir, { recursive: true });
  const mockCliPath = path.join(tempDir, "mock-session-rules.mjs");

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const outFile = path.join(process.cwd(), "ui-responses.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

let promptCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    promptCount += 1;
    const callIdx = promptCount;
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-git-" + callIdx,
      method: "select",
      title: "[approval:apr-git-" + callIdx + "] High-risk bash action: git push",
      message: "git push origin feature-" + callIdx,
      options: ["Approve this call", "Approve for this session (remember rule)", "Deny this call"]
    }) + "\\n");
  } else if (msg.type === "extension_ui_response") {
    fs.appendFileSync(outFile, JSON.stringify(msg) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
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
    uiStateFile: path.join(tempDir, "state", "ui-state.json"),
    schedulesFile: path.join(tempDir, "state", "schedules.json"),
    scheduleRunsFile: path.join(tempDir, "state", "runs.json"),
    settingsFile: path.join(tempDir, "state", "settings.json"),
    connectorPoliciesFile: path.join(tempDir, "state", "policies.json"),
    projectsFile: path.join(tempDir, "state", "projects.json"),
    agentCliPath: mockCliPath,
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
    await removeDirWithRetry(tempDir);
  });

  const created = await runtime.invokeRpc("sessionsCreate", { cwd: workspaceDir, permissionMode: "default" });
  const sid = created.session.id;

  // Turn 1: suspend -> resolve with approve_session
  await runtime.invokeRpc("agentSend", {
    sessionId: sid,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "push branch 1",
    permissionMode: "default"
  });
  await waitForCondition(async () => {
    const items = await runtime.invokeRpc("approvalsList", { cwd: workspaceDir });
    return items.some((i) => i.id === "apr-git-1");
  });
  const resolveRes = await runtime.invokeRpc("approvalsResolve", {
    cwd: workspaceDir,
    sessionId: sid,
    id: "apr-git-1",
    decision: "approve_session"
  });
  assert.equal(resolveRes.ok, true);
  assert.ok(resolveRes.rememberedRule);
  assert.equal(resolveRes.rememberedRule.signature, "bash:git push");

  const rules = await runtime.invokeRpc("sessionApprovalRulesList", { sessionId: sid, cwd: workspaceDir });
  assert.equal(rules.length, 1);
  assert.equal(rules[0].signature, "bash:git push");

  // Turn 2: same command prefix auto-approves without prompting!
  await runtime.invokeRpc("agentSend", {
    sessionId: sid,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "push branch 2",
    permissionMode: "default"
  });
  const respFile = path.join(workspaceDir, "ui-responses.jsonl");
  const twoResponses = await waitForCondition(() => {
    if (!fs.existsSync(respFile)) return null;
    const rows = fs.readFileSync(respFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    return rows.length >= 2 ? rows : null;
  });
  assert.ok(twoResponses);
  assert.equal(twoResponses[0].value, "Approve for this session (remember rule)");
  assert.equal(twoResponses[1].value, "Approve this call");

  // Revoke rule via RPC -> Turn 3 MUST prompt again
  const revokeRes = await runtime.invokeRpc("sessionApprovalRulesRevoke", {
    sessionId: sid,
    cwd: workspaceDir,
    id: rules[0].id
  });
  assert.equal(revokeRes.ok, true);
  assert.equal(revokeRes.removed, 1);
  assert.equal(revokeRes.rules.length, 0);

  await runtime.invokeRpc("agentSend", {
    sessionId: sid,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "push branch 3 after revoke",
    permissionMode: "default"
  });
  const pending3 = await waitForCondition(async () => {
    const items = await runtime.invokeRpc("approvalsList", { cwd: workspaceDir });
    return items.find((i) => i.id === "apr-git-3");
  });
  assert.ok(pending3, "revoked rule must require explicit approval again");
  await runtime.invokeRpc("approvalsResolve", { cwd: workspaceDir, id: "apr-git-3", decision: "deny" });
});

test("A12: plan & dontAsk do NOT kill non-approval ask-user select/confirm/input dialogs while still blocking approvals", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-a12-"));
  t.after(async () => removeDirWithRetry(ws));

  assert.equal(
    isApprovalDialogRequest({ method: "select", title: "Choose output format", options: ["JSON", "MD"] }, null),
    false
  );
  assert.equal(
    isApprovalDialogRequest({ method: "confirm", title: "[approval:tc-1] Run command" }, null),
    true
  );

  for (const mode of ["plan", "dontAsk"]) {
    const writes = [];
    const rpc = createFakeRpc(writes);
    const adapter = new PiRpcAdapter({
      repoRoot,
      sandboxed: false,
      loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
    });
    t.after(() => adapter.stop());
    await adapter.start({ sessionId: `s-a12-${mode}`, cwd: ws, permissionMode: mode });

    // Non-approval select, confirm, input -> MUST NOT be cancelled!
    rpc.emitFake({
      type: "extension_ui_request",
      id: `req-ask-select-${mode}`,
      method: "select",
      title: "Select target database",
      message: "Which database should be designed?",
      options: ["PostgreSQL", "SQLite"]
    });
    rpc.emitFake({
      type: "extension_ui_request",
      id: `req-ask-confirm-${mode}`,
      method: "confirm",
      title: "Include migration scripts?",
      message: "Should the plan include SQL migrations?"
    });
    rpc.emitFake({
      type: "extension_ui_request",
      id: `req-ask-input-${mode}`,
      method: "input",
      title: "Service name",
      message: "Enter microservice name"
    });

    assert.equal(writes.length, 0, `non-approval ask-user dialogs must not be auto-cancelled in ${mode} mode`);
    assert.equal(adapter.getPendingApprovals().length, 3);

    // Real approval dialog in plan/dontAsk MUST STILL be cancelled!
    rpc.emitFake({
      type: "extension_ui_request",
      id: `req-real-apr-${mode}`,
      method: "select",
      title: `[approval:tc-real-${mode}] High-risk bash action: deploy`,
      message: "npm run deploy",
      options: ["Approve this call", "Deny this call"]
    });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], {
      type: "extension_ui_response",
      id: `req-real-apr-${mode}`,
      cancelled: true
    });
  }
});

test("approvalsList 保留文件队列 medium 风险且 liveDialogs 优先；切换模式/停机与中止不再遗留孤儿审批", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-orphan-"));
  const workspaceDir = path.join(tempDir, "ws");
  const reqDir = path.join(workspaceDir, ".pi", "runtime", "approvals", "requests");
  fs.mkdirSync(reqDir, { recursive: true });
  t.after(async () => removeDirWithRetry(tempDir));

  // 1) 文件队列孤儿/延迟条目必须保留真实 risk=medium 与 reason，不再硬编码为 high
  fs.writeFileSync(
    path.join(reqDir, "apr-med-orphan.json"),
    JSON.stringify({
      requestId: "apr-med-orphan",
      toolName: "bash",
      summary: "node src/slow-task.mjs 15",
      reason: "command not in safe allowlist",
      risk: "medium",
      requestedAt: new Date().toISOString()
    }),
    "utf8"
  );

  const mockCliPath = path.join(tempDir, "mock-orphan-cli.mjs");
  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    if (String(msg.message ?? "").startsWith("/")) {
      return;
    }
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "st-med-live",
      method: "setStatus",
      statusKey: "equaxis.event",
      statusText: "equaxis.event:v1:" + JSON.stringify({
        version: 1,
        kind: "approval.request",
        approvalId: "apr-med-orphan",
        toolCallId: "apr-med-orphan",
        toolName: "bash",
        risk: "medium",
        reason: "live structured medium risk",
        summary: "node src/slow-task.mjs 15",
        allowHint: "Add slow-task rule",
        rememberForSession: true
      })
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-med-live",
      method: "select",
      title: "[approval:apr-med-orphan] Medium-risk bash action",
      message: "node src/slow-task.mjs 15",
      options: ["Approve this call", "Approve for this session", "Deny this call"]
    }) + "\\n");
    return;
  }
  if (msg.type === "abort") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "abort", success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
});
    `.trim(),
    "utf8"
  );

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    uiStateFile: path.join(tempDir, "state", "ui-state.json"),
    schedulesFile: path.join(tempDir, "state", "schedules.json"),
    scheduleRunsFile: path.join(tempDir, "state", "runs.json"),
    settingsFile: path.join(tempDir, "state", "settings.json"),
    connectorPoliciesFile: path.join(tempDir, "state", "policies.json"),
    projectsFile: path.join(tempDir, "state", "projects.json"),
    scratchSessionsDir: path.join(tempDir, "state", "scratch-sessions"),
    agentCliPath: mockCliPath,
    autoStartScheduleRunner: false
  });
  t.after(() => runtime.dispose());

  const services = new EquaxisServices({ repoRoot });
  const initialQueued = await services.approvalsList(workspaceDir);
  assert.equal(initialQueued.length, 1);
  assert.equal(initialQueued[0].risk, "medium");
  assert.equal(initialQueued[0].reason, "command not in safe allowlist");

  const created = await runtime.invokeRpc("sessionsCreate", { cwd: workspaceDir, permissionMode: "default" });
  const sid = created.session.id;
  await runtime.invokeRpc("agentSend", {
    sessionId: sid,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "run slow task",
    permissionMode: "default"
  });

  // 确认内存态 structured liveDialog 优先于文件队列（保留 allowHint / rememberForSession）
  const liveItem = await waitForCondition(async () => {
    const list = await runtime.invokeRpc("approvalsList", { cwd: workspaceDir });
    return list.find((item) => item.id === "apr-med-orphan" && item.allowHint === "Add slow-task rule");
  });
  assert.ok(liveItem, "approvalsList should prefer liveDialogs metadata over raw queue file");
  assert.equal(liveItem.risk, "medium");

  // 2) 中止会话或停机时，不仅要消除内存挂起审批，还必须自动写入 decision 关闭文件队列孤儿条目
  await runtime.invokeRpc("agentAbort", { sessionId: sid });
  const afterAbortEmpty = await waitForCondition(async () => {
    const list = await runtime.invokeRpc("approvalsList", { cwd: workspaceDir });
    const bg = await runtime.invokeRpc("backgroundTasksSnapshot", { cwd: workspaceDir });
    return list.length === 0 && bg.totalPendingApprovals === 0;
  });
  assert.equal(afterAbortEmpty, true, "abort must clear both live and queued orphan approvals");
});

test("approvalsResolve 优先走 RPC/Hub 通道防文件队列抢跑与 404，并保留 approve_session 规则", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-apr-race-"));
  const workspaceDir = path.join(tempDir, "ws");
  const mockCliPath = path.join(tempDir, "mock-race-cli.mjs");
  fs.mkdirSync(workspaceDir, { recursive: true });
  t.after(async () => removeDirWithRetry(tempDir));

  // 同时存在文件队列请求与活跃 Pi RPC 对话框（复现真实 approval-flow 场景）
  const { writeApprovalRequest } = await import(
    pathToFileURL(path.join(repoRoot, "src", "approval-queue.mjs")).href
  );
  writeApprovalRequest(workspaceDir, ".pi/runtime", {
    requestId: "apr-race-1",
    toolName: "bash",
    summary: "git push origin main",
    reason: "repository mutation"
  });

  fs.writeFileSync(
    mockCliPath,
    `
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    if (String(msg.message ?? "").startsWith("/")) {
      return;
    }
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "extension_ui_request",
      id: "req-race-1",
      method: "select",
      title: "[approval:apr-race-1] Medium-risk bash action",
      message: "git push origin main",
      options: ["Approve this call", "Approve for this session (remember rule)", "Deny this call"]
    }) + "\\n");
    return;
  }
  if (msg.type === "extension_ui_response") {
    fs.appendFileSync(path.join(cwd, "rpc-responses.jsonl"), JSON.stringify(msg) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }
  if (msg.type === "abort") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "abort", success: true, data: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
});
    `.trim(),
    "utf8"
  );

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    uiStateFile: path.join(tempDir, "state", "ui-state.json"),
    schedulesFile: path.join(tempDir, "state", "schedules.json"),
    scheduleRunsFile: path.join(tempDir, "state", "runs.json"),
    settingsFile: path.join(tempDir, "state", "settings.json"),
    connectorPoliciesFile: path.join(tempDir, "state", "policies.json"),
    projectsFile: path.join(tempDir, "state", "projects.json"),
    scratchSessionsDir: path.join(tempDir, "state", "scratch-sessions"),
    agentCliPath: mockCliPath,
    autoStartScheduleRunner: false
  });
  t.after(() => runtime.dispose());

  const created = await runtime.invokeRpc("sessionsCreate", { cwd: workspaceDir, permissionMode: "default" });
  const sid = created.session.id;
  await runtime.invokeRpc("agentSend", {
    sessionId: sid,
    cwd: workspaceDir,
    sessionFile: created.session.path,
    message: "trigger race approval",
    permissionMode: "default"
  });
  await waitForCondition(async () => {
    const items = await runtime.invokeRpc("approvalsList", { cwd: workspaceDir });
    return items.some((i) => i.id === "apr-race-1" && i.interactionKind === "approval");
  });

  // 1) 活跃运行时裁决 approve_session：优先走 RPC 返回 rememberedRule，且绝不提前落盘 decisions/apr-race-1.json
  const resolved = await runtime.invokeRpc("approvalsResolve", {
    cwd: workspaceDir,
    sessionId: sid,
    id: "apr-race-1",
    decision: "approve_session"
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.rememberedRule?.signature, "bash:git push");
  const { resolveProjectRuntimeDir } = await import(
    pathToFileURL(path.join(repoRoot, "packages", "protocol", "equaxis-paths.mjs")).href
  );
  const prematureDecisionFile = path.join(
    resolveProjectRuntimeDir(workspaceDir),
    "approvals",
    "decisions",
    "apr-race-1.json"
  );
  assert.equal(fs.existsSync(prematureDecisionFile), false, "RPC/Hub handled approval must not race-write decision file first");

  // 2) HubDaemonBackend.resolveApprovalDialog 对未知审批直接返回 false，绝不盲发 POST /approvals/resolve 404
  const remoteResolveCalls = [];
  const fakeHubBackend = new HubDaemonBackend({
    client: {
      resolveApproval: async (p) => {
        remoteResolveCalls.push(p);
        return { ok: true };
      }
    },
    cwd: workspaceDir,
    permissionMode: "default"
  });
  fakeHubBackend.sessionId = "hub-sess-1";
  fakeHubBackend.alive = true;
  assert.equal(fakeHubBackend.resolveApprovalDialog("apr-unknown", "approve"), false);
  assert.equal(remoteResolveCalls.length, 0);

  // 3) 离线文件队列审批（无活跃运行时認领）回退写 decision 文件成功
  writeApprovalRequest(workspaceDir, ".pi/runtime", {
    requestId: "apr-offline-queue-1",
    toolName: "write",
    summary: "config.prod.json",
    reason: "offline queued write"
  });
  const offlineRes = await runtime.invokeRpc("approvalsResolve", {
    cwd: workspaceDir,
    id: "apr-offline-queue-1",
    decision: "deny"
  });
  assert.equal(offlineRes.ok, true);
  const offlineDecisionFile = path.join(
    resolveProjectRuntimeDir(workspaceDir),
    "approvals",
    "decisions",
    "apr-offline-queue-1.json"
  );
  assert.equal(fs.existsSync(offlineDecisionFile), true);
  assert.equal(JSON.parse(fs.readFileSync(offlineDecisionFile, "utf8")).decision, "deny");
});

test("zen 模式：宿主机 (!sandboxed) 可合法切换并自动放行高风险、blocked 与提权审批请求", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m1-zen-"));
  t.after(async () => removeDirWithRetry(ws));

  // 1) 通过 EquaxisServices + validatePermissionMode (bridge RPC) 验证宿主机允许切换 zen
  const services = new EquaxisServices({ repoRoot, sandboxed: false });
  const permBridge = new AgentBridge({ services });
  t.after(() => permBridge.dispose?.());
  const modeCheck = await permBridge.setPermissionMode({ sessionId: "s-zen-check", cwd: ws, mode: "zen" });
  assert.equal(modeCheck.ok, true);
  assert.equal(modeCheck.mode, "zen");

  // 2) PiRpcAdapter 在 zen + sandboxed=false 下自动放行 high / blocked / isEscalation 弹窗
  const writes = [];
  const rpc = createFakeRpc(writes);
  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  t.after(() => adapter.stop());

  const events = [];
  adapter.onEvent((ev) => events.push(ev));
  await adapter.start({ sessionId: "s-zen-rpc", cwd: ws, permissionMode: "zen" });

  for (const [id, risk, isEsc] of [
    ["apr-zen-high", "high", false],
    ["apr-zen-blocked", "blocked", false],
    ["apr-zen-esc", "high", true]
  ]) {
    const ev = createApprovalRequestEvent({
      approvalId: id,
      toolCallId: id,
      toolName: "bash",
      risk,
      reason: "zen test",
      summary: id,
      isEscalation: isEsc
    });
    rpc.emitFake({
      type: "extension_ui_request",
      id: `st-${id}`,
      method: "setStatus",
      statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
      statusText: encodeStructuredApprovalStatus(ev)
    });
    rpc.emitFake({
      type: "extension_ui_request",
      id: `req-${id}`,
      method: "confirm",
      title: `[approval:${id}] Action`,
      message: id
    });
  }

  await new Promise((r) => setTimeout(r, 60));
  const responses = writes.filter((m) => m.type === "extension_ui_response");
  assert.equal(responses.length, 3);
  assert.equal(responses.every((r) => r.confirmed === true), true);
  assert.equal(events.filter((e) => e.type === "approval_request").length, 0);
});
