import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-hub-mods-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalRequestEvent,
  createApprovalResolvedEvent,
  encodeStructuredApprovalStatus
} from "#protocol/approval-events";
import { WORKSPACE_EVENT_STATUS_KEY, encodeWorkspaceEvent } from "#protocol/workspace-events";
import { startHubControlPlane } from "../src/hub-daemon/control-plane.mjs";
import { createDaemonLifecycleOps } from "../src/hub-daemon/daemon-lifecycle.mjs";
import { createManagedEventBuffer } from "../src/hub-daemon/event-buffer.mjs";
import {
  buildHubUrl,
  formatHostForUrl,
  normalizeClientInfo,
  normalizeDetachedSession,
  parseUrlSafe,
  readJsonBody,
  requestJson,
  sendJsonResponse
} from "../src/hub-daemon/http-utils.mjs";
import { createManagedSessionRegistry } from "../src/hub-daemon/managed-sessions.mjs";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";
import {
  ensureDefaultSearchToolsFlag,
  extractTextFromContent,
  formatToolOutput,
  isAlreadyProcessingError,
  parseApprovalMetaFallback,
  parseEquaxisStatusPayload,
  parseStructuredStatusApproval,
  pickSelectOptionForDecision,
  sendPromptRpcWithAutoSteer,
  summarizeToolArgs,
  syncPermissionModeViaRpc,
  validateSafePiRpcSpawnArgs
} from "../src/hub-daemon/rpc-helpers.mjs";
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  HUB_DAEMON_VERSION,
  MAX_VALID_PID,
  atomicWriteText,
  chmodBestEffort,
  closeFdBestEffort,
  createHubError,
  detectContainerEnvironment,
  ensurePrivateDir,
  isLoopbackHost,
  isLoopbackHostHeader,
  isLoopbackOriginAllowed,
  isPidAlive,
  normalizeFsPathForCompare,
  normalizeHostname,
  readHubLogTailSafe,
  readJsonSafe,
  readPidFile,
  removeFileBestEffort,
  resolveDefaultHubStateDir,
  runWithFsRetry,
  sanitizeIdentifier,
  scrubValueSecrets,
  timingSafeTokenEqual,
  validateLoopbackRequestHeaders,
  validateNonLoopbackRequestHeaders
} from "../src/hub-daemon/security-utils.mjs";
import {
  extractBackendPid,
  isBackendAlive,
  listManagedApprovalsFromRegistry,
  normalizeExecutionEnv,
  normalizePermissionMode,
  normalizeSshHost,
  resolveManagedApprovalInRegistry,
  syncSessionPendingApprovals
} from "../src/hub-daemon/session-approvals.mjs";
import { createHubStorage } from "../src/hub-daemon/state-storage.mjs";
import {
  ALL_SWARM_ROUTES,
  SWARM_GET_ROUTES,
  SWARM_POST_ROUTES,
  createSwarmRoutes
} from "../src/hub-daemon/swarm-routes.mjs";

function makeFilesLayout(stateDir) {
  return {
    stateDir,
    pidFile: path.join(stateDir, "hub.pid"),
    lockFile: path.join(stateDir, "hub.lock"),
    stateFile: path.join(stateDir, "hub.state.json"),
    tokenFile: path.join(stateDir, "hub.token"),
    logFile: path.join(stateDir, "hub.log")
  };
}

async function waitForCondition(predicate, timeoutMs = 2000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const val = predicate();
    if (val) return val;
    if (Date.now() >= deadline) {
      throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function createFakeChildProcess(onRpcCommand, pid = 999998) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  let buf = "";
  child.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        onRpcCommand?.(msg, child);
      }
      nl = buf.indexOf("\n");
    }
  });
  return child;
}

function createMockSessionBackend(fakePid = 999991) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const approvals = new Map();
  let alive = false;
  let running = false;
  let mode = "default";
  let modelLabel = "mock/m1";
  let thinkingLevel = "medium";
  let sessionId = "";
  let cwd = "";

  const emit = (ev) => {
    for (const fn of eventListeners) fn({ sessionId, ...ev });
  };

  return {
    async start(opts) {
      sessionId = opts.sessionId;
      cwd = opts.cwd;
      mode = opts.permissionMode ?? "default";
      if (opts.model) modelLabel = `${opts.model.provider}/${opts.model.modelId}`;
      if (opts.thinkingLevel) thinkingLevel = opts.thinkingLevel;
      alive = true;
    },
    async stop() {
      alive = false;
      running = false;
      for (const fn of exitListeners) fn({ code: 0, signal: null });
    },
    async prompt(params) {
      running = true;
      emit({ type: "status", isRunning: true });
      emit({ type: "message_start", role: "assistant", messageId: "m1" });
      emit({ type: "message_delta", messageId: "m1", delta: `reply:${params.message}` });
      emit({ type: "message_end", messageId: "m1" });
      running = false;
      emit({ type: "status", isRunning: false });
      return { disposition: "started" };
    },
    async abort() {
      running = false;
      emit({ type: "status", isRunning: false });
    },
    async setMode(nextMode) {
      mode = nextMode;
      return true;
    },
    async setModel(provider, modelId) {
      modelLabel = `${provider}/${modelId}`;
      return { provider, id: modelId };
    },
    async setThinkingLevel(level) {
      thinkingLevel = level;
    },
    async compact(customInstructions) {
      return { compacted: true, customInstructions: customInstructions ?? null };
    },
    async getState() {
      return {
        isRunning: running,
        sessionId,
        cwd,
        thinkingLevel,
        permissionMode: mode,
        pid: fakePid,
        model: { provider: modelLabel.split("/")[0], id: modelLabel.split("/")[1] || "m1" }
      };
    },
    stageApproval(item) {
      approvals.set(item.id, item);
      emit({ type: "approval_requested", approval: item });
    },
    getPendingApprovals() {
      return [...approvals.values()];
    },
    resolveApprovalDialog(id, decision) {
      if (!approvals.has(id)) return false;
      approvals.delete(id);
      emit({ type: "approval_resolved", id, decision });
      return true;
    },
    getPid: () => (alive ? fakePid : null),
    isAlive: () => alive,
    isRunning: () => running,
    isPermissionModeSynced: () => true,
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onExit: (fn) => {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    }
  };
}

