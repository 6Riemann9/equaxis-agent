import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { generateRelayToken, signApprovalAction } from "../../src/pa-relay/protocol.mjs";
import { startLocalPaRelay } from "../../src/pa-relay/local-relay.mjs";
import { loadMainModule } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

function createFakeAgentBackend(hooks = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const pendingApprovals = [];
  const calls = [];
  let alive = false;
  let running = false;
  let thinkingLevel = "medium";

  return {
    kind: "pi_rpc",
    calls,
    emit(ev) {
      for (const fn of eventListeners) fn(ev);
    },
    async start(startOpts) {
      calls.push({ op: "start", startOpts });
      alive = true;
    },
    async stop() {
      calls.push({ op: "stop" });
      alive = false;
      running = false;
    },
    async detach() {
      alive = false;
    },
    async prompt(params) {
      calls.push({ op: "prompt", params });
      running = true;
      await hooks.onPrompt?.({
        params,
        emit: (ev) => {
          for (const fn of eventListeners) fn(ev);
        },
        addPendingApproval: (item) => {
          pendingApprovals.push(item);
        },
        setRunning: (next) => {
          running = next;
        }
      });
      return { disposition: "started" };
    },
    async abort() {
      calls.push({ op: "abort" });
      running = false;
    },
    async setMode(mode) {
      calls.push({ op: "setMode", mode });
      return true;
    },
    async setModel(provider, modelId) {
      calls.push({ op: "setModel", provider, modelId });
      return { provider, id: modelId };
    },
    async setThinkingLevel(level) {
      calls.push({ op: "setThinkingLevel", level });
      thinkingLevel = level;
    },
    async getState() {
      return { isRunning: running, thinkingLevel };
    },
    getPendingApprovals() {
      return [...pendingApprovals];
    },
    resolveApprovalDialog(id, decision, responseValue) {
      calls.push({ op: "resolveApprovalDialog", id, decision, responseValue });
      const idx = pendingApprovals.findIndex((item) => item.id === id);
      if (idx >= 0) pendingApprovals.splice(idx, 1);
      hooks.onResolveApproval?.({ id, decision, responseValue });
      return true;
    },
    listSessionApprovalRules() {
      return [];
    },
    async revokeSessionApprovalRule() {
      return 0;
    },
    isAlive: () => alive,
    isRunning: () => running,
    isPermissionModeSynced: () => true,
    onEvent(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    }
  };
}