test("security-utils 环回校验、头部防御、PID、脱敏与原子写读", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sec-utils-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(DEFAULT_HUB_HOST, "127.0.0.1");
  assert.equal(DEFAULT_HUB_PORT, 30143);
  assert.ok(HUB_DAEMON_VERSION.length > 0);

  assert.match(resolveDefaultHubStateDir(dir), /hub$/);
  assert.equal(normalizeHostname("[::1]"), "::1");
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHostHeader("127.0.0.1:30143"), true);
  assert.equal(isLoopbackHostHeader("evil.com"), false);
  assert.equal(isLoopbackOriginAllowed("http://localhost:5173", "same-origin"), false);
  assert.equal(
    isLoopbackOriginAllowed("http://localhost:5173", "same-origin", { allowDevOrigin: true }),
    true
  );
  assert.equal(isLoopbackOriginAllowed("", "same-site"), false);
  assert.equal(isLoopbackOriginAllowed("https://evil.com", "same-origin"), false);
  assert.equal(isLoopbackOriginAllowed("", "cross-site"), false);
  assert.equal(isLoopbackOriginAllowed("null", "same-origin"), false);

  assert.equal(validateLoopbackRequestHeaders({ host: "localhost:30143" }).ok, true);
  assert.equal(validateLoopbackRequestHeaders({ host: "evil.com" }).ok, false);
  assert.equal(
    validateLoopbackRequestHeaders({ host: "localhost:30143", origin: "https://evil.com" }).ok,
    false
  );

  assert.equal(validateNonLoopbackRequestHeaders({ host: "10.0.0.5:30143" }).ok, true);
  assert.equal(validateNonLoopbackRequestHeaders({ host: "bad/host" }).ok, false);
  assert.equal(
    validateNonLoopbackRequestHeaders({ host: "10.0.0.5:30143", "sec-fetch-site": "cross-site" }).ok,
    false
  );
  assert.equal(
    validateNonLoopbackRequestHeaders({ host: "10.0.0.5:30143", origin: "null" }).ok,
    false
  );
  assert.equal(
    validateNonLoopbackRequestHeaders({ host: "10.0.0.5:30143", origin: "https://evil.example" }).ok,
    false
  );
  assert.equal(
    validateNonLoopbackRequestHeaders({ host: "10.0.0.5:30143", origin: "http://10.0.0.5:30143" }).ok,
    true
  );
  assert.equal(
    validateNonLoopbackRequestHeaders(
      { host: "10.0.0.5:30143", origin: "https://console.example.com" },
      { allowedOrigins: ["https://console.example.com"] }
    ).ok,
    true
  );

  if (process.platform === "win32") {
    assert.equal(normalizeFsPathForCompare("C:\\Temp\\A/", "win32"), "c:\\temp\\a");
  } else {
    assert.equal(
      normalizeFsPathForCompare("/tmp/NonExistent-CaseMix/A", "win32"),
      path.resolve("/tmp/NonExistent-CaseMix/A").toLowerCase()
    );
  }
  assert.equal(
    normalizeFsPathForCompare("/tmp/NonExistent-Sub/A", "linux"),
    path.resolve("/tmp/NonExistent-Sub/A")
  );

  assert.equal(
    detectContainerEnvironment({ platform: "linux", fileExists: (p) => p === "/.dockerenv" }),
    true
  );
  assert.equal(detectContainerEnvironment({ platform: "linux", fileExists: () => false }), false);
  assert.equal(detectContainerEnvironment({ platform: "win32", fileExists: () => true }), false);

  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(MAX_VALID_PID + 1), false);
  assert.equal(
    isPidAlive(99, {
      processKillImpl: () => {
        const e = new Error("perm");
        e.code = "EPERM";
        throw e;
      }
    }),
    true
  );
  assert.equal(
    isPidAlive(99, {
      processKillImpl: () => {
        const e = new Error("missing");
        e.code = "ESRCH";
        throw e;
      }
    }),
    false
  );

  assert.equal(timingSafeTokenEqual("abc123", "abc123"), true);
  assert.equal(timingSafeTokenEqual("abc123", "abc124"), false);
  assert.equal(timingSafeTokenEqual("abc", "abcdef"), false);

  let attempts = 0;
  const retryRes = runWithFsRetry(
    () => {
      attempts += 1;
      if (attempts < 3) {
        const e = new Error("busy");
        e.code = "EBUSY";
        throw e;
      }
      return "ok";
    },
    { maxAttempts: 4, delayMs: 1 }
  );
  assert.equal(retryRes, "ok");

  const priv = path.join(dir, "priv");
  ensurePrivateDir(priv);
  const f = path.join(priv, "state.json");
  atomicWriteText(f, '{"pid": 123}', { mode: 0o600 });
  assert.deepEqual(readJsonSafe(f), { pid: 123 });
  atomicWriteText(path.join(priv, "hub.pid"), "4242\n");
  assert.equal(readPidFile(path.join(priv, "hub.pid")), 4242);
  chmodBestEffort(f, 0o600);
  closeFdBestEffort(-1);

  const logFile = path.join(priv, "hub.log");
  fs.writeFileSync(logFile, "l1\nl2\nl3\n", "utf8");
  assert.match(readHubLogTailSafe(logFile, 2), /l2\nl3/);
  removeFileBestEffort(logFile);
  assert.equal(fs.existsSync(logFile), false);

  const secretTok = "hub_secret_token_9876543210";
  const scrubbed = scrubValueSecrets(
    {
      token: "sk-1234567890",
      sessionId: "sess_1",
      nested: [{ msg: `leak ${secretTok}` }]
    },
    secretTok
  );
  assert.equal(scrubbed.token, "[REDACTED]");
  assert.equal(scrubbed.sessionId, "sess_1");
  assert.match(scrubbed.nested[0].msg, /\[REDACTED:hub_token\]/);

  assert.equal(sanitizeIdentifier(" \u0007 ", "fallback"), "fallback");
  assert.equal(sanitizeIdentifier("  sess_1\n"), "sess_1");
  const hubErr = createHubError("boom", "ETEST", { statusCode: 418 });
  assert.equal(hubErr.code, "ETEST");
  assert.equal(hubErr.statusCode, 418);
});