async function waitFor(predicate, timeoutMs = 6000, message = "condition timed out") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(typeof message === "function" ? message() : message);
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "pa-test@example.com"], {
    cwd: repoDir,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "PA Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "tracked.txt"), "line1\nline2\n", "utf8");
  execFileSync("git", ["add", "tracked.txt"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

test("DesktopRuntime + PaFleetManager 双向桥接：配置、快照、远程派单、流式事件、ask_user 验签审批、Git Diff 与离线队列", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-fleet-"));
  const repoDir = path.join(tmpDir, "workspace-repo");
  const stateDir = path.join(tmpDir, "desktop-state");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-agent");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "settings.json"),
    JSON.stringify({ version: 1, system: { hubDaemonManaged: false } }),
    "utf8"
  );
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(path.join(piAgentHomeDir, ".equaxis", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(piAgentHomeDir, ".equaxis", "agent", "models.json"),
    JSON.stringify({
      providers: {
        magpie: {
          models: [
            { id: "auto/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true },
            { id: "auto/gpt-5.4", name: "GPT 5.4", reasoning: true }
          ]
        }
      }
    }),
    "utf8"
  );
  initTempGitRepo(repoDir);

  const relayToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: relayToken,
    stateFile: path.join(tmpDir, "relay-state.json")
  });

  const { DesktopRuntime } = await loadMainModule("desktop-runtime");
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoDir,
    settingsFile: path.join(stateDir, "settings.json"),
    uiStateFile: path.join(stateDir, "ui-state.json"),
    projectsFile: path.join(stateDir, "projects.json"),
    scratchSessionsDir: path.join(stateDir, "scratch"),
    piAgentHomeDir,
    paHomeDir,
    autoStartScheduleRunner: false,
    autoStartPaFleet: true
  });

  const backendCalls = [];
  const approvalEvents = [];
  let activeBackend = null;

  const backendFactory = (context) => {
    activeBackend = createFakeAgentBackend({
      async onPrompt({ params, emit, addPendingApproval, setRunning }) {
        backendCalls.push(params.message);
        const approvalId = "apr-ask-1";
        const approvalItem = {
          id: approvalId,
          sessionId: context.sessionId,
          cwd: repoDir,
          toolName: "ask_user",
          risk: "low",
          summary: "Choose deployment target",
          createdAt: new Date().toISOString(),
          interactionKind: "ask_user",
          dialogMethod: "select",
          options: ["staging", "production"],
          placeholder: "pick one"
        };
        addPendingApproval(approvalItem);
        setRunning(true);
        emit({ sessionId: context.sessionId, type: "status", isRunning: true });
        emit({ sessionId: context.sessionId, type: "message_start", messageId: "msg-1" });
        emit({
          sessionId: context.sessionId,
          type: "text_delta",
          messageId: "msg-1",
          delta: `Echo:${params.message}`
        });
        emit({
          sessionId: context.sessionId,
          type: "approval_requested",
          approval: approvalItem
        });
      },
      onResolveApproval(info) {
        approvalEvents.push(info);
        if (activeBackend) {
          activeBackend.emit({
            sessionId: context.sessionId,
            type: "approval_resolved",
            id: info.id,
            decision: info.decision
          });
          activeBackend.emit({
            sessionId: context.sessionId,
            type: "text_delta",
            messageId: "msg-1",
            delta: `Selected:${info.responseValue ?? ""}`
          });
          activeBackend.emit({ sessionId: context.sessionId, type: "agent_end" });
          activeBackend.emit({ sessionId: context.sessionId, type: "status", isRunning: false });
        }
      }
    });
    return activeBackend;
  };
  runtime.agentBridge.registerBackendFactory("pi", backendFactory);
  runtime.agentBridge.registerBackendFactory("pi_rpc", backendFactory);
  runtime.agentBridge.registerBackendFactory("hub", backendFactory);

  const receivedPaEvents = [];
  const unsubEvents = runtime.onPaEvent((ev) => receivedPaEvents.push(ev));

  t.after(async () => {
    unsubEvents();
    await runtime.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Update config & auto-connect both Node Uplink and Fleet Client
  const configuredState = await runtime.paUpdateConfig({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "win-dev-01",
    nodeName: "Windows-Workstation",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });

  assert.equal(configuredState.config.configured, true);
  assert.equal(configuredState.config.nodeId, "win-dev-01");
  assert.equal(configuredState.config.nodeName, "Windows-Workstation");
  assert.equal(configuredState.config.hasToken, true);
  assert.equal(configuredState.mobileUrl, `${relay.baseUrl}/#token=${encodeURIComponent(relayToken)}`);
  assert.ok(configuredState.joinCommand?.includes("node scripts/equaxis.mjs pa link"));
  assert.ok(fs.existsSync(path.join(paHomeDir, ".equaxis", "pa-node.json")));
  assert.ok(fs.existsSync(path.join(paHomeDir, ".equaxis", "pa-desktop.json")));

  const onlineState = await waitFor(async () => {
    const snap = await runtime.paGetState();
    const node = snap.fleet.nodes.find((n) => n.nodeId === "win-dev-01" && n.online);
    return snap.localStatus.nodeConnected && snap.localStatus.clientConnected && node ? snap : null;
  }, 6000, "node did not appear online in fleet state");

  assert.ok(onlineState.fleet.nodes[0].projects.some((p) => path.resolve(p.path) === path.resolve(repoDir)));

  // 2. Remote get models
  const modelsRes = await runtime.paRemoteGetModels({ nodeId: "win-dev-01", cwd: repoDir });
  assert.ok(Array.isArray(modelsRes.models));
  assert.ok(modelsRes.models.length > 0);

  // 3. Remote dispatch -> creates session, streams coalesced node_events, triggers local_sessions_changed & ask_user snapshot
  const dispatchRes = await runtime.paRemoteDispatch({
    nodeId: "win-dev-01",
    cwd: repoDir,
    prompt: "Run status check token=sk-secretvalue1234567890123456"
  });
  assert.equal(dispatchRes.ok, true);
  assert.equal(dispatchRes.reused, false);
  assert.ok(dispatchRes.sessionId);
  assert.ok(dispatchRes.sessionFile?.endsWith(".jsonl"));

  assert.ok(
    receivedPaEvents.some(
      (ev) => ev.type === "local_sessions_changed" && ev.reason === "pa_dispatch" && ev.sessionId === dispatchRes.sessionId
    ),
    "expected local_sessions_changed event after PA dispatch"
  );

  assert.ok(backendCalls.length > 0, `expected fake backend prompt to be called; received events: ${JSON.stringify(receivedPaEvents.map((e) => e.type))}`);

  await waitFor(
    () =>
      receivedPaEvents.some(
        (ev) =>
          ev.type === "node_events" &&
          ev.nodeId === "win-dev-01" &&
          ev.events.some((inner) => inner.type === "text_delta")
      ),
    3000,
    () =>
      `expected coalesced node_events text_delta; got events=${JSON.stringify(
        receivedPaEvents.map((ev) =>
          ev.type === "node_events"
            ? { type: ev.type, nodeId: ev.nodeId, inner: ev.events.map((x) => x.type) }
            : { type: ev.type }
        )
      )}`
  );

  // Check secret scrubbing on coalesced stream event
  const deltaEvent = receivedPaEvents
    .filter((ev) => ev.type === "node_events")
    .flatMap((ev) => ev.events)
    .find((inner) => inner.type === "text_delta" && String(inner.delta ?? "").includes("Echo:"));
  assert.ok(deltaEvent);
  assert.equal(String(deltaEvent.delta).includes("sk-secretvalue"), false);

  // 4. Verify fleet snapshot captures ask_user metadata + resolve with signed HMAC & responseValue
  const stateWithApproval = await waitFor(async () => {
    const snap = await runtime.paGetState();
    const node = snap.fleet.nodes.find((n) => n.nodeId === "win-dev-01");
    const ap = node?.pendingApprovals?.find((a) => a.id === "apr-ask-1");
    return ap ? { snap, ap } : null;
  }, 5000, "expected ask_user pending approval in fleet state");

  assert.equal(stateWithApproval.ap.interactionKind, "ask_user");
  assert.deepEqual(stateWithApproval.ap.options, ["staging", "production"]);

  const resolveRes = await runtime.paRemoteResolveApproval({
    nodeId: "win-dev-01",
    sessionId: dispatchRes.sessionId,
    approvalId: "apr-ask-1",
    decision: "approve",
    responseValue: "staging"
  });
  assert.equal(resolveRes.ok, true);
  assert.deepEqual(approvalEvents[0], {
    id: "apr-ask-1",
    decision: "approve",
    responseValue: "staging"
  });

  // 5. Forged HMAC approval signature directly over /ws/node must fail verification
  const forgedReply = await new Promise((resolve, reject) => {
    const rogueClient = new WebSocket(`${relay.baseUrl.replace(/^http/, "ws")}/ws/client?token=${encodeURIComponent(relayToken)}`);
    const timer = setTimeout(() => {
      rogueClient.close();
      reject(new Error("timed out waiting for forged approval rejection"));
    }, 5000);
    rogueClient.addEventListener("open", () => {
      const badSig = signApprovalAction("wrong-secret", {
        nodeId: "win-dev-01",
        sessionId: dispatchRes.sessionId,
        approvalId: "apr-ask-1",
        decision: "approve"
      });
      rogueClient.send(
        JSON.stringify({
          type: "client_cmd",
          cmdId: "forged-cmd-1",
          nodeId: "win-dev-01",
          action: "resolve_approval",
          payload: {
            sessionId: dispatchRes.sessionId,
            approvalId: "apr-ask-1",
            decision: "approve",
            ...badSig
          }
        })
      );
    });
    rogueClient.addEventListener("message", (evt) => {
      const frame = JSON.parse(String(evt.data));
      if (frame.type === "cmd_result" && frame.cmdId === "forged-cmd-1") {
        clearTimeout(timer);
        rogueClient.close();
        resolve(frame);
      }
    });
  });
  assert.equal(forgedReply.ok, false);
  assert.match(String(forgedReply.error ?? ""), /signature rejected/i);

  // 6. Control commands & abort
  const modeRes = await runtime.paRemoteSetControl({
    nodeId: "win-dev-01",
    sessionId: dispatchRes.sessionId,
    action: "set_mode",
    permissionMode: "acceptEdits"
  });
  assert.equal(modeRes.ok, true);
  assert.equal(modeRes.permissionMode, "acceptEdits");

  const modelCtrlRes = await runtime.paRemoteSetControl({
    nodeId: "win-dev-01",
    sessionId: dispatchRes.sessionId,
    action: "set_model",
    provider: modelsRes.models[0].provider,
    modelId: modelsRes.models[0].id
  });
  assert.equal(modelCtrlRes.ok, true);

  const thinkCtrlRes = await runtime.paRemoteSetControl({
    nodeId: "win-dev-01",
    sessionId: dispatchRes.sessionId,
    action: "set_thinking",
    thinkingLevel: "high"
  });
  assert.equal(thinkCtrlRes.ok, true);

  const abortRes = await runtime.paRemoteAbort({
    nodeId: "win-dev-01",
    sessionId: dispatchRes.sessionId
  });
  assert.equal(abortRes.ok, true);

  // 7. Remote session list, history read + path traversal denial
  const listRes = await runtime.paRemoteListSessions({
    nodeId: "win-dev-01",
    cwd: repoDir,
    limit: 10
  });
  assert.ok(listRes.sessions.some((s) => s.sessionId === dispatchRes.sessionId));

  // Ensure deferred in-memory session file exists on disk with an oversized message + secret for remote history tests
  const hugeText = "A".repeat(22 * 1024) + "\nAPI_KEY=sk-live1234567890abcdefghijklmnop";
  fs.mkdirSync(path.dirname(dispatchRes.sessionFile), { recursive: true });
  if (!fs.existsSync(dispatchRes.sessionFile)) {
    fs.writeFileSync(
      dispatchRes.sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: dispatchRes.sessionId,
          timestamp: new Date().toISOString(),
          cwd: repoDir
        }),
        JSON.stringify({
          type: "message",
          id: "u-1",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: [{ type: "text", text: "Run status check" }] }
        })
      ].join("\n") + "\n",
      "utf8"
    );
  }
  fs.appendFileSync(
    dispatchRes.sessionFile,
    `${JSON.stringify({
      type: "message",
      id: "m-huge-1",
      parentId: "u-1",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: hugeText }] }
    })}\n`,
    "utf8"
  );

  const historyRes = await runtime.paRemoteReadHistory({
    nodeId: "win-dev-01",
    sessionId: dispatchRes.sessionId,
    sessionFile: dispatchRes.sessionFile,
    limit: 20
  });
  assert.equal(historyRes.sessionId, dispatchRes.sessionId);
  const lastMsg = historyRes.messages.at(-1);
  assert.ok(lastMsg);
  assert.equal(lastMsg.truncated, true);
  assert.equal(lastMsg.text.includes("sk-live123456"), false);

  const outsideFile = path.join(tmpDir, "outside.jsonl");
  fs.writeFileSync(outsideFile, "{}\n", "utf8");
  await assert.rejects(
    () =>
      runtime.paRemoteReadHistory({
        nodeId: "win-dev-01",
        sessionFile: outsideFile
      }),
    /outside authorized storage/i
  );

  // 8. Remote git diff + secret scrubbing + path escape denial
  fs.writeFileSync(path.join(repoDir, "tracked.txt"), "line1\nline2-updated\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "new-secret.txt"),
    "token=sk-diffsecret12345678901234567890\n",
    "utf8"
  );

  const diffOverview = await runtime.paRemoteGetDiff({ nodeId: "win-dev-01", cwd: repoDir });
  assert.equal(diffOverview.ok, true);
  assert.ok(diffOverview.files.some((f) => f.path === "tracked.txt"));
  assert.ok(diffOverview.files.some((f) => f.path === "new-secret.txt"));

  const untrackedDiff = await runtime.paRemoteGetDiffFile({
    nodeId: "win-dev-01",
    cwd: repoDir,
    filePath: "new-secret.txt"
  });
  assert.equal(untrackedDiff.ok, true);
  assert.equal(untrackedDiff.patch.includes("sk-diffsecret"), false);
  assert.ok(untrackedDiff.patch.includes("[REDACTED"));

  const escapedDiff = await runtime.paRemoteGetDiffFile({
    nodeId: "win-dev-01",
    cwd: repoDir,
    filePath: "../outside.jsonl"
  });
  assert.equal(escapedDiff.ok, false);
  assert.match(String(escapedDiff.error ?? ""), /outside workspace root/i);

  // 9. Disconnect node -> offline queue dispatch + drop/flush action
  await runtime.paDisconnectNode({ disableAutoConnect: true });
  await waitFor(async () => {
    const snap = await runtime.paGetState();
    const node = snap.fleet.nodes.find((n) => n.nodeId === "win-dev-01");
    return !snap.localStatus.nodeConnected && node && !node.online;
  });

  const queuedRes = await runtime.paRemoteDispatch({
    nodeId: "win-dev-01",
    cwd: repoDir,
    prompt: "Offline queued prompt"
  });
  assert.equal(queuedRes.queuedOffline, true);

  const offlineState = await waitFor(async () => {
    const snap = await runtime.paGetState();
    return snap.fleet.offlineQueue.length > 0 ? snap : null;
  });
  const queuedId = offlineState.fleet.offlineQueue[0].id;
  const dropped = await runtime.paRemoteOfflineAction({ id: queuedId, action: "drop" });
  assert.equal(dropped.ok, true);
  assert.equal(dropped.fleet.offlineQueue.some((q) => q.id === queuedId), false);
});