test("http-utils 与 event-buffer 全分支与真实 HTTP 收发校验", async (t) => {
  const secret = "tok_0123456789abcdef0123456789abcdef";
  const client = normalizeClientInfo(
    { id: "c1", kind: "cli", name: "test", pid: 1234, metadata: { apiKey: "secret-x" } },
    secret
  );
  assert.equal(client.clientId, "c1");
  assert.equal(client.clientType, "cli");
  assert.equal(client.metadata.apiKey, "[REDACTED]");

  assert.equal(normalizeDetachedSession("s1", "c1", secret).sessionId, "s1");
  const det = normalizeDetachedSession({ sessionId: "s1", cwd: "/tmp", apiKey: "secret-val" }, "c1", secret);
  assert.equal(det.sessionId, "s1");
  assert.equal(det.apiKey, "[REDACTED]");
  assert.equal(normalizeDetachedSession({ bad: 1 }, "c1", secret), null);

  assert.equal(formatHostForUrl("::1"), "[::1]");
  assert.equal(buildHubUrl("127.0.0.1", 8080), "http://127.0.0.1:8080");
  assert.equal(buildHubUrl("::1", 8080), "http://[::1]:8080");
  assert.equal(parseUrlSafe("/status?x=1").pathname, "/status");

  const truncated = [];
  const eb = createManagedEventBuffer(3, () => secret, {
    maxTotalEntries: 3,
    onTruncate: (info) => truncated.push(info)
  });
  const e1 = eb.push({ sessionId: "s1", type: "delta", text: `hi ${secret}` });
  const e2 = eb.push({ sessionId: "s1", type: "delta", text: "two" });
  eb.push({ sessionId: "s2", type: "delta", text: "three" });
  const e4 = eb.push({ sessionId: "s2", type: "delta", text: "four" });
  const e5 = eb.push({ sessionId: "s2", type: "delta", text: "five" });
  assert.ok(e5.cursor > e2.cursor);
  assert.doesNotMatch(e1.text, new RegExp(secret));

  const qGap = eb.query({ since: e1.cursor, limit: 10 });
  assert.equal(qGap.gap, true);
  assert.equal(qGap.events.length, 3);
  const qSess = eb.query({ sessionId: "s2", since: 0 });
  assert.equal(qSess.events.every((e) => e.sessionId === "s2"), true);
  assert.equal(eb.getLatestCursor("s2"), e5.cursor);
  void e4;

  const srv = http.createServer(async (req, res) => {
    try {
      const body = await readJsonBody(req, 64);
      sendJsonResponse(res, 200, { ok: true, echo: body });
    } catch (err) {
      sendJsonResponse(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = srv.address().port;

  const okRes = await requestJson({
    host: "127.0.0.1",
    port,
    method: "POST",
    reqPath: "/x",
    token: secret,
    body: { a: 1 }
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.json.echo, { a: 1 });

  const bigRes = await requestJson({
    host: "127.0.0.1",
    port,
    method: "POST",
    reqPath: "/x",
    body: { large: "x".repeat(200) }
  });
  assert.equal(bigRes.status, 413);
});

test("rpc-helpers 工具摘要、权限命令、状态载荷解析与 auto-steer 重试", async () => {
  assert.equal(summarizeToolArgs({ path: "/a/b" }), "/a/b");
  assert.equal(summarizeToolArgs({ command: "echo hi" }), "echo hi");
  assert.equal(summarizeToolArgs({ query: "search term" }), "search term");
  assert.equal(summarizeToolArgs({ url: "https://example.com" }), "https://example.com");
  assert.equal(summarizeToolArgs({ pattern: "*.ts" }), '{"pattern":"*.ts"}');
  assert.equal(extractTextFromContent("plain"), "plain");
  assert.equal(extractTextFromContent([{ type: "text", text: "alpha" }]), "alpha");
  assert.equal(formatToolOutput({ content: [] }), "");
  assert.equal(formatToolOutput({ content: [{ type: "text", text: "out" }] }), "out");
  assert.equal(formatToolOutput({ status: "ok" }), '{\n  "status": "ok"\n}');

  const meta = parseApprovalMetaFallback("High-risk bash action [approval:ap-1]", "run rm -rf", "id1");
  assert.equal(meta.approvalId, "ap-1");
  assert.equal(meta.risk, "high");
  assert.equal(meta.toolName, "bash");
  const escMeta = parseApprovalMetaFallback("[sandbox-escalation] allow net", "connect", "id2");
  assert.equal(escMeta.isEscalation, true);
  assert.equal(escMeta.toolName, "sandbox_escalation");

  const structured = parseStructuredStatusApproval(
    `equaxis.event:v1:${JSON.stringify({
      kind: "approval.request",
      approvalId: "ap2",
      toolName: "write",
      summary: "write cfg",
      risk: "medium"
    })}`
  );
  assert.equal(structured.approvalId, "ap2");
  assert.equal(structured.risk, "medium");
  assert.equal(parseStructuredStatusApproval("{broken"), null);

  const opts = ["Allow once", "Allow for session", "Deny"];
  assert.equal(pickSelectOptionForDecision(opts, "approve").value, "Allow once");
  assert.equal(pickSelectOptionForDecision(opts, "deny").value, "Deny");
  assert.equal(pickSelectOptionForDecision([], "approve").value, "Approve this call");
  assert.equal(pickSelectOptionForDecision([], "deny").cancelled, true);

  const rpcs = [];
  const syncedBypass = await syncPermissionModeViaRpc(async (cmd) => {
    rpcs.push(cmd);
    if (cmd.type === "get_commands") {
      return { success: true, data: { commands: [{ name: "/mode" }] } };
    }
    return { success: true };
  }, "bypassPermissions");
  assert.equal(syncedBypass, true);
  assert.equal(rpcs[1].message, "/mode bypassPermissions");

  const syncedAuto = await syncPermissionModeViaRpc(async (cmd) => {
    if (cmd.type === "get_commands") return { success: true, data: [{ name: "mode" }] };
    return { success: true };
  }, "auto");
  assert.equal(syncedAuto, true);
  assert.equal(
    await syncPermissionModeViaRpc(async () => {
      throw new Error("rpc fail");
    }, "plan"),
    false
  );

  assert.deepEqual(ensureDefaultSearchToolsFlag(["-p"]), ["-p", "--tools", "+grep,+find,+ls"]);
  assert.deepEqual(ensureDefaultSearchToolsFlag(["-p", "--", "tail"]), [
    "-p",
    "--tools",
    "+grep,+find,+ls",
    "--",
    "tail"
  ]);
  assert.deepEqual(ensureDefaultSearchToolsFlag(["--no-tools"]), ["--no-tools"]);

  assert.equal(parseEquaxisStatusPayload("other", "{}").kind, "ignored");
  assert.equal(
    parseEquaxisStatusPayload(
      "equaxis.event",
      `equaxis.event:v1:${JSON.stringify({ kind: "approval.request", approvalId: "ap3", toolName: "bash", summary: "s" })}`
    ).kind,
    "approval"
  );
  const todoEncoded = encodeWorkspaceEvent({
    kind: "todo.snapshot",
    graph: { sessionId: "s1", items: [{ id: "t1", title: "step 1", status: "pending" }] }
  });
  assert.equal(parseEquaxisStatusPayload(WORKSPACE_EVENT_STATUS_KEY, todoEncoded).kind, "todo_updated");
  const swarmUpEncoded = encodeWorkspaceEvent({ kind: "swarm.update", swarmId: "d", workers: [] });
  assert.equal(parseEquaxisStatusPayload(WORKSPACE_EVENT_STATUS_KEY, swarmUpEncoded).kind, "swarm_updated");
  const swarmMsgEncoded = encodeWorkspaceEvent({
    kind: "swarm.board_message",
    swarmId: "d",
    seq: 1,
    agent: "coord",
    text: "hi"
  });
  assert.equal(parseEquaxisStatusPayload(WORKSPACE_EVENT_STATUS_KEY, swarmMsgEncoded).kind, "swarm_board_message");

  assert.equal(isAlreadyProcessingError("Agent is already processing a request"), true);
  let callCount = 0;
  const steerRes = await sendPromptRpcWithAutoSteer(async (cmd) => {
    callCount += 1;
    if (callCount === 1) {
      assert.equal(cmd.streamingBehavior, undefined);
      return { success: false, error: "Agent is already processing" };
    }
    assert.equal(cmd.streamingBehavior, "steer");
    return { success: true, data: { disposition: "steered" } };
  }, { message: "hello" });
  assert.equal(steerRes.resp.success, true);
  assert.equal(steerRes.streamingBehavior, "steer");
});

test("state-storage 令牌、日志轮转、锁交接、僵死 PID 清理与状态解析", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-storage-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const files = makeFilesLayout(stateDir);
  const storage = createHubStorage({
    stateDir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    maxLogBytes: 120,
    maxLogFiles: 2
  });

  const tok1 = storage.ensureToken();
  assert.equal(storage.readTokenSafe(), tok1);
  const tok2 = storage.ensureToken({ rotate: true });
  assert.notEqual(tok1, tok2);

  for (let i = 0; i < 6; i += 1) {
    storage.appendLog("info", `evt_${i}`, { bearer: tok2, sk: "sk-1234567890abcdef" }, tok2);
  }
  storage.appendLog("warn", "huge_line", { payload: "x".repeat(400) }, tok2);
  const tail = storage.readSanitizedHubLogTail(20);
  assert.doesNotMatch(tail, new RegExp(tok2));
  assert.equal(fs.existsSync(`${files.logFile}.1`), true);

  assert.equal(storage.inspectParsedLock("{not-json").reason, "corrupt_lock");
  assert.equal(storage.inspectParsedLock('{"pid":9999999}').reason, "dead_pid");
  assert.equal(storage.inspectParsedLock('{"pid":-5}').reason, "invalid_pid");

  fs.writeFileSync(files.lockFile, JSON.stringify({ pid: 9999999, lockToken: "dead-tok" }), "utf8");
  assert.equal(storage.inspectLock().stale, true);

  storage.acquireLock({ mode: "starting", lockToken: "l1", port: 0 });
  assert.equal(storage.inspectLock().locked, true);
  assert.throws(() => storage.acquireLock({ mode: "starting", lockToken: "l2", port: 0 }), /already|locked|running/i);
  storage.handoffLockToCurrentProcess("l1", "l2", 45678);
  assert.equal(storage.inspectLock().holder.lockToken, "l2");
  storage.releaseLock("wrong-token");
  assert.equal(storage.inspectLock().locked, true);
  storage.releaseLock("l2");
  assert.equal(storage.inspectLock().locked, false);

  fs.writeFileSync(files.pidFile, "9999999\n", "utf8");
  storage.cleanupStalePidFile();
  assert.equal(fs.existsSync(files.pidFile), false);

  storage.writeStateFile({ pid: process.pid, host: "127.0.0.1", port: 40001, status: "running" });
  const state = storage.readStateSafe();
  assert.equal(storage.resolveLivePidFromDisk(state, storage.inspectLock()), process.pid);
  assert.deepEqual(storage.resolveConnectionFromState(state), { host: "127.0.0.1", port: 40001 });
  assert.equal(storage.isAddrInUseFailure(new Error("EADDRINUSE"), ""), true);
});

test("pi-rpc-backend 模拟子进程事件流、RPC 往返、扩展通知与审批完整闭环", async () => {
  let activeChild = null;
  const stdinCommands = [];
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "fake-pi.mjs",
    isSandboxed: () => false,
    spawnImpl: () => {
      activeChild = createFakeChildProcess((cmd, child) => {
        stdinCommands.push(cmd);
        if (cmd.type === "set_model") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { ok: true } })}\n`);
        } else if (cmd.type === "set_thinking_level") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true })}\n`);
        } else if (cmd.type === "get_state") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionId: "s1", isStreaming: false } })}\n`
          );
        } else if (cmd.type === "compact") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { summary: "ok" } })}\n`);
        } else if (cmd.type === "prompt") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { disposition: "started" } })}\n`);
          if (String(cmd.message).startsWith("/mode")) return;
          child.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "message_start", message: { role: "assistant", provider: "openai", model: "gpt-5" } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "ponder" } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ans" } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: { path: "a.txt" } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "tool_execution_update", toolCallId: "tc1", partialResult: { content: [{ type: "text", text: "half" }] } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "tc1", toolName: "read", result: { content: [{ type: "text", text: "done" }] }, isError: false })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "endTurn" } })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
          child.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);
        } else if (cmd.type === "get_commands") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [{ name: "mode" }] } })}\n`
          );
        } else if (cmd.type === "clear_queue") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true, data: {} })}\n`);
        } else if (cmd.type === "abort") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true })}\n`);
        }
      });
      return activeChild;
    }
  });

  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({
    sessionId: "rpc-s1",
    cwd: process.cwd(),
    permissionMode: "default",
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: "high"
  });
  assert.equal(backend.isAlive(), true);

  const pr = await backend.prompt({ message: "hi" });
  assert.equal(pr.disposition, "started");
  await waitForCondition(() => events.some((e) => e.type === "agent_end"));
  assert.equal(events.some((e) => e.type === "message_start"), true);
  assert.equal(events.some((e) => e.type === "text_delta" && e.delta === "ans"), true);
  assert.equal(events.some((e) => e.type === "thinking_delta" && e.delta === "ponder"), true);
  assert.equal(events.some((e) => e.type === "tool_update" && e.output === "half"), true);
  assert.equal(events.some((e) => e.type === "tool_end" && e.output === "done"), true);
  assert.equal(events.some((e) => e.type === "message_end"), true);
  assert.equal(events.some((e) => e.type === "agent_end"), true);

  // notify & setStatus 事件
  activeChild.stdout.write(
    `${JSON.stringify({ type: "extension_ui_request", id: "n1", method: "notify", notifyType: "warning", message: "careful" })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "st1",
      method: "setStatus",
      statusKey: WORKSPACE_EVENT_STATUS_KEY,
      statusText: encodeWorkspaceEvent({
        kind: "todo.snapshot",
        graph: { sessionId: "s1", items: [{ id: "t1", title: "step 1", status: "pending" }] }
      })
    })}\n`
  );

  // select & confirm 审批对话框及 resolveApprovalDialog
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "dlg-1",
      method: "select",
      title: "High-risk bash action [approval:ap-dlg-1]",
      message: "Run bash",
      options: ["Allow once", "Allow for session", "Deny"]
    })}\n`
  );
  await waitForCondition(() => backend.getPendingApprovals().length === 1);
  assert.equal(backend.getPendingApprovals().length, 1);
  assert.equal(backend.resolveApprovalDialog("ap-dlg-1", "approve"), true);
  assert.equal(backend.getPendingApprovals().length, 0);

  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "dlg-2",
      method: "confirm",
      title: "High-risk write action [approval:ap-dlg-2]",
      message: "Write file"
    })}\n`
  );
  await waitForCondition(() => backend.getPendingApprovals().length === 1);
  assert.equal(backend.resolveApprovalDialog("dlg-2", "deny"), true);

  const compactRes = await backend.compact("keep concise");
  assert.equal(compactRes.summary, "ok");
  const st = await backend.getState();
  assert.equal(st.sessionId, "s1");
  assert.equal(await backend.setMode("auto"), true);
  await backend.abort();

  activeChild.emit("exit", 0, null);
  assert.equal(backend.isAlive(), false);
  await backend.stop();
  assert.ok(stdinCommands.some((c) => c.type === "get_commands"));
  assert.ok(stdinCommands.some((c) => c.type === "prompt" && c.message === "/mode auto"));
  assert.ok(stdinCommands.some((c) => c.type === "clear_queue"));
});

test("session-approvals、managed-sessions 与 swarm-routes 全流程集成", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ms-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  const otherDir = path.join(dir, "other");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const files = makeFilesLayout(dir);
  const storage = createHubStorage({
    stateDir: dir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    maxLogBytes: 4096,
    maxLogFiles: 1
  });
  const token = storage.ensureToken();
  const eb = createManagedEventBuffer(100, () => token);

  assert.equal(normalizePermissionMode("auto", "default", () => false), "auto");
  assert.throws(() => normalizePermissionMode("bypass", "default", () => false), /isolated sandbox/i);
  assert.equal(normalizePermissionMode("bypass", "default", () => true), "bypass");
  assert.equal(normalizeExecutionEnv("ssh"), "ssh");
  assert.equal(normalizeSshHost("user@host"), "user@host");
  assert.throws(() => normalizeSshHost("bad;host"), /Invalid sshHost/i);

  const backends = new Map();
  let backendSeq = 0;
  const registry = createManagedSessionRegistry({
    platform: process.platform,
    isSandboxed: () => true,
    sessionBackendFactory: (ctx) => {
      backendSeq += 1;
      const b = createMockSessionBackend(990000 + backendSeq);
      backends.set(ctx.sessionId, b);
      return b;
    },
    eventBuffer: eb,
    runtimeState: { activeClients: [], detachedSessions: [] },
    storage,
    token
  });

  const ensured = await registry.ensureManagedSession({
    sessionId: "sess-a",
    cwd: repoDir,
    permissionMode: "default",
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: "medium"
  });
  assert.equal(ensured.created, true);
  assert.equal(extractBackendPid(backends.get("sess-a")), 990001);
  assert.equal(isBackendAlive({ backend: backends.get("sess-a"), status: "idle" }), true);

  // 同配置复用 + 热切换模型/思考等级/模式
  const reused = await registry.ensureManagedSession({
    sessionId: "sess-a",
    cwd: repoDir,
    permissionMode: "auto",
    model: { provider: "anthropic", modelId: "claude-sonnet" },
    thinkingLevel: "high"
  });
  assert.equal(reused.reused, true);
  assert.equal(registry.listManagedSessions({ sessionId: "sess-a" }).length, 1);

  // 变更 cwd 应触发重建新后端
  const respawned = await registry.ensureManagedSession({
    sessionId: "sess-a",
    cwd: otherDir,
    permissionMode: "default"
  });
  assert.equal(respawned.created, true);
  assert.equal(respawned.reused, false);

  const promptRes = await registry.promptManagedSession({ sessionId: "sess-a", message: "ping" });
  assert.equal(promptRes.accepted, true);
  await registry.setManagedSessionMode({ sessionId: "sess-a", permissionMode: "plan" });
  await registry.setManagedSessionModel({ sessionId: "sess-a", provider: "openai", modelId: "gpt-5" });
  await registry.setManagedSessionThinkingLevel({ sessionId: "sess-a", thinkingLevel: "low" });
  const cmpRes = await registry.compactManagedSession({ sessionId: "sess-a", customInstructions: "short" });
  assert.equal(cmpRes.data.compacted, true);
  await registry.abortManagedSession({ sessionId: "sess-a" });

  // 审批收集与决议
  backends.get("sess-a").stageApproval({ id: "ap-9", toolName: "bash", summary: "run ls", risk: "high" });
  const approvals = listManagedApprovalsFromRegistry({
    managedSessions: new Map([
      [
        "sess-a",
        {
          sessionId: "sess-a",
          cwd: otherDir,
          status: "idle",
          backend: backends.get("sess-a"),
          pendingApprovals: new Map()
        }
      ]
    ]),
    storage,
    token
  });
  assert.equal(approvals.length, 1);
  const resolved = await registry.resolveManagedApproval({
    sessionId: "sess-a",
    approvalId: "ap-9",
    decision: "approve"
  });
  assert.equal(resolved.resolved, true);

  await assert.rejects(
    () =>
      resolveManagedApprovalInRegistry({
        managedSessions: new Map(),
        storage,
        token,
        handleSessionEvent: () => {},
        rawParams: { sessionId: "missing", approvalId: "x", decision: "approve" }
      }),
    /not found/i
  );
  await assert.rejects(
    () =>
      resolveManagedApprovalInRegistry({
        managedSessions: new Map(),
        storage,
        token,
        handleSessionEvent: () => {},
        rawParams: { sessionId: "sess-a", approvalId: "x", decision: "bad_decision" }
      }),
    /decision/i
  );
  const fallbackEvents = [];
  const resViaPending = await resolveManagedApprovalInRegistry({
    managedSessions: new Map([
      [
        "s-resolve-fb",
        {
          sessionId: "s-resolve-fb",
          status: "waiting_approval",
          isRunning: false,
          backend: {
            resolveApproval: async () => true
          },
          pendingApprovals: new Map([["ap-fb", { id: "ap-fb", toolName: "bash", summary: "x" }]])
        }
      ]
    ]),
    storage,
    token,
    handleSessionEvent: (_entry, ev) => fallbackEvents.push(ev),
    rawParams: { sessionId: "s-resolve-fb", approvalId: "ap-fb", decision: "deny" }
  });
  assert.equal(resViaPending.resolved, true);
  assert.equal(fallbackEvents[0].decision, "deny");

  registry.markDetachedForClients(new Set(["sess-a"]), false);
  registry.clearDetachedForAttach(new Set(["sess-a"]));

  assert.equal(SWARM_GET_ROUTES.has("/swarms/board"), true);
  assert.equal(SWARM_POST_ROUTES.has("/swarms/post"), true);
  assert.equal(ALL_SWARM_ROUTES.has("/swarms/status"), true);

  const swarmRoutes = createSwarmRoutes({ sessions: registry, eventBuffer: eb, stateDir: dir });
  const listRes = await swarmRoutes.handleGet(
    "/swarms",
    new URL(`http://127.0.0.1/swarms?projectRoot=${encodeURIComponent(repoDir)}`)
  );
  assert.equal(listRes.ok, true);
  const modelsRes = await swarmRoutes.handleGet(
    "/swarms/models",
    new URL(`http://127.0.0.1/swarms/models?projectRoot=${encodeURIComponent(repoDir)}`)
  );
  assert.equal(modelsRes.ok, true);
  const ovRes = await swarmRoutes.handleGet(
    "/swarms/overview",
    new URL(`http://127.0.0.1/swarms/overview?projectRoot=${encodeURIComponent(repoDir)}&swarmId=s-rt`)
  );
  assert.equal(ovRes.ok, true);
  await swarmRoutes.handlePost("/swarms/title", { projectRoot: repoDir, swarmId: "s-rt", title: "Route Swarm" });
  await swarmRoutes.handlePost("/swarms/post", {
    projectRoot: repoDir,
    swarmId: "s-rt",
    agent: "coordinator",
    text: "hello swarm"
  });
  const boardRes = await swarmRoutes.handleGet(
    "/swarms/board",
    new URL(`http://127.0.0.1/swarms/board?projectRoot=${encodeURIComponent(repoDir)}&swarmId=s-rt&since=0`)
  );
  assert.equal(boardRes.messages.length, 1);
  await assert.rejects(
    () =>
      swarmRoutes.handleGet(
        "/swarms/board",
        new URL(`http://127.0.0.1/swarms/board?projectRoot=${encodeURIComponent(repoDir)}&since=badint`)
      ),
    /since must be an integer >= 0/i
  );
  await swarmRoutes.handlePost("/swarms/usage", {
    projectRoot: repoDir,
    swarmId: "s-rt",
    name: "coordinator",
    costUsd: 0.01
  });
  swarmRoutes.onSessionEvent({ sessionId: "x", type: "status", isRunning: false });
  swarmRoutes.onSessionExit("x", { code: 0 });
  await assert.rejects(() => swarmRoutes.dispatch("/swarms/unknown", { projectRoot: repoDir }), /Unknown swarm route/i);
  await swarmRoutes.dispose();

  await registry.stopManagedSession({ sessionId: "sess-a" });
  assert.equal(registry.getManagedSessionCount(), 0);
  await registry.stopAllManagedSessions();
});