test("PaFleetManager 单元验证：sessionIndexSynced 防抖通知、disconnectFleet/connectFleet 与 offline flush", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-unit-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-agent");
  const sessionsDir = path.join(piAgentHomeDir, ".equaxis", "agent", "sessions", "demo");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  const sessionPath = path.join(sessionsDir, "s-budget.jsonl");
  fs.writeFileSync(sessionPath, "{}\n", "utf8");

  const relayToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: relayToken,
    stateFile: path.join(tmpDir, "relay.json")
  });

  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  let indexSyncListener = null;
  const dispatchedPrompts = [];

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    snapshotIntervalMs: 60_000,
    coalesceMs: 30,
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir,
      piAgentHomeDir,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () => [],
      sessionsRead: async () => ({
        session: { id: "s-budget", cwd: workDir, path: sessionPath, name: "Budget", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messageCount: 60, permissionMode: "default" },
        messages: [],
        model: { provider: "magpie", modelId: "auto/gpt-5.4" },
        thinkingLevel: "medium"
      }),
      sessionsReadRange: async () => ({
        sessionId: "s-budget",
        sessionPath,
        totalMessages: 45,
        startIndex: 0,
        endIndex: 45,
        hasMoreBefore: false,
        messages: Array.from({ length: 45 }, (_, idx) => ({
          id: `m-${idx}`,
          role: "assistant",
          text: `msg-${idx}-` + "X".repeat(14 * 1024),
          timestamp: Date.now() + idx
        }))
      }),
      sessionsCreate: async () => ({
        session: { id: "s-new-1", cwd: workDir, path: sessionPath, name: "New", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messageCount: 0, permissionMode: "default" },
        messages: []
      }),
      agentSend: async (p) => {
        dispatchedPrompts.push(p.message);
        return { accepted: true, disposition: "started" };
      },
      agentAbort: async () => {},
      agentSetModel: async () => {},
      agentSetThinkingLevel: async () => {},
      setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
      modelsList: async () => [{ provider: "magpie", id: "auto/gpt-5.4", name: "GPT 5.4" }],
      approvalsList: async () => [],
      approvalsResolve: async () => ({ ok: true }),
      backgroundTasksSnapshot: async () => ({
        managedByHub: false,
        sessions: [],
        pendingApprovals: [],
        pendingApprovalCount: 0,
        totalRunning: 0,
        totalPendingApprovals: 0,
        latestCursor: 0,
        updatedAt: new Date().toISOString()
      }),
      onAgentEvent: () => () => {},
      onSessionIndexSynced: (fn) => {
        indexSyncListener = fn;
        return () => {
          indexSyncListener = null;
        };
      }
    }
  });

  const events = [];
  const unsub = manager.onEvent((ev) => events.push(ev));

  t.after(async () => {
    unsub();
    await manager.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await manager.updateConfig({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "node-unit-1",
    nodeName: "Unit Node",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });

  await waitFor(async () => {
    const st = await manager.getState();
    return st.localStatus.nodeConnected && st.localStatus.clientConnected && st.fleet.nodes.some((n) => n.nodeId === "node-unit-1" && n.online);
  });

  // 512 KiB history budget clamp -> older messages dropped with hasMore: true
  const history = await manager.remoteReadHistory({
    nodeId: "node-unit-1",
    sessionId: "s-budget",
    sessionFile: sessionPath
  });
  assert.equal(history.hasMore, true);
  assert.ok(history.messages.length < 45);
  assert.ok(Buffer.byteLength(JSON.stringify(history), "utf8") <= 512 * 1024);

  // sessionIndexSynced debounce -> local_sessions_changed
  assert.equal(typeof indexSyncListener, "function");
  indexSyncListener({ added: 1 });
  indexSyncListener({ added: 2 });
  await waitFor(
    () => events.some((ev) => ev.type === "local_sessions_changed" && ev.reason === "session_index_synced"),
    3000,
    "expected debounced session_index_synced notification"
  );

  // disconnectNode -> queue dispatch -> reconnectNode -> flush offline queue
  await manager.disconnectNode({ disableAutoConnect: false });
  await waitFor(async () => {
    const st = await manager.getState();
    return st.fleet.nodes.some((n) => n.nodeId === "node-unit-1" && !n.online);
  });

  const qRes = await manager.remoteDispatch({
    nodeId: "node-unit-1",
    cwd: workDir,
    prompt: "Flushed offline prompt"
  });
  assert.equal(qRes.queuedOffline, true);

  const queuedSnap = await waitFor(async () => {
    const st = await manager.getState();
    return st.fleet.offlineQueue.length === 1 ? st : null;
  });
  await manager.connectNode({});
  await waitFor(async () => {
    const st = await manager.getState();
    return st.fleet.nodes.some((n) => n.nodeId === "node-unit-1" && n.online);
  });

  const flushed = await manager.remoteOfflineAction({
    id: queuedSnap.fleet.offlineQueue[0].id,
    action: "flush"
  });
  assert.equal(flushed.ok, true);
  await waitFor(() => dispatchedPrompts.includes("Flushed offline prompt"), 3000, "expected flushed prompt to execute on reconnected node");

  // disconnectFleet blocks remote ops; connectFleet restores
  await manager.disconnectFleet({ disableAutoConnect: false });
  await assert.rejects(() => manager.remoteGetModels({ nodeId: "node-unit-1" }), /not connected/i);
  await manager.connectFleet({});
  const modelsAfterReconnect = await manager.remoteGetModels({ nodeId: "node-unit-1" });
  assert.equal(modelsAfterReconnect.models[0].id, "auto/gpt-5.4");
});