test("control-plane 与 daemon-lifecycle 真实本地 HTTP 控制面与生命周期管理", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = makeFilesLayout(dir);
  const storage = createHubStorage({
    stateDir: dir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    maxLogBytes: 8192,
    maxLogFiles: 2
  });

  let ownedServer = null;
  let seq = 0;
  const lifecycle = createDaemonLifecycleOps({
    stateDir: dir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    version: "1.5.0-test",
    maxLogBytes: 8192,
    maxLogFiles: 2,
    allowNonLoopback: false,
    containerBridge: false,
    allowPortFallback: true,
    daemonEntry: path.resolve("scripts/hub-daemon.mjs"),
    spawnImpl: () => {
      const deadChild = new EventEmitter();
      deadChild.pid = 0;
      return deadChild;
    },
    storage,
    getOwnedServer: () => ownedServer,
    startControlPlane: async (opts) =>
      await startHubControlPlane(
        {
          files,
          effectiveHost: "127.0.0.1",
          parsedPort: 0,
          version: "1.5.0-test",
          maxEventBufferSize: 100,
          platform: process.platform,
          sessionBackendFactory: () => createMockSessionBackend(995000 + ++seq),
          isSandboxed: () => false,
          storage,
          getOwnedServer: () => ownedServer,
          setOwnedServer: (next) => {
            ownedServer = next;
          }
        },
        opts
      )
  });

  const before = await lifecycle.status();
  assert.equal(before.running, false);
  await assert.rejects(() => lifecycle.requestControl("GET", "/status"), /not running/i);

  // spawn 失败分支
  await assert.rejects(() => lifecycle.startDetached({ startTimeoutMs: 500 }), /Failed to spawn/i);

  // 启动真实 in-process control plane
  const started = await lifecycle.startDetached({ inProcess: true });
  t.after(async () => {
    if (ownedServer) await ownedServer.shutdown({ exitProcess: false });
  });
  assert.equal(started.running, true);
  const port = started.port;
  const token = storage.readTokenSafe();

  const health = await requestJson({ host: "127.0.0.1", port, method: "GET", reqPath: "/healthz" });
  assert.equal(health.status, 200);
  const unauth = await requestJson({ host: "127.0.0.1", port, method: "GET", reqPath: "/status", token: "bad" });
  assert.equal(unauth.status, 401);

  const attached = await lifecycle.requestControl("POST", "/attach", {
    client: { id: "cli-test", kind: "cli", name: "node" }
  });
  assert.equal(attached.activeClients.length, 1);

  const ensured = await lifecycle.requestControl("POST", "/sessions/ensure", {
    sessionId: "cp-s1",
    cwd: dir
  });
  assert.equal(ensured.created, true);
  await lifecycle.requestControl("POST", "/sessions/prompt", {
    sessionId: "cp-s1",
    message: "hello cp"
  });
  await lifecycle.requestControl("POST", "/sessions/mode", { sessionId: "cp-s1", permissionMode: "auto" });
  await lifecycle.requestControl("POST", "/sessions/model", {
    sessionId: "cp-s1",
    provider: "openai",
    modelId: "gpt-5"
  });
  await lifecycle.requestControl("POST", "/sessions/thinking", { sessionId: "cp-s1", thinkingLevel: "high" });
  await lifecycle.requestControl("POST", "/sessions/compact", { sessionId: "cp-s1" });
  await lifecycle.requestControl("POST", "/sessions/abort", { sessionId: "cp-s1" });
  const sessionsRes = await lifecycle.requestControl("GET", "/sessions");
  assert.equal(sessionsRes.sessions.length, 1);
  const sessEvents = await lifecycle.requestControl("GET", "/sessions/events?sessionId=cp-s1&since=0");
  assert.ok(sessEvents.events.length > 0);
  const approvalsRes = await lifecycle.requestControl("GET", "/approvals");
  assert.equal(Array.isArray(approvalsRes.approvals), true);

  // swarm HTTP route dispatch
  await lifecycle.requestControl("POST", "/swarms/title", {
    projectRoot: dir,
    swarmId: "cp-sw",
    title: "CP Swarm"
  });
  const swarmBoard = await lifecycle.requestControl(
    "GET",
    `/swarms/board?projectRoot=${encodeURIComponent(dir)}&swarmId=cp-sw&since=0`
  );
  assert.equal(swarmBoard.ok, true);

  const notFound = await requestJson({ host: "127.0.0.1", port, method: "GET", reqPath: "/nope", token });
  assert.equal(notFound.status, 404);

  await lifecycle.requestControl("POST", "/sessions/stop", { sessionId: "cp-s1" });
  await lifecycle.requestControl("POST", "/detach", { clientId: "cli-test", sessionIds: ["cp-s1"] });
  const stopped = await lifecycle.stop();
  assert.equal(stopped.stopped, true);

  // 僵死 PID + EALREADYRUNNING 清理覆盖
  fs.writeFileSync(files.pidFile, "9999999\n", "utf8");
  storage.writeStateFile({ pid: 9999999, status: "running", port: 0, host: "127.0.0.1" });
  const cleanedStop = await lifecycle.stop();
  assert.equal(cleanedStop.alreadyStopped, true);
  assert.equal(cleanedStop.cleanedStale, true);

  // detached 启动：模拟子进程提前退出 + EADDRINUSE 触发端口 0 回退
  let spawnAttempt = 0;
  const fallbackLifecycle = createDaemonLifecycleOps({
    stateDir: dir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 39999,
    version: "1.5.0-test",
    maxLogBytes: 8192,
    maxLogFiles: 2,
    allowNonLoopback: false,
    containerBridge: false,
    allowPortFallback: true,
    daemonEntry: path.resolve("scripts/hub-daemon.mjs"),
    spawnImpl: () => {
      spawnAttempt += 1;
      const ch = new EventEmitter();
      ch.pid = 998877;
      ch.exitCode = null;
      ch.signalCode = null;
      ch.unref = () => {};
      if (spawnAttempt === 1) {
        fs.appendFileSync(files.logFile, "listen EADDRINUSE: address already in use\n", "utf8");
      } else {
        fs.appendFileSync(files.logFile, "fatal startup err\n", "utf8");
      }
      queueMicrotask(() => ch.emit("exit", 1, null));
      return ch;
    },
    storage,
    getOwnedServer: () => null,
    startControlPlane: async () => {
      throw new Error("unused");
    }
  });
  await assert.rejects(() => fallbackLifecycle.startDetached({ startTimeoutMs: 1000 }), /exited before becoming ready/i);
  assert.equal(spawnAttempt, 2);

  // 验证 detached 启动成功握手（真实 HTTP /healthz & /status server，fake child pid = process.pid 仅用于 isPidAlive 校验并只通过 mock HTTP probe 退出）
  const mockSrv = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      sendJsonResponse(res, 200, { ok: true, pid: process.pid });
    } else if (req.url === "/status") {
      sendJsonResponse(res, 200, { ok: true, running: true, pid: process.pid, port: mockSrv.address().port });
    } else {
      sendJsonResponse(res, 400, { ok: false, error: "bad mock req" });
    }
  });
  await new Promise((resolve) => mockSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => mockSrv.close());
  const mockPort = mockSrv.address().port;

  const remoteLifecycle = createDaemonLifecycleOps({
    stateDir: dir,
    files,
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: mockPort,
    version: "1.5.0-test",
    maxLogBytes: 8192,
    maxLogFiles: 2,
    allowNonLoopback: false,
    containerBridge: false,
    allowPortFallback: false,
    daemonEntry: path.resolve("scripts/hub-daemon.mjs"),
    spawnImpl: () => {
      const ch = new EventEmitter();
      ch.pid = process.pid;
      ch.exitCode = null;
      ch.signalCode = null;
      ch.unref = () => {};
      storage.writeStateFile({ pid: process.pid, host: "127.0.0.1", port: mockPort, status: "running" });
      return ch;
    },
    storage,
    getOwnedServer: () => null,
    startControlPlane: async () => {
      throw new Error("unused");
    }
  });
  const remoteStarted = await remoteLifecycle.startDetached({ startTimeoutMs: 2000 });
  assert.equal(remoteStarted.running, true);
  assert.equal(remoteStarted.reachable, true);
  await assert.rejects(
    () => remoteLifecycle.requestControl("POST", "/fail-endpoint", {}),
    /bad mock req/i
  );
  // 清理避免残留 PID 文件引用 process.pid
  fs.rmSync(files.stateFile, { force: true });
  fs.rmSync(files.lockFile, { force: true });
  fs.rmSync(files.pidFile, { force: true });
});

test("hub pi-rpc-backend 在 auto/plan 模式下放行 ask_user 选项卡片、透传 responseValue 并提取 Diff/问答元数据", async () => {
  for (const mode of ["auto", "plan"]) {
    let activeChild = null;
    const stdinCommands = [];
    const backend = createDefaultPiRpcSessionBackend({
      cliPath: "fake-pi.mjs",
      isSandboxed: () => false,
      spawnImpl: () => {
        activeChild = createFakeChildProcess((cmd, child) => {
          stdinCommands.push(cmd);
          if (cmd.type === "get_state") {
            child.stdout.write(
              `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionId: `s-${mode}`, isStreaming: false } })}\n`
            );
          } else if (cmd.type === "get_commands") {
            child.stdout.write(
              `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [{ name: "mode" }] } })}\n`
            );
          } else if (cmd.type === "prompt" && String(cmd.message).startsWith("/mode")) {
            child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true })}\n`);
          }
        });
        return activeChild;
      }
    });

    const events = [];
    backend.onEvent((ev) => events.push(ev));
    await backend.start({
      sessionId: `sess-ask-${mode}`,
      cwd: process.cwd(),
      permissionMode: mode
    });

    // 1) 发送 ask_user select 请求（含推荐项与多选项）
    activeChild.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_start",
        toolCallId: `tc-ask-${mode}`,
        toolName: "ask_user",
        args: {
          question: "模板语法用哪种？",
          options: [
            { label: "{name} 单花括号 (Recommended)", description: "与 i18n 一致" },
            { label: "{{name}} 双花括号", description: "Mustache 风格" }
          ]
        }
      })}\n`
    );
    activeChild.stdout.write(
      `${JSON.stringify({
        type: "extension_ui_request",
        id: `ask-req-${mode}`,
        method: "select",
        title: "模板语法用哪种？",
        options: ["{name} 单花括号 (Recommended)\n与 i18n 一致", "{{name}} 双花括号\nMustache 风格"]
      })}\n`
    );
    await waitForCondition(() =>
      events.some((ev) => ev.type === "approval_requested" && ev.approval?.id === `ask-req-${mode}`)
    );

    // auto 和 plan 模式下绝不能自动选第 1 项或拦截 cancelled
    const autoUiResponses = stdinCommands.filter((c) => c.type === "extension_ui_response");
    assert.equal(autoUiResponses.length, 0, `${mode} 模式下 ask_user 绝不能自动应答或被拦截`);

    const reqEvent = events.find((ev) => ev.type === "approval_requested");
    assert.ok(reqEvent, `${mode} 模式应发射 approval_requested`);
    assert.equal(reqEvent.approval.interactionKind, "ask_user");
    assert.equal(reqEvent.approval.dialogMethod, "select");
    assert.deepEqual(reqEvent.approval.options, [
      "{name} 单花括号 (Recommended)\n与 i18n 一致",
      "{{name}} 双花括号\nMustache 风格"
    ]);

    // 通过 session-approvals 注册表传自定义选项/responseValue 回传
    const regEvents = [];
    const res = await resolveManagedApprovalInRegistry({
      managedSessions: new Map([
        [
          `sess-ask-${mode}`,
          {
            sessionId: `sess-ask-${mode}`,
            status: "waiting_approval",
            isRunning: true,
            backend,
            pendingApprovals: new Map([[`ask-req-${mode}`, reqEvent.approval]])
          }
        ]
      ]),
      storage: { appendLog: () => {} },
      token: "tok",
      handleSessionEvent: (_entry, ev) => regEvents.push(ev),
      rawParams: {
        sessionId: `sess-ask-${mode}`,
        approvalId: `ask-req-${mode}`,
        decision: "approve",
        responseValue: "{{name}} 双花括号\nMustache 风格"
      }
    });
    assert.equal(res.resolved, true);
    assert.equal(regEvents[0].decision, "approve");

    const uiReply = stdinCommands.find(
      (c) => c.type === "extension_ui_response" && c.id === `ask-req-${mode}`
    );
    assert.deepEqual(uiReply, {
      type: "extension_ui_response",
      id: `ask-req-${mode}`,
      value: "{{name}} 双花括号\nMustache 风格"
    });

    // 2) 自定义自由回答与 ask_user/edit 工具元数据提取
    activeChild.stdout.write(
      `${JSON.stringify({
        type: "extension_ui_request",
        id: `ask-custom-${mode}`,
        method: "select",
        title: "目标目录?",
        options: [".claude/skills/", ".agents/skills/"]
      })}\n`
    );
    await waitForCondition(() =>
      backend.getPendingApprovals().some((a) => a.id === `ask-custom-${mode}`)
    );
    assert.equal(
      backend.resolveApprovalDialog(`ask-custom-${mode}`, "approve", "放到 src/templates/"),
      true
    );
    const customReply = stdinCommands.find(
      (c) => c.type === "extension_ui_response" && c.id === `ask-custom-${mode}`
    );
    assert.deepEqual(customReply, {
      type: "extension_ui_response",
      id: `ask-custom-${mode}`,
      value: "放到 src/templates/"
    });

    activeChild.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_end",
        toolCallId: `tc-ask-${mode}`,
        toolName: "ask_user",
        result: {
          content: [{ type: "text", text: "User selected option 2: {{name}} 双花括号" }],
          details: {
            question: "模板语法用哪种？",
            options: ["{name} 单花括号 (Recommended)", "{{name}} 双花括号"],
            answer: "{{name}} 双花括号",
            wasCustom: false,
            cancelled: false
          }
        },
        isError: false
      })}\n`
    );
    activeChild.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_start",
        toolCallId: `tc-edit-${mode}`,
        toolName: "edit",
        args: { path: "src/greeter.mjs" }
      })}\n`
    );
    activeChild.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_end",
        toolCallId: `tc-edit-${mode}`,
        toolName: "edit",
        result: {
          content: [{ type: "text", text: "ok" }],
          details: { diff: "--- a/src/greeter.mjs\n+++ b/src/greeter.mjs\n@@ -1 +1,2 @@\n-old\n+new1\n+new2" }
        },
        isError: false
      })}\n`
    );
    await waitForCondition(() =>
      events.some((e) => e.type === "tool_end" && e.toolId === `tc-edit-${mode}`)
    );

    const askStart = events.find((e) => e.type === "tool_start" && e.tool?.id === `tc-ask-${mode}`);
    const askEnd = events.find((e) => e.type === "tool_end" && e.toolId === `tc-ask-${mode}`);
    assert.equal(askStart?.tool?.askUser?.question, "模板语法用哪种？");
    assert.equal(askEnd?.askUser?.answer, "{{name}} 双花括号");

    const editStart = events.find((e) => e.type === "tool_start" && e.tool?.id === `tc-edit-${mode}`);
    const editEnd = events.find((e) => e.type === "tool_end" && e.toolId === `tc-edit-${mode}`);
    assert.equal(editStart?.tool?.filePath, "src/greeter.mjs");
    assert.equal(editEnd?.diffAdded, 2);
    assert.equal(editEnd?.diffRemoved, 1);

    await backend.stop();
  }
});

test("[P0-02] allowAutoApprove blocks high/blocked risks in auto mode and un-sandboxed bypass", async () => {
  const stdinCommands = [];
  let activeChild = null;
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "fake-pi.mjs",
    isSandboxed: () => false,
    spawnImpl: () => {
      activeChild = createFakeChildProcess((cmd, child) => {
        stdinCommands.push(cmd);
        if (cmd.type === "get_state") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionId: "s-auto", isStreaming: false } })}\n`
          );
        } else if (cmd.type === "get_commands") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [{ name: "mode" }] } })}\n`
          );
        } else if (cmd.type === "prompt") {
          child.stdout.write(`${JSON.stringify({ type: "response", id: cmd.id, success: true })}\n`);
        }
      });
      return activeChild;
    }
  });

  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({
    sessionId: "sess-p002-auto",
    cwd: process.cwd(),
    permissionMode: "auto"
  });

  // 1) high-risk structured event in auto mode MUST NOT auto-approve
  const highReq = createApprovalRequestEvent({
    approvalId: "ap-high-1",
    toolCallId: "ap-high-1",
    toolName: "bash",
    risk: "high",
    reason: "Destructive rm -rf",
    summary: "rm -rf ./tmp"
  });
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "st-high-1",
      method: "setStatus",
      statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
      statusText: encodeStructuredApprovalStatus(highReq)
    })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "dlg-high-1",
      method: "select",
      title: "[approval:ap-high-1] High-risk bash action",
      message: "rm -rf ./tmp",
      options: ["Approve this call", "Deny this call"]
    })}\n`
  );

  // 2) blocked legacy fallback in auto mode MUST NOT auto-approve
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "dlg-blocked-1",
      method: "confirm",
      title: "[approval:ap-blocked-1] Blocked bash action",
      message: "sudo mkfs.ext4 /dev/sda1"
    })}\n`
  );

  // 3) medium-risk non-escalation in auto mode IS auto-approved
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "dlg-med-1",
      method: "confirm",
      title: "[approval:ap-med-1] Medium-risk write action",
      message: "../notes.md"
    })}\n`
  );

  await waitForCondition(
    () =>
      events.filter((e) => e.type === "approval_requested").length >= 2 &&
      stdinCommands.some((c) => c.type === "extension_ui_response" && c.id === "dlg-med-1")
  );

  const autoResponses = stdinCommands.filter((c) => c.type === "extension_ui_response");
  assert.deepEqual(
    autoResponses.map((r) => r.id),
    ["dlg-med-1"],
    "only medium non-escalation approval may auto-approve in auto mode"
  );
  assert.deepEqual(autoResponses[0], {
    type: "extension_ui_response",
    id: "dlg-med-1",
    confirmed: true
  });

  const requestedIds = events
    .filter((e) => e.type === "approval_requested")
    .map((e) => e.approval.id);
  assert.deepEqual(requestedIds, ["ap-high-1", "ap-blocked-1"]);

  await backend.stop();
});