test("PaFleetManager.updateConfig 原子写盘后立即返回，不被不可达或慢握手 Relay WebSocket 阻塞", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-fast-save-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-agent");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(piAgentHomeDir, { recursive: true });

  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const wsAttempts = [];
  const createHangingWs = (url) => {
    wsAttempts.push(url);
    const listeners = new Map();
    return {
      readyState: 0,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      send() {},
      close() {
        this.readyState = 3;
        for (const fn of listeners.get("close") ?? []) {
          fn({ code: 1000, reason: "closed" });
        }
      }
    };
  };

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: createHangingWs,
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir,
      piAgentHomeDir,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () => [],
      sessionsRead: async () => {
        throw new Error("not used");
      },
      sessionsReadRange: async () => {
        throw new Error("not used");
      },
      sessionsCreate: async () => {
        throw new Error("not used");
      },
      agentSend: async () => ({ accepted: false, disposition: "unused" }),
      agentAbort: async () => {},
      agentSetModel: async () => {},
      agentSetThinkingLevel: async () => {},
      setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
      modelsList: async () => [],
      approvalsList: async () => [],
      approvalsResolve: async () => ({ ok: true }),
      backgroundTasksSnapshot: async () => ({
        managedByHub: false,
        sessions: [],
        pendingApprovals: [],
        pendingApprovalCount: 0,
        totalRunning: 0,
        totalPendingApprovals: 0,
        latestCursor: 0,
        updatedAt: new Date().toISOString()
      }),
      onAgentEvent: () => () => {}
    }
  });

  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const startedAt = Date.now();
  const snap = await manager.updateConfig({
    relayUrl: "http://192.0.2.1:9999",
    token: "tok-nonblocking-test-123456",
    nodeId: "node-fast-1",
    nodeName: "FastSaveNode",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1000, `updateConfig 不应等待外部 WebSocket 超时，实际耗时 ${elapsedMs}ms`);
  assert.equal(snap.config.configured, true);
  assert.equal(snap.config.relayUrl, "http://192.0.2.1:9999");
  assert.equal(snap.localStatus.nodeConnecting, true);
  assert.equal(snap.localStatus.clientConnecting, true);
  assert.ok(fs.existsSync(path.join(paHomeDir, ".equaxis", "pa-node.json")));

  await waitFor(() => wsAttempts.length >= 2, 2000, "expected background Node and Client WebSocket attempts");
});