test("[P0-07] Hub Daemon isolates staged approvals from ask_user dialogs and purges on approval.resolved", async () => {
  const stdinCommands = [];
  let activeChild = null;
  const backend = createDefaultPiRpcSessionBackend({
    cliPath: "fake-pi.mjs",
    isSandboxed: () => false,
    spawnImpl: () => {
      activeChild = createFakeChildProcess((cmd, child) => {
        stdinCommands.push(cmd);
        if (cmd.type === "get_state") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { sessionId: "s-iso", isStreaming: false } })}\n`
          );
        } else if (cmd.type === "get_commands") {
          child.stdout.write(
            `${JSON.stringify({ type: "response", id: cmd.id, success: true, data: { commands: [] } })}\n`
          );
        }
      });
      return activeChild;
    }
  });

  const events = [];
  backend.onEvent((ev) => events.push(ev));
  await backend.start({
    sessionId: "sess-p007-iso",
    cwd: process.cwd(),
    permissionMode: "plan"
  });

  // 1) Stage approval, then emit ask_user select without tool_execution_start (question options)
  // and with tool_execution_start — neither may swallow ap-keep-1!
  const keepEv = createApprovalRequestEvent({
    approvalId: "ap-keep-1",
    toolCallId: "ap-keep-1",
    toolName: "bash",
    risk: "high",
    reason: "Push branch",
    summary: "git push origin main"
  });
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "st-keep-1",
      method: "setStatus",
      statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
      statusText: encodeStructuredApprovalStatus(keepEv)
    })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "ask-no-tool-start",
      method: "select",
      title: "Select target format",
      options: ["JSON", "Markdown"]
    })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "tc-ask-1",
      toolName: "ask_user",
      args: { question: "Proceed?" }
    })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "ask-confirm-running",
      method: "confirm",
      title: "Confirm choice",
      message: "Continue with SQLite?"
    })}\n`
  );
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "tc-ask-1",
      toolName: "ask_user",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false
    })}\n`
  );

  // Now emit approval.resolved for ap-keep-1 before dialog opens -> should clear staged entry
  const resolvedEv = createApprovalResolvedEvent({
    approvalId: "ap-keep-1",
    toolCallId: "ap-keep-1",
    toolName: "bash",
    outcome: "approved",
    reason: "Approved via web"
  });
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "st-res-1",
      method: "setStatus",
      statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
      statusText: encodeStructuredApprovalStatus(resolvedEv)
    })}\n`
  );
  // 通过同流后续 notify 探针确保未消费 staged approval 的 setStatus 已被同步处理完毕
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "n-sync-res-1",
      method: "notify",
      notifyType: "info",
      message: "__staged_cleared_sync__"
    })}\n`
  );

  await waitForCondition(() =>
    events.some((e) => e.type === "system_notice" && e.message === "__staged_cleared_sync__")
  );

  const autoCancelled = stdinCommands.filter((c) => c.type === "extension_ui_response");
  assert.equal(autoCancelled.length, 0, "plan mode must never cancel ask_user even when approvals are staged");

  const approvals = events.filter((e) => e.type === "approval_requested").map((e) => e.approval);
  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].id, "ask-no-tool-start");
  assert.equal(approvals[0].interactionKind, "ask_user");
  assert.equal(approvals[1].id, "ask-confirm-running");
  assert.equal(approvals[1].interactionKind, "ask_user");

  // Unconsumed staged approval was purged by approval.resolved so opaque confirm is NOT hijacked into "git push origin main"
  activeChild.stdout.write(
    `${JSON.stringify({
      type: "extension_ui_request",
      id: "req-after-resolve",
      method: "confirm",
      title: "Plain prompt",
      message: "Continue?"
    })}\n`
  );
  await waitForCondition(() =>
    events.some((e) => e.type === "approval_requested" && e.approval?.id === "req-after-resolve")
  );

  const blockedNotices = events.filter(
    (e) => e.type === "system_notice" && e.message.includes("Blocked interactive approval")
  );
  assert.equal(blockedNotices.length, 0, "resolved staged approval must be purged and never hijack plain confirm");
  const afterResolveItem = events
    .filter((e) => e.type === "approval_requested")
    .map((e) => e.approval)
    .find((a) => a.id === "req-after-resolve");
  assert.equal(afterResolveItem?.interactionKind, "ask_user");
  assert.equal(afterResolveItem?.summary, "Continue?");

  await backend.stop();
});

test("Stage 1 回归: validateSafePiRpcSpawnArgs 放行 --tools -bash 减法语法且 revokeManagedApprovalRule 精确匹配 id 与 cwd", async (t) => {
  assert.deepEqual(validateSafePiRpcSpawnArgs(["--tools", "-bash"]), ["--tools", "-bash"]);
  assert.deepEqual(validateSafePiRpcSpawnArgs(["--tools=-bash,+grep"]), ["--tools", "-bash,+grep"]);
  assert.throws(() => validateSafePiRpcSpawnArgs(["--tools", "--extension"]), /Invalid value/);
  assert.throws(() => validateSafePiRpcSpawnArgs(["--model", "-bad"]), /Invalid value/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hub-revoke-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cwdA = path.join(tmpDir, "proj-a");
  const cwdB = path.join(tmpDir, "proj-b");
  fs.mkdirSync(cwdA, { recursive: true });
  fs.mkdirSync(cwdB, { recursive: true });

  const makeRuleBackend = (rules) => ({
    kind: "pi_rpc",
    isAlive: () => true,
    isRunning: () => false,
    start: async () => {},
    stop: async () => {},
    onEvent: () => () => {},
    onExit: () => () => {},
    getPendingApprovals: () => [],
    listSessionApprovalRules: () => rules.map((r) => ({ ...r })),
    revokeSessionApprovalRule: async (target) => {
      if (!target || target === "*") {
        const removed = rules.length;
        rules.length = 0;
        return removed;
      }
      let removed = 0;
      for (let i = rules.length - 1; i >= 0; i -= 1) {
        if (rules[i].id === target || rules[i].signature === target) {
          rules.splice(i, 1);
          removed += 1;
        }
      }
      return removed;
    }
  });

  const rulesA = [
    { id: "sar_1_a", signature: "bash:npm test", summary: "npm test", toolName: "bash" },
    { id: "sar_2_a", signature: "edit:src/*", summary: "edit src", toolName: "edit" }
  ];
  const rulesB = [
    { id: "sar_1_b", signature: "bash:cargo test", summary: "cargo test", toolName: "bash" }
  ];

  const storage = createHubStorage({
    stateDir: tmpDir,
    files: makeFilesLayout(tmpDir),
    platform: process.platform,
    effectiveHost: "127.0.0.1",
    parsedPort: 0,
    maxLogBytes: 4096,
    maxLogFiles: 1
  });
  const token = storage.ensureToken();
  const eventBuffer = createManagedEventBuffer(64, () => token);
  const registry = createManagedSessionRegistry({
    platform: process.platform,
    isSandboxed: () => true,
    storage,
    token,
    eventBuffer,
    runtimeState: { activeClients: [], detachedSessions: [] },
    sessionBackendFactory: (opts) => (opts.sessionId === "s-a" ? makeRuleBackend(rulesA) : makeRuleBackend(rulesB))
  });

  await registry.ensureManagedSession({ sessionId: "s-a", cwd: cwdA, cliPath: "fake.mjs" });
  await registry.ensureManagedSession({ sessionId: "s-b", cwd: cwdB, cliPath: "fake.mjs" });

  // 1) 通过 id 精确吊销单条规则，不得清空同会话另一条或跨会话规则
  const rSingle = await registry.revokeManagedApprovalRule({ sessionId: "s-a", id: "sar_1_a" });
  assert.equal(rSingle.removed, 1);
  assert.deepEqual(rulesA.map((r) => r.id), ["sar_2_a"]);
  assert.deepEqual(rulesB.map((r) => r.id), ["sar_1_b"]);

  // 2) 不传 sessionId 但传 cwd 与 id，仅吊销匹配 cwd 的会话规则
  const rByCwd = await registry.revokeManagedApprovalRule({ cwd: cwdA, id: "sar_2_a" });
  assert.equal(rByCwd.removed, 1);
  assert.equal(rulesA.length, 0);
  assert.equal(rulesB.length, 1, "其他 cwd 会话规则不得误清空");

  // 3) 显式传入空白规则 ID 必须报错 400 EINVAL，绝不可退化为全量清空
  await assert.rejects(
    () => registry.revokeManagedApprovalRule({ sessionId: "s-b", id: "   " }),
    (err) => err?.code === "EINVAL"
  );
  assert.equal(rulesB.length, 1);
});
