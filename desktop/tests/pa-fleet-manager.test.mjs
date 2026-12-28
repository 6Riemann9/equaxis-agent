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
    return snap.localStatus.nodeConnected &&
      snap.localStatus.clientConnected &&
      node &&
      Array.isArray(node.projects) &&
      node.projects.length > 0
      ? snap
      : null;
  }, 6000, "node did not appear online with projects in fleet state");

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

test("M2 可靠派单与事件流：dispatch_ack/turn_bound 先行、cmdId 幂等、conflict 拒绝、resume_session 与 ACK 离线队列", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-m2-dedup-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-agent");
  const sessionDir = path.join(piAgentHomeDir, ".equaxis", "agent", "sessions", "demo");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });

  const sessionPath = path.join(sessionDir, "s-m2.jsonl");
  fs.writeFileSync(sessionPath, "{}\n", "utf8");

  const relayToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: relayToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");

  let agentSendCount = 0;
  const dispatchedPrompts = [];
  let releaseAgentSend = null;
  let agentEventListener = null;

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    snapshotIntervalMs: 60_000,
    coalesceMs: 15,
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
        session: {
          id: "s-m2",
          cwd: workDir,
          path: sessionPath,
          name: "M2",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
          permissionMode: "default"
        },
        messages: []
      }),
      sessionsReadRange: async () => ({
        sessionId: "s-m2",
        sessionPath,
        totalMessages: 0,
        startIndex: 0,
        endIndex: 0,
        hasMoreBefore: false,
        messages: []
      }),
      sessionsCreate: async () => ({
        session: {
          id: "s-m2",
          cwd: workDir,
          path: sessionPath,
          name: "M2 Created",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
          permissionMode: "default"
        },
        messages: []
      }),
      agentSend: async (p) => {
        agentSendCount += 1;
        dispatchedPrompts.push(p.message);
        if (releaseAgentSend) {
          await new Promise((resolve) => {
            releaseAgentSend = resolve;
          });
        }
        return { accepted: true, disposition: "started" };
      },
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
      onAgentEvent: (fn) => {
        agentEventListener = fn;
        return () => {
          agentEventListener = null;
        };
      }
    }
  });

  const wireMsgs = [];
  const rawWs = new globalThis.WebSocket(
    `${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${encodeURIComponent(relayToken)}&deviceId=raw-client-1`
  );
  rawWs.addEventListener("message", (e) => {
    wireMsgs.push(JSON.parse(String(e.data)));
  });

  t.after(async () => {
    try {
      rawWs.close();
    } catch {
      // catch-ok: 测试收尾清理 ws
    }
    await manager.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await waitFor(() => rawWs.readyState === 1);
  await manager.updateConfig({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "node-m2",
    nodeName: "M2 Node",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(async () => {
    const st = await manager.getState();
    return (
      st.localStatus.nodeConnected &&
      st.localStatus.clientConnected &&
      st.fleet.nodes.some((n) => n.nodeId === "node-m2" && n.online && n.capabilities?.includes("dispatch_ack_v1"))
    );
  });

  // 挂起 agentSend 以证实 dispatch_ack 与 turn_bound 在 agentSend 返回前即已发回客户端
  let pendingResolve = () => {};
  releaseAgentSend = () => {};
  const origWaiter = new Promise((resolve) => {
    pendingResolve = resolve;
  });
  void origWaiter;
  rawWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "dedup-cmd-1",
      nodeId: "node-m2",
      action: "dispatch_task",
      payload: { prompt: "第一次执行", cwd: workDir }
    })
  );

  await waitFor(() =>
    wireMsgs.some((m) => m.type === "dispatch_ack" && m.cmdId === "dedup-cmd-1" && m.stage === "received")
  );
  await waitFor(() =>
    wireMsgs.some(
      (m) => m.type === "dispatch_ack" && m.cmdId === "dedup-cmd-1" && m.stage === "preparing_runtime"
    )
  );
  const bound = await waitFor(() =>
    wireMsgs.find((m) => m.type === "turn_bound" && m.cmdId === "dedup-cmd-1")
  );
  assert.equal(bound.sessionId, "s-m2");
  assert.ok(bound.turnId);
  assert.equal(
    wireMsgs.some((m) => m.type === "cmd_result" && m.cmdId === "dedup-cmd-1"),
    false,
    "agentSend 未完成前 turn_bound 必须已先行到达"
  );

  const resolver = releaseAgentSend;
  releaseAgentSend = null;
  resolver?.();

  const firstRes = await waitFor(() =>
    wireMsgs.find((m) => m.type === "cmd_result" && m.cmdId === "dedup-cmd-1")
  );
  assert.equal(firstRes.ok, true);
  assert.equal(agentSendCount, 1);

  // 同 cmdId + 同 payload 幂等复放：禁止二次触发 agentSend
  rawWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "dedup-cmd-1",
      nodeId: "node-m2",
      action: "dispatch_task",
      payload: { prompt: "第一次执行", cwd: workDir }
    })
  );
  await waitFor(
    () => wireMsgs.filter((m) => m.type === "cmd_result" && m.cmdId === "dedup-cmd-1").length === 2
  );
  assert.equal(agentSendCount, 1);

  // 同 cmdId + 不同 payload：必须拒绝
  rawWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "dedup-cmd-1",
      nodeId: "node-m2",
      action: "dispatch_task",
      payload: { prompt: "篡改载荷", cwd: workDir }
    })
  );
  await waitFor(
    () => wireMsgs.filter((m) => m.type === "cmd_result" && m.cmdId === "dedup-cmd-1").length === 3
  );
  const conflictRes = wireMsgs.filter((m) => m.type === "cmd_result" && m.cmdId === "dedup-cmd-1")[2];
  assert.equal(conflictRes.ok, false);
  assert.match(String(conflictRes.error), /Conflicting dispatch payload/);

  const statusRes = await manager.remoteDispatchStatus({ nodeId: "node-m2", cmdId: "dedup-cmd-1" });
  assert.equal(statusRes.status, "completed");
  assert.equal(statusRes.sessionId, "s-m2");

  // 事件环形缓冲 + resume_session
  for (let i = 1; i <= 5; i += 1) {
    agentEventListener?.({ type: "text_delta", sessionId: "s-m2", delta: `chunk-${i}` });
  }
  const resumed = await manager.remoteResumeSession({
    nodeId: "node-m2",
    sessionId: "s-m2"
  });
  assert.equal(resumed.snapshotRequired, true);
  assert.ok(resumed.streamId);
  assert.equal(resumed.lastSeq, 5);

  const delta = await manager.remoteResumeSession({
    nodeId: "node-m2",
    sessionId: "s-m2",
    streamId: resumed.streamId,
    lastSeq: 3
  });
  assert.equal(delta.snapshotRequired, false);
  assert.deepEqual(
    delta.events.map((e) => e.seq),
    [4, 5]
  );

  // dispatch_ack_v1 离线队列：flush 直到收到 dispatch_ack 后才移除
  await manager.disconnectNode({ disableAutoConnect: false });
  await waitFor(async () => {
    const st = await manager.getState();
    return st.fleet.nodes.some((n) => n.nodeId === "node-m2" && !n.online);
  });
  const offRes = await manager.remoteDispatch({
    nodeId: "node-m2",
    cwd: workDir,
    prompt: "离线可靠排队任务"
  });
  assert.equal(offRes.queuedOffline, true);
  const qSnap = await waitFor(async () => {
    const st = await manager.getState();
    return st.fleet.offlineQueue.length === 1 ? st : null;
  });
  await manager.connectNode({});
  await waitFor(async () => {
    const st = await manager.getState();
    return st.fleet.nodes.some((n) => n.nodeId === "node-m2" && n.online);
  });
  await manager.remoteOfflineAction({ id: qSnap.fleet.offlineQueue[0].id, action: "flush" });
  await waitFor(() => dispatchedPrompts.includes("离线可靠排队任务"));
  await waitFor(async () => (await manager.getState()).fleet.offlineQueue.length === 0);
});

test("M2 配对与撤销闭环：6位码配对落盘独立凭证 + approvalSecret 验签 + revokeDevice 踢线", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-m2-pair-"));
  const workDir = path.join(tmpDir, "work");
  const homeA = path.join(tmpDir, "home-a");
  const homeB = path.join(tmpDir, "home-b");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });

  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  let peerResolvedApprovals = 0;

  const makeMockHost = (paHome) => ({
    defaultCwd: workDir,
    repoRoot,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
    getAuthorizedWorkspaceRoots: () => [workDir],
    projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
    sessionsList: async () => [],
    sessionsListAll: async () => [],
    sessionsRead: async () => {
      throw new Error("not found");
    },
    sessionsReadRange: async () => ({
      sessionId: "",
      sessionPath: "",
      totalMessages: 0,
      startIndex: 0,
      endIndex: 0,
      hasMoreBefore: false,
      messages: []
    }),
    sessionsCreate: async () => ({
      session: {
        id: "s-peer-1",
        cwd: workDir,
        path: path.join(paHome, "s-peer-1.jsonl"),
        name: "Peer",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: 0,
        permissionMode: "default"
      },
      messages: []
    }),
    agentSend: async () => ({ accepted: true }),
    agentAbort: async () => {},
    agentSetModel: async () => {},
    agentSetThinkingLevel: async () => {},
    setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
    modelsList: async () => [],
    approvalsList: async () => [],
    approvalsResolve: async () => {
      peerResolvedApprovals += 1;
      return { ok: true };
    },
    backgroundTasksSnapshot: async () => ({
      managedByHub: false,
      sessions: [],
      pendingApprovals: [
        {
          id: "ap-peer-1",
          sessionId: "s-peer-1",
          cwd: workDir,
          toolName: "bash",
          risk: "high",
          summary: "echo ok",
          createdAt: new Date().toISOString()
        }
      ],
      pendingApprovalCount: 1,
      totalRunning: 1,
      totalPendingApprovals: 1,
      latestCursor: 0,
      updatedAt: new Date().toISOString()
    }),
    onAgentEvent: () => () => {}
  });

  const trustedMgr = new PaFleetManager({
    repoRoot,
    paHomeDir: homeA,
    piAgentHomeDir: homeA,
    snapshotIntervalMs: 60_000,
    host: makeMockHost(homeA)
  });
  const peerMgr = new PaFleetManager({
    repoRoot,
    paHomeDir: homeB,
    piAgentHomeDir: homeB,
    snapshotIntervalMs: 60_000,
    host: makeMockHost(homeB)
  });

  t.after(async () => {
    await peerMgr.dispose();
    await trustedMgr.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await trustedMgr.updateConfig({
    relayUrl: relay.baseUrl,
    token: masterToken,
    nodeId: "trusted-pc",
    nodeName: "Trusted PC",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(async () => {
    const st = await trustedMgr.getState();
    return st.localStatus.nodeConnected && st.localStatus.clientConnected;
  });

  const ticket = await trustedMgr.pairCreate();
  assert.match(ticket.pairCode, /^\d{6}$/);
  assert.ok(ticket.pairUrl.includes("#pair="));

  const claimPromise = peerMgr.pairClaim({
    relayUrl: relay.baseUrl,
    pairCode: ticket.pairCode,
    deviceName: "New Paired PC",
    waitForApproval: true,
    timeoutMs: 8_000
  });

  const pendingReq = await waitFor(async () => {
    const devState = await trustedMgr.listDevices();
    return devState.pendingPairs.find((p) => p.pairId === ticket.pairId) ?? null;
  });
  assert.match(pendingReq.verifyCode, /^\d{4}$/);

  const approved = await trustedMgr.pairApprove({ pairId: pendingReq.pairId });
  assert.equal(approved.ok, true);

  const claimed = await claimPromise;
  assert.equal(claimed.ok, true);
  assert.equal(claimed.approved, true);
  assert.ok(claimed.deviceId);

  const { readPaNodeConfig } = await import(new URL("../../src/pa-relay/config.mjs", import.meta.url).href);
  const diskCfg = readPaNodeConfig({ EQUAXIS_HOME: homeB });
  assert.match(diskCfg.token, /^eqdv_/);
  assert.match(diskCfg.approvalSecret, /^eqdv_/);
  assert.equal(diskCfg.deviceId, diskCfg.nodeId);

  await waitFor(async () => {
    const st = await peerMgr.getState();
    const tr = await trustedMgr.getState();
    return (
      st.localStatus.nodeConnected &&
      st.localStatus.clientConnected &&
      tr.fleet.nodes.some((n) => n.nodeId === claimed.deviceId && n.online)
    );
  });

  // 使用受信任端远程批准新配对机器的审批（验证 approvalSecret 签名闭环）
  const appRes = await trustedMgr.remoteResolveApproval({
    nodeId: claimed.deviceId,
    sessionId: "s-peer-1",
    approvalId: "ap-peer-1",
    decision: "approve"
  });
  assert.equal(appRes.ok, true);
  assert.equal(peerResolvedApprovals, 1);

  // 撤销设备后立即断开
  await trustedMgr.revokeDevice({ deviceId: claimed.deviceId });
  await waitFor(async () => {
    const st = await peerMgr.getState();
    return !st.localStatus.nodeConnected;
  });
});

test("M3 桌面候选预热池：真实 prewarm 建槽、列表隐藏空预热、派单 warmHit、后台补温与断连清理", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-m3-warm-"));
  const workDir = path.join(tmpDir, "work");
  const paHome = path.join(tmpDir, "home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHome, { recursive: true });

  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");

  let seq = 0;
  const createdSessions = [];
  const dispatchedSessionIds = [];

  const mgr = new PaFleetManager({
    repoRoot,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    snapshotIntervalMs: 60_000,
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir: paHome,
      piAgentHomeDir: paHome,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () =>
        createdSessions.map((s) => ({
          ...s,
          archived: false,
          isRunning: false,
          preview: "",
          tags: [],
          hasChildren: false
        })),
      sessionsRead: async ({ sessionPath }) => {
        const hit = createdSessions.find((s) => s.path === sessionPath);
        if (!hit) throw new Error("not found");
        return { session: hit, messages: [] };
      },
      sessionsReadRange: async () => ({
        sessionId: "",
        sessionPath: "",
        totalMessages: 0,
        startIndex: 0,
        endIndex: 0,
        hasMoreBefore: false,
        messages: []
      }),
      sessionsCreate: async ({ cwd, permissionMode }) => {
        seq += 1;
        const id = `warm-s-${seq}`;
        const session = {
          id,
          cwd,
          path: path.join(paHome, `${id}.jsonl`),
          name: `Session ${seq}`,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
          permissionMode: permissionMode ?? "default"
        };
        createdSessions.push(session);
        return { session, messages: [] };
      },
      agentSend: async ({ sessionId }) => {
        dispatchedSessionIds.push(sessionId);
        return { accepted: true };
      },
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

  const clientWs = new WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${masterToken}`);
  const clientMsgs = [];
  clientWs.addEventListener("message", (evt) => {
    clientMsgs.push(JSON.parse(String(evt.data)));
  });

  t.after(async () => {
    try {
      clientWs.close();
    } catch {
      // catch-ok: 测试结束关闭 WS
    }
    await mgr.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await mgr.updateConfig({
    relayUrl: relay.baseUrl,
    token: masterToken,
    nodeId: "warm-pc",
    nodeName: "Warm PC",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });

  await waitFor(async () => {
    const st = await mgr.getState();
    return (
      st.localStatus.nodeConnected &&
      st.localStatus.clientConnected &&
      clientWs.readyState === WebSocket.OPEN &&
      st.fleet.nodes.some((n) => n.nodeId === "warm-pc" && n.online)
    );
  });

  // 1) 发送 prewarm 指令触发真实桌面候选建槽（不再跳过）
  clientWs.send(
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cmd-prewarm-1",
      nodeId: "warm-pc",
      action: "prewarm",
      payload: { cwd: workDir }
    })
  );
  const warmRes = await waitFor(
    () => clientMsgs.find((m) => m.type === "cmd_result" && m.cmdId === "cmd-prewarm-1") ?? null
  );
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.data.warmPool.ready, true);
  assert.equal(warmRes.data.warmPool.warming, false);
  assert.equal(createdSessions.length, 1);

  // 2) 未认领的预热空会话不出现在 list_sessions 历史列表中
  const beforeList = await mgr.remoteListSessions({ nodeId: "warm-pc", cwd: workDir });
  assert.equal(beforeList.sessions.length, 0);

  // 3) 发起新对话派单，应命中 warm-s-1 并返回 warmHit === true
  const disp = await mgr.remoteDispatch({
    nodeId: "warm-pc",
    prompt: "hello prewarm",
    cwd: workDir
  });
  assert.equal(disp.warmHit, true);
  assert.equal(disp.reused, false);
  assert.equal(disp.sessionId, "warm-s-1");
  assert.equal(dispatchedSessionIds[0], "warm-s-1");

  // 4) 验证 hits 计数递增且后台自动补温出第 2 个候选空槽（仍对外不可见）
  await waitFor(async () => {
    const st = await mgr.getState();
    const node = st.fleet.nodes.find((n) => n.nodeId === "warm-pc");
    return Boolean(node && node.warmPool?.hits >= 1 && node.warmPool?.ready && createdSessions.length === 2);
  });
  const afterList = await mgr.remoteListSessions({ nodeId: "warm-pc", cwd: workDir });
  assert.deepEqual(
    afterList.sessions.map((s) => s.sessionId),
    ["warm-s-1"]
  );

  // 5) 断开节点后重连，预热槽应已清理（ready === false）
  await mgr.disconnectNode({ disableAutoConnect: false });
  await mgr.connectNode();
  await waitFor(async () => {
    const st = await mgr.getState();
    const node = st.fleet.nodes.find((n) => n.nodeId === "warm-pc" && n.online);
    return Boolean(node && node.warmPool?.ready === false);
  });
});

test("M5 PaRtcBridge：开关关闭拒绝信令、只读直连回传、审批强制拒绝与跨通道 dispatch_task 去重", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-m5-rtc-"));
  const workDir = path.join(tmpDir, "work");
  const paHome = path.join(tmpDir, "home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHome, { recursive: true });

  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  let sendCount = 0;

  const mgr = new PaFleetManager({
    repoRoot,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    snapshotIntervalMs: 60_000,
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir: paHome,
      piAgentHomeDir: paHome,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () => [
        {
          id: "rtc-s-1",
          cwd: workDir,
          path: path.join(paHome, "rtc-s-1.jsonl"),
          name: "RTC Session",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 1,
          archived: false,
          isRunning: false,
          preview: "hello",
          tags: [],
          hasChildren: false
        }
      ],
      sessionsRead: async () => ({
        session: {
          id: "rtc-s-1",
          cwd: workDir,
          path: path.join(paHome, "rtc-s-1.jsonl"),
          name: "RTC Session",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 1,
          permissionMode: "default"
        },
        messages: []
      }),
      sessionsReadRange: async () => ({
        sessionId: "rtc-s-1",
        sessionPath: path.join(paHome, "rtc-s-1.jsonl"),
        totalMessages: 0,
        startIndex: 0,
        endIndex: 0,
        hasMoreBefore: false,
        messages: []
      }),
      sessionsCreate: async () => ({
        session: {
          id: "rtc-s-new",
          cwd: workDir,
          path: path.join(paHome, "rtc-s-new.jsonl"),
          name: "New",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
          permissionMode: "default"
        },
        messages: []
      }),
      agentSend: async () => {
        sendCount += 1;
        return { accepted: true };
      },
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

  const events = [];
  const unsub = mgr.onEvent((ev) => events.push(ev));
  const peerWs = new WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${masterToken}`);
  const peerMsgs = [];
  peerWs.addEventListener("message", (evt) => {
    peerMsgs.push(JSON.parse(String(evt.data)));
  });

  t.after(async () => {
    unsub();
    try {
      peerWs.close();
    } catch {
      // catch-ok: 测试清理关闭客户端 WS
    }
    await mgr.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) rtcDirectEnabled = false 时，入站 rtc_signal 必须被拒绝
  await mgr.updateConfig({
    relayUrl: relay.baseUrl,
    token: masterToken,
    nodeId: "rtc-pc",
    nodeName: "RTC PC",
    autoConnectNode: true,
    autoConnectClient: true,
    rtcDirectEnabled: false,
    reconnect: true
  });
  await waitFor(async () => {
    const st = await mgr.getState();
    return st.localStatus.nodeConnected && peerWs.readyState === WebSocket.OPEN;
  });

  peerWs.send(
    JSON.stringify({
      type: "rtc_signal",
      connGen: "gen-disabled",
      targetDeviceId: "rtc-pc",
      targetNodeId: "rtc-pc",
      signalType: "offer",
      payload: { type: "offer", sdp: "v=0" },
      expiresAt: Date.now() + 30_000
    })
  );
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(events.some((e) => e.type === "rtc_signal" && e.signal?.connGen === "gen-disabled"), false);

  // 2) 开启 rtcDirectEnabled 后接收合法信令、只读直连回传、审批强制拒走直连
  await mgr.updateConfig({ rtcDirectEnabled: true, reconnect: false });
  peerWs.send(
    JSON.stringify({
      type: "rtc_signal",
      connGen: "gen-ok",
      targetDeviceId: "rtc-pc",
      targetNodeId: "rtc-pc",
      signalType: "offer",
      payload: { type: "offer", sdp: "v=0" },
      expiresAt: Date.now() + 30_000
    })
  );
  const sigEv = await waitFor(() => events.find((e) => e.type === "rtc_signal" && e.signal?.connGen === "gen-ok") ?? null);
  const peerId = sigEv.signal.fromDeviceId;
  assert.ok(peerId);

  const openRes = await mgr.rtcInboundFrame({
    connGen: "gen-ok",
    peerDeviceId: peerId,
    frame: { type: "rtc_state", state: "open" }
  });
  assert.equal(openRes.ok, true);

  // 只读 list_sessions 经直连正常执行并通过 rtc_outbound_frame 返回
  const readRes = await mgr.rtcInboundFrame({
    connGen: "gen-ok",
    peerDeviceId: peerId,
    frame: { type: "client_cmd", cmdId: "rtc-list-1", action: "list_sessions", payload: { cwd: workDir } }
  });
  assert.equal(readRes.ok, true);
  const directReply = events.find(
    (e) => e.type === "rtc_outbound_frame" && e.frame?.type === "cmd_result" && e.frame?.cmdId === "rtc-list-1"
  );
  assert.equal(directReply.frame.ok, true);
  assert.equal(directReply.frame.data.sessions[0].sessionId, "rtc-s-1");

  // 审批动作强制拒走直连，保留 HMAC-WSS 安全边界
  const badApproval = await mgr.rtcInboundFrame({
    connGen: "gen-ok",
    peerDeviceId: peerId,
    frame: { type: "client_cmd", cmdId: "rtc-app-1", action: "resolve_approval", payload: {} }
  });
  assert.equal(badApproval.ok, false);
  assert.match(badApproval.error, /HMAC/);

  // 跨通道 dispatch_task 同一 cmdId 严格幂等（仅执行 1 次 agentSend）
  const dedupCmd = {
    type: "client_cmd",
    cmdId: "rtc-disp-1",
    action: "dispatch_task",
    payload: { cwd: workDir, prompt: "same cmd across wss & rtc", sessionId: "rtc-s-1" }
  };
  await mgr.rtcInboundFrame({ connGen: "gen-ok", peerDeviceId: peerId, frame: dedupCmd });
  peerWs.send(JSON.stringify({ ...dedupCmd, nodeId: "rtc-pc" }));
  const wsRes = await waitFor(
    () => peerMsgs.find((m) => m.type === "cmd_result" && m.cmdId === "rtc-disp-1") ?? null
  );
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.data.deduplicated, true);
  assert.equal(sendCount, 1);

  // 关闭 rtcDirectEnabled 立即发送 rtc_close
  await mgr.updateConfig({ rtcDirectEnabled: false, reconnect: false });
  assert.ok(events.some((e) => e.type === "rtc_close" && e.reason === "rtc_disabled"));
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

test("P1-5: 连接世代保护阻断旧连接晚到 error/close/message 污染新连接，且主动断连后不误置错", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-epoch-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(piAgentHomeDir, { recursive: true });

  const sockets = [];
  class FakeRaceWs extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0; // CONNECTING
      this.sent = [];
      this.closedCalls = [];
      sockets.push(this);
    }
    emitOpen() {
      this.readyState = 1; // OPEN
      this.dispatchEvent(new Event("open"));
    }
    emitJson(obj) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(obj) }));
    }
    emitError(message) {
      const ev = new Event("error");
      ev.message = message;
      this.dispatchEvent(ev);
    }
    emitClose(code = 1006, reason = "network lost") {
      this.readyState = 3; // CLOSED
      const ev = new Event("close");
      ev.code = code;
      ev.reason = reason;
      this.dispatchEvent(ev);
    }
    send(data) {
      this.sent.push(String(data));
    }
    close(code = 1000, reason = "closed") {
      this.closedCalls.push({ code, reason });
      this.readyState = 3;
    }
  }

  const emittedEvents = [];
  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: (url) => new FakeRaceWs(url),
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
      sessionsRead: async () => { throw new Error("unused"); },
      sessionsReadRange: async () => { throw new Error("unused"); },
      sessionsCreate: async () => { throw new Error("unused"); },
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
  const unsub = manager.onEvent((ev) => emittedEvents.push(ev));

  t.after(async () => {
    unsub();
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) 快速连续切换配置：Relay A（慢连接未 open）-> Relay B（秒连成功）
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19001",
    token: "tok-race-relay-alpha-1234",
    nodeId: "node-race",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(() => sockets.length >= 2, 1000, "first round sockets created");
  const oldNodeWs = sockets.find((s) => s.url.includes("19001") && s.url.includes("/ws/node"));
  const oldClientWs = sockets.find((s) => s.url.includes("19001") && s.url.includes("/ws/client"));
  assert.ok(oldNodeWs && oldClientWs);

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19002",
    token: "tok-race-relay-beta-5678",
    nodeId: "node-race",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(() => sockets.filter((s) => s.url.includes("19002")).length >= 2, 1000, "second round sockets created");
  const newNodeWs = sockets.find((s) => s.url.includes("19002") && s.url.includes("/ws/node"));
  const newClientWs = sockets.find((s) => s.url.includes("19002") && s.url.includes("/ws/client"));
  assert.ok(newNodeWs && newClientWs);

  newNodeWs.emitOpen();
  newClientWs.emitOpen();
  newClientWs.emitJson({
    type: "fleet_state",
    nodes: [{ nodeId: "node-new", name: "RelayBNode", online: true, projects: [], pendingApprovalCount: 0 }],
    offlineQueue: [],
    pendingPairs: [],
    devices: []
  });
  await waitFor(async () => {
    const st = await manager.getState();
    return st.localStatus.nodeConnected && st.fleet.connected;
  }, 1500, "Relay B should become connected");

  // 2) 旧 Relay A socket 晚到 error / close 与晚到 message，绝不能覆盖新 Relay B 连接或污染 fleetState
  oldNodeWs.emitJson({ type: "pair_pending", request: { pairId: "stale-pair", deviceName: "GhostDevice" } });
  oldClientWs.emitJson({
    type: "fleet_state",
    nodes: [{ nodeId: "node-stale", name: "StaleGhost", online: false, projects: [], pendingApprovalCount: 9 }],
    offlineQueue: []
  });
  oldNodeWs.emitError("Relay A late network error");
  oldNodeWs.emitClose(1006, "Relay A late close");
  oldClientWs.emitError("Relay A client late timeout");
  oldClientWs.emitClose(1006, "Relay A client late close");

  await new Promise((r) => setTimeout(r, 30));
  const afterStaleSnap = await manager.getState();
  assert.equal(afterStaleSnap.localStatus.nodeConnected, true);
  assert.equal(afterStaleSnap.localStatus.nodeLastError, null);
  assert.equal(afterStaleSnap.localStatus.clientLastError, null);
  assert.equal(afterStaleSnap.fleet.connected, true);
  assert.equal(afterStaleSnap.fleet.lastError, null);
  assert.deepEqual(afterStaleSnap.fleet.nodes.map((n) => n.nodeId), ["node-new"]);
  assert.equal(
    emittedEvents.some((ev) => ev.type === "pair_pending" && ev.request?.pairId === "stale-pair"),
    false,
    "旧连接晚到 pair_pending 帧必须被世代拦截"
  );

  // 3) 主动 disconnectNode / disconnectFleet 后再滞后收到 socket error/close，不误置报错也不触发额外重连
  const socketCountBeforeDisconnect = sockets.length;
  await manager.disconnectNode({ disableAutoConnect: false });
  await manager.disconnectFleet({ disableAutoConnect: false });
  newNodeWs.emitError("post-disconnect late node error");
  newNodeWs.emitClose(1006, "post-disconnect late node close");
  newClientWs.emitError("post-disconnect late client error");
  newClientWs.emitClose(1006, "post-disconnect late client close");

  await new Promise((r) => setTimeout(r, 60));
  const afterDisconnectSnap = await manager.getState();
  assert.equal(afterDisconnectSnap.localStatus.nodeConnected, false);
  assert.equal(afterDisconnectSnap.localStatus.nodeLastError, null);
  assert.equal(afterDisconnectSnap.localStatus.clientLastError, null);
  assert.equal(afterDisconnectSnap.fleet.connected, false);
  assert.equal(afterDisconnectSnap.fleet.lastError, null);
  assert.equal(sockets.length, socketCountBeforeDisconnect, "主动断连后旧连接关闭不得触发重连");
});

test("R3: Relay A 在途异步命令与快照完成于切到 Relay B 之后时，严禁向 Relay B 串发旧响应或旧快照", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-r3-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(piAgentHomeDir, { recursive: true });

  const sockets = [];
  class FakeCrossWs extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    emitOpen() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    emitJson(obj) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(obj) }));
    }
    send(data) {
      this.sent.push(String(data));
    }
    close() {
      this.readyState = 3;
    }
  }

  const parseSocketFrames = (ws) =>
    ws.sent.map((raw) => (typeof raw === "string" ? JSON.parse(raw) : raw));
  const assertAllSocketFramesMatchNode = (ws, expectedNodeId, label) => {
    for (const frame of parseSocketFrames(ws)) {
      if (
        frame.type === "node_hello" ||
        frame.type === "node_snapshot" ||
        frame.type === "node_events" ||
        frame.type === "cmd_result"
      ) {
        assert.equal(frame.nodeId, expectedNodeId, `${label}: 帧 ${frame.type} nodeId=${frame.nodeId} 不应串发，预期 ${expectedNodeId}`);
      }
    }
  };

  let releaseSlowModels = null;
  let modelsStarted = false;
  let handshakeBlocked = false;
  let releaseHandshake = null;
  const slowBgQueue = [];
  let blockBgCalls = false;
  let snapshotPhase = "A";

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    snapshotIntervalMs: 60_000,
    wsFactory: (url) => new FakeCrossWs(url),
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir,
      piAgentHomeDir,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: () => {
        if (handshakeBlocked) {
          handshakeBlocked = false;
          return new Promise((resolve) => {
            releaseHandshake = () => resolve([{ id: "p1", name: "work", path: workDir, exists: true }]);
          });
        }
        return Promise.resolve([{ id: "p1", name: "work", path: workDir, exists: true }]);
      },
      sessionsList: async () =>
        snapshotPhase === "A"
          ? [{ id: "STALE_A_SESSION", cwd: workDir, title: "STALE_A_SNAPSHOT_MARKER" }]
          : [{ id: "FRESH_B_SESSION", cwd: workDir, title: "FRESH_B_SNAPSHOT_MARKER" }],
      sessionsListAll: async () => [],
      sessionsRead: async () => { throw new Error("unused"); },
      sessionsReadRange: async () => { throw new Error("unused"); },
      sessionsCreate: async () => { throw new Error("unused"); },
      agentSend: async () => ({ accepted: false, disposition: "unused" }),
      agentAbort: async () => {},
      agentSetModel: async () => {},
      agentSetThinkingLevel: async () => {},
      setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
      modelsList: () =>
        new Promise((resolve) => {
          modelsStarted = true;
          releaseSlowModels = () =>
            resolve([{ provider: "stale-a", id: "STALE_A_MODEL", name: "Stale A Model" }]);
        }),
      approvalsList: async () => [],
      approvalsResolve: async () => ({ ok: true }),
      backgroundTasksSnapshot: () => {
        if (blockBgCalls) {
          return new Promise((resolve) => {
            slowBgQueue.push(() =>
              resolve({
                managedByHub: false,
                sessions: [],
                pendingApprovals: [],
                pendingApprovalCount: 0,
                totalRunning: 0,
                totalPendingApprovals: 0,
                latestCursor: 0,
                updatedAt: new Date().toISOString()
              })
            );
          });
        }
        return Promise.resolve({
          managedByHub: false,
          sessions: [],
          pendingApprovals: [],
          pendingApprovalCount: 0,
          totalRunning: 0,
          totalPendingApprovals: 0,
          latestCursor: 0,
          updatedAt: new Date().toISOString()
        });
      },
      onAgentEvent: () => () => {}
    }
  });

  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) 连上 Relay A 并打开 Node socket
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19101",
    token: "tok-r3-relay-alpha-1234",
    nodeId: "node-r3-alpha",
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("19101")), 1000, "Relay A socket");
  const nodeWsA = sockets.find((s) => s.url.includes("19101") && s.url.includes("/ws/node"));
  assert.ok(nodeWsA);
  nodeWsA.emitOpen();
  await waitFor(async () => (await manager.getState()).localStatus.nodeConnected, 1000, "Relay A connected");
  await waitFor(() => nodeWsA.sent.some((raw) => raw.includes("node_snapshot")), 1000, "Relay A initial snapshot");

  // 2) 分别悬停阻塞 A 的命令响应、命令触发快照与周期/手动快照，以及另一个挂起握手/快照分支
  blockBgCalls = true;
  const stalePeriodicSnapA = manager.pushSnapshotNow(true);
  nodeWsA.emitJson({ type: "cmd_dispatch", cmdId: "cmd-a-models", action: "get_models", payload: {} });
  nodeWsA.emitJson({ type: "cmd_dispatch", cmdId: "cmd-a-status", action: "get_status", payload: {} });
  await waitFor(() => modelsStarted && slowBgQueue.length >= 2, 1000, "in-flight A snapshot & command suspended");

  // 3) 切换至 Relay B（node-r3-beta）并完成建连握手快照
  snapshotPhase = "B";
  blockBgCalls = false;
  handshakeBlocked = false;
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19102",
    token: "tok-r3-relay-beta-5678",
    nodeId: "node-r3-beta",
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("19102")), 1000, "Relay B socket");
  const nodeWsB = sockets.find((s) => s.url.includes("19102") && s.url.includes("/ws/node"));
  assert.ok(nodeWsB);
  nodeWsB.emitOpen();
  await waitFor(() => nodeWsB.sent.some((raw) => raw.includes("node_snapshot")), 1000, "Relay B initial snapshot");
  const bSnapsBeforeRelease = parseSocketFrames(nodeWsB).filter((f) => f.type === "node_snapshot").length;
  const aFramesBeforeRelease = nodeWsA.sent.length;

  // 4) 释放 A 的所有挂起异步任务与握手回调，严禁向 B 发送额外快照/旧节点快照/旧命令响应
  releaseHandshake?.();
  releaseSlowModels?.();
  for (const fn of slowBgQueue.splice(0, slowBgQueue.length)) fn();
  await stalePeriodicSnapA;
  await new Promise((r) => setTimeout(r, 40));

  assertAllSocketFramesMatchNode(nodeWsB, "node-r3-beta", "Relay B out frames");
  const bSnapsAfterRelease = parseSocketFrames(nodeWsB).filter((f) => f.type === "node_snapshot").length;
  assert.equal(bSnapsAfterRelease, bSnapsBeforeRelease, "旧连接 A 挂起异步命令/快照释放后绝不能向新连接 B 追加快照");
  assert.equal(
    nodeWsB.sent.some((raw) => raw.includes("cmd-a-models") || raw.includes("cmd-a-status") || raw.includes("STALE_A_")),
    false,
    `Relay B 不得收到 Relay A 的在途响应或旧快照: ${nodeWsB.sent.join(" | ")}`
  );
  assert.equal(nodeWsA.sent.length, aFramesBeforeRelease, "已失活的 Relay A 在切换后不得继续发帧");
  assertAllSocketFramesMatchNode(nodeWsA, "node-r3-alpha", "Relay A out frames");
});

test("R9: updateConfig 并发先发慢调用与后发快调用乱序完成时，最终磁盘与运行态保持后发配置 B", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-r9-order-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(piAgentHomeDir, { recursive: true });

  const sockets = [];
  class FakeOrderWs extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      sockets.push(this);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  let projectsCallCount = 0;
  let releaseProjectsA = null;
  let projectsAEntered = false;

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: (url) => new FakeOrderWs(url),
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir,
      piAgentHomeDir,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: () => {
        projectsCallCount += 1;
        if (projectsCallCount === 1) {
          projectsAEntered = true;
          return new Promise((resolve) => {
            releaseProjectsA = () => resolve([{ id: "pa", name: "slowA", path: workDir, exists: true }]);
          });
        }
        return Promise.resolve([{ id: "pb", name: "fastB", path: workDir, exists: true }]);
      },
      sessionsList: async () => [],
      sessionsListAll: async () => [],
      sessionsRead: async () => { throw new Error("unused"); },
      sessionsReadRange: async () => { throw new Error("unused"); },
      sessionsCreate: async () => { throw new Error("unused"); },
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

  const slowUpdateA = manager.updateConfig({
    relayUrl: "http://127.0.0.1:19201",
    token: "tok-order-alpha-1234",
    nodeId: "node-order-A",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(() => projectsAEntered, 1000, "updateConfig A reached async projectsList");

  const fastUpdateB = manager.updateConfig({
    relayUrl: "http://127.0.0.1:19202",
    token: "tok-order-beta-5678",
    nodeId: "node-order-B",
    projects: [{ id: "pb", name: "fastB", path: workDir }],
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await new Promise((r) => setTimeout(r, 15));

  releaseProjectsA?.();
  await Promise.all([slowUpdateA, fastUpdateB]);
  await new Promise((r) => setTimeout(r, 30));

  const persisted = JSON.parse(fs.readFileSync(path.join(paHomeDir, ".equaxis", "pa-node.json"), "utf8"));
  assert.equal(persisted.relayUrl, "http://127.0.0.1:19202");
  assert.equal(persisted.nodeId, "node-order-B");
  assert.equal(persisted.token, "tok-order-beta-5678");

  const snap = await manager.getState();
  assert.equal(snap.config.relayUrl, "http://127.0.0.1:19202");
  assert.equal(snap.config.nodeId, "node-order-B");
  assert.equal(sockets.some((s) => s.url.includes("19201")), false, "被覆盖的慢配置 A 不得再起连接");
  assert.equal(sockets.some((s) => s.url.includes("19202")), true);
});

test("R9: 同世代旧 Socket 延迟 close 不得破坏当前活跃连接，且主动断连超过 560ms 重连窗口零重连", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-r9-close-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHomeDir, { recursive: true });
  fs.mkdirSync(piAgentHomeDir, { recursive: true });

  const sockets = [];
  class FakeGuardWs extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      sockets.push(this);
    }
    emitOpen() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    emitJson(obj) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(obj) }));
    }
    emitClose(code = 1006, reason = "network lost") {
      this.readyState = 3;
      const ev = new Event("close");
      ev.code = code;
      ev.reason = reason;
      this.dispatchEvent(ev);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: (url) => new FakeGuardWs(url),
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
      sessionsRead: async () => { throw new Error("unused"); },
      sessionsReadRange: async () => { throw new Error("unused"); },
      sessionsCreate: async () => { throw new Error("unused"); },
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

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19301",
    token: "tok-r9-close-guard-1234",
    nodeId: "node-r9-guard",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(() => sockets.length >= 2, 1000, "initial sockets created");
  const nodeWs1 = sockets.find((s) => s.url.includes("/ws/node"));
  const clientWs1 = sockets.find((s) => s.url.includes("/ws/client"));
  assert.ok(nodeWs1 && clientWs1);
  nodeWs1.emitOpen();
  clientWs1.emitOpen();
  clientWs1.emitJson({ type: "fleet_state", nodes: [], offlineQueue: [], pendingPairs: [], devices: [] });
  await waitFor(async () => {
    const st = await manager.getState();
    return st.localStatus.nodeConnected && st.fleet.connected;
  }, 1000, "initial sockets connected");

  // 1) 同世代自然重连产生 nodeWs2 / clientWs2，随后 nodeWs1 / clientWs1 再次延迟触发 close 也不得伤害 ws2
  nodeWs1.emitClose(1006, "blip 1");
  clientWs1.emitClose(1006, "blip 1");
  await waitFor(
    () =>
      sockets.filter((s) => s.url.includes("/ws/node")).length >= 2 &&
      sockets.filter((s) => s.url.includes("/ws/client")).length >= 2,
    2500,
    "same-epoch reconnect sockets created"
  );
  const nodeWs2 = sockets.filter((s) => s.url.includes("/ws/node"))[1];
  const clientWs2 = sockets.filter((s) => s.url.includes("/ws/client"))[1];
  nodeWs2.emitOpen();
  clientWs2.emitOpen();
  clientWs2.emitJson({ type: "fleet_state", nodes: [], offlineQueue: [], pendingPairs: [], devices: [] });
  await waitFor(async () => {
    const st = await manager.getState();
    return st.localStatus.nodeConnected && st.fleet.connected;
  }, 1000, "reconnect sockets open");

  const countBeforeLateClose = sockets.length;
  nodeWs1.emitClose(1006, "late duplicate node close");
  clientWs1.emitClose(1006, "late duplicate client close");
  await new Promise((r) => setTimeout(r, 40));

  const afterLateClose = await manager.getState();
  assert.equal(afterLateClose.localStatus.nodeConnected, true, "同世代旧 node socket 延迟关闭不得下线 ws2");
  assert.equal(afterLateClose.fleet.connected, true, "同世代旧 client socket 延迟关闭不得下线 ws2");
  assert.equal(afterLateClose.localStatus.nodeLastError, null);
  assert.equal(afterLateClose.fleet.lastError, null);
  assert.equal(sockets.length, countBeforeLateClose);

  // 2) 主动断连后覆盖 >500ms 退避重连窗口（等待 560ms），仍零新增连接
  const countBeforeStop = sockets.length;
  await manager.disconnectNode({ disableAutoConnect: false });
  await manager.disconnectFleet({ disableAutoConnect: false });
  nodeWs2.emitClose(1006, "post-stop late close");
  clientWs2.emitClose(1006, "post-stop late close");
  await new Promise((r) => setTimeout(r, 560));

  const afterWindow = await manager.getState();
  assert.equal(afterWindow.localStatus.nodeConnected, false);
  assert.equal(afterWindow.fleet.connected, false);
  assert.equal(sockets.length, countBeforeStop, "主动断连后覆盖 560ms 重连窗口不得再发起连接");
});

function makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets, onProjectsList, onBgSnapshot }) {
  class FakeStep2Ws extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    emitOpen() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
    emitJson(obj) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(obj) })); }
    emitClose(code = 1006, reason = "net drop") {
      this.readyState = 3;
      const ev = new Event("close");
      ev.code = code;
      ev.reason = reason;
      this.dispatchEvent(ev);
    }
    send(raw) {
      try { this.sent.push(JSON.parse(raw)); } catch { this.sent.push(raw); }
    }
    close() { this.readyState = 3; }
  }
  let agentListener = null;
  const host = {
    defaultCwd: workDir,
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
    getAuthorizedWorkspaceRoots: () => [workDir],
    projectsList: () =>
      onProjectsList ? onProjectsList() : Promise.resolve([{ id: "p1", name: "work", path: workDir, exists: true }]),
    sessionsList: async () => [],
    sessionsListAll: async () => [],
    sessionsRead: async () => { throw new Error("unused"); },
    sessionsReadRange: async () => { throw new Error("unused"); },
    sessionsCreate: async () => { throw new Error("unused"); },
    agentSend: async () => ({ accepted: true }),
    agentAbort: async () => {},
    agentSetModel: async () => {},
    agentSetThinkingLevel: async () => {},
    setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
    modelsList: async () => [],
    approvalsList: async () => [],
    approvalsResolve: async () => ({ ok: true }),
    backgroundTasksSnapshot: () =>
      onBgSnapshot
        ? onBgSnapshot()
        : Promise.resolve({
            managedByHub: false,
            sessions: [],
            pendingApprovals: [],
            pendingApprovalCount: 0,
            totalRunning: 0,
            totalPendingApprovals: 0,
            latestCursor: 0,
            updatedAt: new Date().toISOString()
          }),
    onAgentEvent: (fn) => {
      agentListener = fn;
      return () => { agentListener = null; };
    }
  };
  return { FakeStep2Ws, host, getAgentListener: () => agentListener };
}

test("Step2 P0-B-1: 不可变连接身份在 reconnect=false 改配下保持旧连接 nodeId 与旧 token 脱敏", async (t) => {
  const { PaFleetManager, PaRtcBridge } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-id-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  const harness = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  const manager = new PaFleetManager({
    repoRoot, paHomeDir, piAgentHomeDir, coalesceMs: 10, snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harness.FakeStep2Ws(url), host: harness.host
  });
  const events = [];
  manager.onEvent((ev) => events.push(ev));
  t.after(async () => { await manager.dispose(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19401", token: "tok-old-aaaa1111", nodeId: "node-a",
    autoConnectNode: true, autoConnectClient: false, rtcDirectEnabled: true, reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("/ws/node")), 1000);
  const ws1 = sockets.find((s) => s.url.includes("/ws/node"));
  ws1.emitOpen();
  await waitFor(() => ws1.sent.some((f) => f.type === "node_snapshot"), 1000);

  await manager.updateConfig({ nodeId: "node-b", token: "tok-new-bbbb2222", reconnect: false });
  harness.getAgentListener()?.({ type: "text_delta", sessionId: "s1", delta: "leak tok-old-aaaa1111" });
  await waitFor(() => ws1.sent.some((f) => f.type === "node_events"), 1000);
  await manager.pushSnapshotNow(true);
  ws1.emitJson({ type: "cmd_dispatch", cmdId: "c1", action: "list_sessions", payload: {} });
  await waitFor(() => ws1.sent.some((f) => f.type === "cmd_result" && f.cmdId === "c1"), 1000);

  for (const frame of ws1.sent) {
    if (["node_hello", "node_snapshot", "node_events", "cmd_result"].includes(frame.type)) {
      assert.equal(frame.nodeId, "node-a", `帧 ${frame.type} 在 reconnect=false 下严禁串成 node-b`);
    }
  }
  assert.equal(JSON.stringify(ws1.sent.find((f) => f.type === "node_events")).includes("tok-old-aaaa1111"), false);

  ws1.emitJson({ type: "rtc_signal", connGen: "gen-old", fromDeviceId: "peer-1", signalType: "offer", payload: { sdp: "v=0" }, expiresAt: Date.now() + 20_000 });
  await waitFor(() => events.some((e) => e.type === "rtc_signal" && e.signal?.connGen === "gen-old"), 1000);
  const connNode2P = manager.connectNode({});
  await waitFor(() => sockets.filter((s) => s.url.includes("/ws/node")).length >= 2, 1000);
  sockets.filter((s) => s.url.includes("/ws/node"))[1].emitOpen();
  await connNode2P;
  await waitFor(() => events.some((e) => e.type === "rtc_close" && e.connGen === "gen-old" && e.reason === "reconnecting"), 1000);

  const bridge = new PaRtcBridge();
  const bridgeEvs = [];
  bridge.handleIncomingSignal({ connGen: "g-1", fromDeviceId: "dev-1", signalType: "offer", payload: {}, expiresAt: Date.now() + 20_000 }, true, (e) => bridgeEvs.push(e), { relayEpoch: 1, nodeId: "node-a" });
  await bridge.handleInboundDataFrame({ connGen: "g-1", peerDeviceId: "dev-1", frame: { type: "rtc_state", state: "open" } }, () => ({}), (e) => bridgeEvs.push(e), { relayEpoch: 1, nodeId: "node-a" });
  bridge.broadcastStreamFrame({ type: "node_events", nodeId: "node-b", events: [] }, (e) => bridgeEvs.push(e), { relayEpoch: 2, nodeId: "node-b" });
  assert.equal(bridgeEvs.filter((e) => e.type === "rtc_outbound_frame").length, 0);
  const staleInbound = await bridge.handleInboundDataFrame({ connGen: "g-1", peerDeviceId: "dev-1", frame: { type: "ping" } }, () => ({}), (e) => bridgeEvs.push(e), { relayEpoch: 2, nodeId: "node-b" });
  assert.equal(staleInbound.ok, false);
});

test("Step2 P0-B-2: 同 nodeId 自动重连切换 Relay 时必须建立新世代、清理旧 RTC 会话且旧 RTC 收 0 广播", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-autoreconn-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  const harness = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  const manager = new PaFleetManager({
    repoRoot, paHomeDir, piAgentHomeDir, coalesceMs: 10, snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harness.FakeStep2Ws(url), host: harness.host
  });
  const events = [];
  manager.onEvent((ev) => events.push(ev));
  t.after(async () => { await manager.dispose(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19451", token: "tok-reconn-alpha-1111", nodeId: "node-same-id",
    autoConnectNode: true, autoConnectClient: false, rtcDirectEnabled: true, reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("19451")), 1000);
  const wsA = sockets.find((s) => s.url.includes("19451") && s.url.includes("/ws/node"));
  wsA.emitOpen();
  await waitFor(() => wsA.sent.some((f) => f.type === "node_snapshot"), 1000);

  // 在 Relay A 下建立活跃 RTC 会话（绑定 relayEpoch=1, nodeId="node-same-id"）
  wsA.emitJson({ type: "rtc_signal", connGen: "gen-auto-rtc", fromDeviceId: "peer-1", signalType: "offer", payload: { sdp: "v=0" }, expiresAt: Date.now() + 30_000 });
  await waitFor(() => events.some((e) => e.type === "rtc_signal" && e.signal?.connGen === "gen-auto-rtc"), 1000);
  const openRtcRes = await manager.rtcInboundFrame({ connGen: "gen-auto-rtc", peerDeviceId: "peer-1", frame: { type: "rtc_state", state: "open" } });
  assert.equal(openRtcRes.ok, true);

  // 断线进入退避重连，同时磁盘配置切换为 Relay B（保持完全相同的 nodeId！）
  wsA.emitClose(1006, "relay A lost");
  const paCfgPath = path.join(paHomeDir, ".equaxis", "pa-node.json");
  const diskCfg = JSON.parse(fs.readFileSync(paCfgPath, "utf8"));
  diskCfg.relayUrl = "http://127.0.0.1:19452";
  diskCfg.token = "tok-reconn-beta-2222";
  fs.writeFileSync(paCfgPath, JSON.stringify(diskCfg, null, 2), "utf8");

  await waitFor(() => sockets.some((s) => s.url.includes("19452")), 2500, "auto reconnect to Relay B");
  const wsB = sockets.find((s) => s.url.includes("19452") && s.url.includes("/ws/node"));
  assert.ok(wsB && wsB.url.includes("tok-reconn-beta-2222"));
  wsB.emitOpen();
  await waitFor(() => wsB.sent.some((f) => f.type === "node_snapshot"), 1000);
  await waitFor(() => events.some((e) => e.type === "rtc_close" && e.connGen === "gen-auto-rtc" && e.reason === "reconnecting"), 1000, "旧 RTC 会话必须随自动重连关闭");

  const rtcOutBeforeEvent = events.filter((e) => e.type === "rtc_outbound_frame").length;
  const wsASentBefore = wsA.sent.length;
  harness.getAgentListener()?.({ type: "text_delta", sessionId: "s-reconn", delta: "SECRET_RELAY_B_EVENT" });
  await waitFor(() => wsB.sent.some((f) => f.type === "node_events" && JSON.stringify(f).includes("SECRET_RELAY_B_EVENT")), 1000);

  const rtcOutAfterEvent = events.filter((e) => e.type === "rtc_outbound_frame");
  assert.equal(rtcOutAfterEvent.length, rtcOutBeforeEvent, "自动重连切至 Relay B 后，旧 Relay A 的 RTC 会话必须收到 0 条广播");
  assert.equal(wsA.sent.length, wsASentBefore, "旧 Relay A socket 不得再发送新事件");
  const evOnB = wsB.sent.find((f) => f.type === "node_events" && JSON.stringify(f).includes("SECRET_RELAY_B_EVENT"));
  assert.equal(evOnB?.nodeId, "node-same-id");
});

test("Step2 P1-E: 同连接并发 pushSnapshotNow 乱序完成时严格保留高 seq 快照", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-seq-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  let bgTaskBlocked = false;
  const bgWaiters = [];
  const harness = makeStep2WsHarness({
    workDir, paHomeDir, piAgentHomeDir, sockets,
    onBgSnapshot: () => bgTaskBlocked
      ? new Promise((resolve) => { bgWaiters.push(resolve); })
      : Promise.resolve({ managedByHub: false, sessions: [], pendingApprovals: [], pendingApprovalCount: 0, totalRunning: 0, totalPendingApprovals: 0, latestCursor: 0, updatedAt: new Date().toISOString() })
  });
  const manager = new PaFleetManager({
    repoRoot, paHomeDir, piAgentHomeDir, coalesceMs: 10, snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harness.FakeStep2Ws(url), host: harness.host
  });
  t.after(async () => { await manager.dispose(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19461", token: "tok-seq-1111", nodeId: "node-seq",
    autoConnectNode: true, autoConnectClient: false, reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("/ws/node")), 1000);
  const ws = sockets.find((s) => s.url.includes("/ws/node"));
  ws.emitOpen();
  await waitFor(() => ws.sent.some((f) => f.type === "node_snapshot"), 1000);

  const sentSnapBefore = ws.sent.filter((f) => f.type === "node_snapshot").length;
  bgTaskBlocked = true;
  const snapSlow1 = manager.pushSnapshotNow(true);
  const snapFast2 = manager.pushSnapshotNow(true);
  await waitFor(() => bgWaiters.length === 2, 1000);
  bgWaiters[1]({ managedByHub: false, sessions: [], pendingApprovals: [], pendingApprovalCount: 0, totalRunning: 0, totalPendingApprovals: 0, latestCursor: 0, updatedAt: new Date().toISOString() });
  await snapFast2;
  bgWaiters[0]({ managedByHub: false, sessions: [], pendingApprovals: [], pendingApprovalCount: 0, totalRunning: 99, totalPendingApprovals: 0, latestCursor: 0, updatedAt: new Date().toISOString() });
  await snapSlow1;
  const newSnaps = ws.sent.filter((f) => f.type === "node_snapshot").slice(sentSnapBefore);
  assert.equal(newSnaps.length, 1, "晚到的旧快照必须被单调 seq 丢弃");
  assert.equal(newSnaps[0].runningCount, 0);
});

test("Step2 P1-D-1: connectNode / connectFleet / updateConfig 在途阻塞期间主动断连阻止建连复活", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-p1d1-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeD = path.join(tmpDir, "pa-home-d");
  const paHomeE = path.join(tmpDir, "pa-home-e");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeD, paHomeE, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  const seedHarnessD = makeStep2WsHarness({ workDir, paHomeDir: paHomeD, piAgentHomeDir, sockets });
  const seedMgr = new PaFleetManager({ repoRoot, paHomeDir: paHomeD, piAgentHomeDir, wsFactory: (url) => new seedHarnessD.FakeStep2Ws(url), host: seedHarnessD.host });
  await seedMgr.updateConfig({ relayUrl: "http://127.0.0.1:19401", token: "tok-d-11112222", nodeId: "node-d", projects: [{ id: "p1", name: "work", path: workDir }], reconnect: false });
  await seedMgr.dispose();

  let releaseD = null;
  let enteredD = false;
  const harnessD = makeStep2WsHarness({
    workDir, paHomeDir: paHomeD, piAgentHomeDir, sockets,
    onProjectsList: () => (enteredD = true, new Promise((resolve) => { releaseD = () => resolve([{ id: "p1", name: "work", path: workDir, exists: true }]); }))
  });
  const mgrD = new PaFleetManager({ repoRoot, paHomeDir: paHomeD, piAgentHomeDir, wsFactory: (url) => new harnessD.FakeStep2Ws(url), host: harnessD.host });
  t.after(() => mgrD.dispose().finally(() => fs.rmSync(tmpDir, { recursive: true, force: true })));
  const countBeforeD = sockets.length;
  const pendingConnNode = mgrD.connectNode({});
  const pendingConnFleet = mgrD.connectFleet({ relayUrl: "http://127.0.0.1:19401", token: "tok-d-11112222" });
  await waitFor(() => enteredD, 1000);
  await mgrD.disconnectNode({ disableAutoConnect: true });
  await mgrD.disconnectFleet({ disableAutoConnect: true });
  releaseD?.();
  await Promise.all([pendingConnNode, pendingConnFleet]);
  assert.equal(sockets.length, countBeforeD, "被断连取消的在途 connectNode/connectFleet 不得再创建 WS");
  const stAfterD = await mgrD.getState();
  assert.equal(stAfterD.config.autoConnectNode, false);
  assert.equal(stAfterD.config.autoConnectClient, false);

  let enteredE = false;
  let releaseE = null;
  const harnessE = makeStep2WsHarness({
    workDir, paHomeDir: paHomeE, piAgentHomeDir, sockets,
    onProjectsList: () => (enteredE = true, new Promise((resolve) => { releaseE = () => resolve([{ id: "p1", name: "work", path: workDir, exists: true }]); }))
  });
  const mgrE = new PaFleetManager({ repoRoot, paHomeDir: paHomeE, piAgentHomeDir, wsFactory: (url) => new harnessE.FakeStep2Ws(url), host: harnessE.host });
  t.after(() => mgrE.dispose());
  const countBeforeE = sockets.length;
  const pendingUpdate = mgrE.updateConfig({ relayUrl: "http://127.0.0.1:19401", token: "tok-e-11112222", nodeId: "node-e", autoConnectNode: true, autoConnectClient: true, reconnect: true });
  await waitFor(() => enteredE, 1000);
  await mgrE.disconnectNode({ disableAutoConnect: true });
  await mgrE.disconnectFleet({ disableAutoConnect: true });
  releaseE?.();
  await pendingUpdate;
  assert.equal(sockets.length, countBeforeE, "updateConfig 在途期间触发断连不得复活新连接");
  const stAfterE = await mgrE.getState();
  assert.equal(stAfterE.config.autoConnectNode, false);
  assert.equal(stAfterE.config.autoConnectClient, false);

  const desktopCfgE = JSON.parse(
    fs.readFileSync(path.join(paHomeE, ".equaxis", "pa-desktop.json"), "utf8")
  );
  assert.equal(desktopCfgE.autoConnectNode, false);
  assert.equal(desktopCfgE.autoConnectClient, false);

  const restartedHarnessE = makeStep2WsHarness({
    workDir,
    paHomeDir: paHomeE,
    piAgentHomeDir,
    sockets
  });
  const restartedMgrE = new PaFleetManager({
    repoRoot,
    paHomeDir: paHomeE,
    piAgentHomeDir,
    wsFactory: (url) => new restartedHarnessE.FakeStep2Ws(url),
    host: restartedHarnessE.host
  });
  try {
    await restartedMgrE.autoStartIfConfigured();
    assert.equal(
      sockets.length,
      countBeforeE,
      "autoConnect=false 持久化后新实例 autoStartIfConfigured 必须保持零重连"
    );
  } finally {
    await restartedMgrE.dispose();
  }
});

test("Step2 P1-D-2: autoStartIfConfigured 与 pairClaim 审批在途期间被主动断连中止，绝不复活 WS", async (t) => {
  const http = await import("node:http");
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-autostart-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const paHomePair = path.join(tmpDir, "pa-home-pair");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, paHomePair, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  // 1) autoStartIfConfigured 阻塞在 projectsList 时用户主动 disconnectNode + disconnectFleet
  const sockets = [];
  const seedHarnessA = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  const seedAuto = new PaFleetManager({ repoRoot, paHomeDir, piAgentHomeDir, wsFactory: (url) => new seedHarnessA.FakeStep2Ws(url), host: seedHarnessA.host });
  await seedAuto.updateConfig({ relayUrl: "http://127.0.0.1:19471", token: "tok-auto-1111", nodeId: "node-auto", autoConnectNode: true, autoConnectClient: true, reconnect: false });
  await seedAuto.dispose();

  let enteredAuto = false;
  let releaseAuto = null;
  const harnessA = makeStep2WsHarness({
    workDir, paHomeDir, piAgentHomeDir, sockets,
    onProjectsList: () => (enteredAuto = true, new Promise((resolve) => { releaseAuto = () => resolve([{ id: "p1", name: "work", path: workDir, exists: true }]); }))
  });
  const mgrAuto = new PaFleetManager({ repoRoot, paHomeDir, piAgentHomeDir, wsFactory: (url) => new harnessA.FakeStep2Ws(url), host: harnessA.host });
  t.after(async () => { await mgrAuto.dispose(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const countBeforeAuto = sockets.length;
  const pendingAuto = mgrAuto.autoStartIfConfigured();
  await waitFor(() => enteredAuto, 1000);
  await mgrAuto.disconnectNode({ disableAutoConnect: true });
  await mgrAuto.disconnectFleet({ disableAutoConnect: true });
  releaseAuto?.();
  await pendingAuto;
  assert.equal(sockets.length, countBeforeAuto, "autoStartIfConfigured 阻塞期间主动断连后不得再创建 node/client WS");
  const autoState = await mgrAuto.getState();
  assert.equal(autoState.config.autoConnectNode, false);
  assert.equal(autoState.config.autoConnectClient, false);

  // 2) pairClaim 等待审批期间用户主动 disconnect，审批返回后同样不得无视断连启动 node/client WS
  let resolvePairStatus = null;
  const pairSrv = http.createServer((req, res) => {
    res.setHeader("Connection", "close");
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.includes("/api/pair/claim")) {
      res.end(JSON.stringify({
        ok: true,
        pairId: "pr-race-1",
        verifyCode: "654321",
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      }));
      return;
    }
    if (req.url?.includes("/api/pair/status")) {
      new Promise((resolve) => { resolvePairStatus = resolve; }).then(() => {
        res.end(JSON.stringify({
          ok: true,
          status: "approved",
          deviceToken: "tok-pair-approved-9999",
          deviceId: "dev-pair-1",
          approvalSecret: "sec-pair-1"
        }));
      });
      return;
    }
    res.end("{}");
  });
  await new Promise((resolve) => pairSrv.listen(0, "127.0.0.1", resolve));
  const pairPort = pairSrv.address().port;
  t.after(() => new Promise((resolve) => {
    pairSrv.closeAllConnections?.();
    pairSrv.close(resolve);
  }));

  const harnessPair = makeStep2WsHarness({ workDir, paHomeDir: paHomePair, piAgentHomeDir, sockets });
  const mgrPair = new PaFleetManager({ repoRoot, paHomeDir: paHomePair, piAgentHomeDir, wsFactory: (url) => new harnessPair.FakeStep2Ws(url), host: harnessPair.host });
  t.after(() => mgrPair.dispose());
  const countBeforePair = sockets.length;
  const pendingPair = mgrPair.pairClaim({ pairCode: "123456", relayUrl: `http://127.0.0.1:${pairPort}`, waitForApproval: true, timeoutMs: 3000 });
  await waitFor(() => Boolean(resolvePairStatus), 1000, "pairClaim polling /api/pair/status");
  await mgrPair.disconnectNode({ disableAutoConnect: true });
  await mgrPair.disconnectFleet({ disableAutoConnect: true });
  resolvePairStatus();
  await pendingPair;
  assert.equal(sockets.length, countBeforePair, "pairClaim 审批在途被断连取消后，onApproved 不得创建 node/client WS");
});

test("F10-A: Relay A 悬停 abort_session 与握手 projectsList 于切换 Relay B 后释放，严禁向 Relay B 串发快照", async (t) => {
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-f10a-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeA = path.join(tmpDir, "pa-home-a");
  const paHomeB = path.join(tmpDir, "pa-home-b");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeA, paHomeB, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  let abortEntered = false;
  let releaseAbort = null;
  let snapshotPhase = "A";
  const harness = makeStep2WsHarness({ workDir, paHomeDir: paHomeA, piAgentHomeDir, sockets });
  harness.host.agentAbort = () =>
    new Promise((resolve) => {
      abortEntered = true;
      releaseAbort = resolve;
    });
  harness.host.sessionsList = async () =>
    snapshotPhase === "A"
      ? [{ id: "F10A_STALE_A", cwd: workDir, title: "F10A_STALE_A" }]
      : [{ id: "F10A_FRESH_B", cwd: workDir, title: "F10A_FRESH_B" }];

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir: paHomeA,
    piAgentHomeDir,
    snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harness.FakeStep2Ws(url),
    host: harness.host
  });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) Relay A 完成握手并收到初始快照，随后下发阻塞在 host.agentAbort() 的 abort_session
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19501",
    token: "tok-f10a-alpha-1111",
    nodeId: "node-f10a-alpha",
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("19501")), 1000, "Relay A socket");
  const wsA = sockets.find((s) => s.url.includes("19501") && s.url.includes("/ws/node"));
  wsA.emitOpen();
  await waitFor(() => wsA.sent.some((f) => f.type === "node_snapshot"), 1000, "Relay A snapshot");

  wsA.emitJson({
    type: "cmd_dispatch",
    cmdId: "cmd-f10a-abort-a",
    action: "abort_session",
    payload: { sessionId: "sess-f10a-1" }
  });
  await waitFor(() => abortEntered, 1000, "Relay A abort_session paused in host.agentAbort");

  // 2) 切换至 Relay B 并等待 B 的初始 node_snapshot 发出
  snapshotPhase = "B";
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19502",
    token: "tok-f10a-beta-2222",
    nodeId: "node-f10a-beta",
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("19502")), 1000, "Relay B socket");
  const wsB = sockets.find((s) => s.url.includes("19502") && s.url.includes("/ws/node"));
  wsB.emitOpen();
  await waitFor(() => wsB.sent.some((f) => f.type === "node_snapshot"), 1000, "Relay B snapshot");

  const bSnapsBeforeRelease = wsB.sent.filter((f) => f.type === "node_snapshot").length;
  const aSentBeforeRelease = wsA.sent.length;

  // 3) 释放 Relay A 的 agentAbort：若未绑定目标快照上下文，abort_session 会向 B 追加快照导致失败
  releaseAbort?.();
  await new Promise((r) => setTimeout(r, 50));

  const bSnapsAfterRelease = wsB.sent.filter((f) => f.type === "node_snapshot").length;
  assert.equal(
    bSnapsAfterRelease,
    bSnapsBeforeRelease,
    "Relay A 悬停的 abort_session 释放后绝不能向 Relay B 追加 node_snapshot"
  );
  assert.equal(wsA.sent.length, aSentBeforeRelease, "已切走的 Relay A 不得继续发送 cmd_result/快照");
  assert.equal(
    wsB.sent.some((f) => f.cmdId === "cmd-f10a-abort-a" || JSON.stringify(f).includes("F10A_STALE_A")),
    false
  );

  // 4) 覆盖 Relay A 握手期 projectsList 延迟至切换 Relay B 之后才返回的场景
  const socketsHs = [];
  let blockHs = true;
  let hsEntered = false;
  let releaseHs = null;
  const harnessHs = makeStep2WsHarness({
    workDir,
    paHomeDir: paHomeB,
    piAgentHomeDir,
    sockets: socketsHs,
    onProjectsList: () => {
      if (blockHs) {
        blockHs = false;
        hsEntered = true;
        return new Promise((resolve) => {
          releaseHs = () => resolve([{ id: "p-stale", name: "STALE_A_PROJ", path: workDir, exists: true }]);
        });
      }
      return Promise.resolve([{ id: "p-fresh", name: "FRESH_B_PROJ", path: workDir, exists: true }]);
    }
  });
  const mgrHs = new PaFleetManager({
    repoRoot,
    paHomeDir: paHomeB,
    piAgentHomeDir,
    snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harnessHs.FakeStep2Ws(url),
    host: harnessHs.host
  });
  t.after(() => mgrHs.dispose());

  // 显式传 projects 跳过 updateConfig 持久化预热，使 emitStateChanged 与 Relay A 握手同时悬停在 projectsList()
  const pendingHsA = mgrHs.updateConfig({
    relayUrl: "http://127.0.0.1:19503",
    token: "tok-hs-alpha-1111",
    nodeId: "node-hs-alpha",
    projects: [{ id: "p-init", name: "work", path: workDir }],
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => socketsHs.some((s) => s.url.includes("19503")), 1000);
  const wsHsA = socketsHs.find((s) => s.url.includes("19503") && s.url.includes("/ws/node"));
  wsHsA.emitOpen();
  await waitFor(() => hsEntered, 1000, "Relay A handshake paused in projectsList");

  const pendingHsB = mgrHs.updateConfig({
    relayUrl: "http://127.0.0.1:19504",
    token: "tok-hs-beta-2222",
    nodeId: "node-hs-beta",
    projects: [{ id: "p-init", name: "work", path: workDir }],
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => socketsHs.some((s) => s.url.includes("19504")), 1000);
  const wsHsB = socketsHs.find((s) => s.url.includes("19504") && s.url.includes("/ws/node"));
  wsHsB.emitOpen();

  releaseHs?.();
  await Promise.all([pendingHsA, pendingHsB]);
  await waitFor(() => wsHsB.sent.some((f) => f.type === "node_snapshot"), 1000, "Relay B handshake snapshot");
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(wsHsA.sent.length, 0, "旧 Relay A 延迟握手完成后严禁发送 node_hello 或 node_snapshot");
  const hsBSnaps = wsHsB.sent.filter((f) => f.type === "node_snapshot");
  assert.equal(hsBSnaps.length, 1);
  assert.equal(hsBSnaps[0].nodeId, "node-hs-beta");
  await mgrHs.dispose();
});

test("F04-A: selectReconnectCredentials 原子回退与 sanitizeErrorText 多凭据/close 原因脱敏", async (t) => {
  const {
    PaFleetManager,
    sanitizeErrorText,
    selectReconnectCredentials
  } = await loadMainModule("pa-fleet-manager");

  // 1) 原子选择函数单元测试：半残新配置严禁与旧配置字段混拼
  const fallbackCreds = {
    relayUrl: "http://127.0.0.1:19511",
    token: "tok-a-11112222",
    approvalSecret: "sec-a-11112222"
  };
  assert.deepEqual(selectReconnectCredentials(null, fallbackCreds), fallbackCreds);
  assert.deepEqual(
    selectReconnectCredentials({ relayUrl: "http://127.0.0.1:19512", token: "", approvalSecret: "sec-b" }, fallbackCreds),
    fallbackCreds
  );
  assert.deepEqual(
    selectReconnectCredentials({ relayUrl: "   ", token: "tok-b-33334444" }, fallbackCreds),
    fallbackCreds
  );
  const completeCreds = { relayUrl: "http://127.0.0.1:19512", token: "tok-b-33334444" };
  assert.deepEqual(selectReconnectCredentials(completeCreds, fallbackCreds), completeCreds);

  // 2) sanitizeErrorText：兼容单串与含空值数组（含短密钥）
  assert.equal(
    sanitizeErrorText(new Error("boom tok-single-999"), "tok-single-999").includes("tok-single-999"),
    false
  );
  const multiRedacted = sanitizeErrorText(
    "err old=tok-old-1111 new=tok-new-2222 sec=sec-3333 short=ab12",
    ["tok-old-1111", null, undefined, "", "tok-new-2222", "sec-3333", "ab12"]
  );
  for (const leaked of ["tok-old-1111", "tok-new-2222", "sec-3333", "ab12"]) {
    assert.equal(multiRedacted.includes(leaked), false, `不应泄露凭据 ${leaked}: ${multiRedacted}`);
  }

  // 3) 运行态重连验证：磁盘只有新 Relay B URL 而 Token 为空时，node 与 client 均原子回退至 Relay A（绝不把 A 的 Token 发往 B）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-f04a-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  let throwOnUrl = false;
  const harness = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: (url) => {
      if (throwOnUrl) {
        throw new Error(`connect failed url=${url} old=tok-f04a-alpha-1111 oldSec=sec-f04a-alpha-2222 newSec=sec-f04a-beta-4444`);
      }
      return new harness.FakeStep2Ws(url);
    },
    host: harness.host
  });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19511",
    token: "tok-f04a-alpha-1111",
    nodeId: "node-f04a",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(
    () =>
      sockets.some((s) => s.url.includes("19511") && s.url.includes("/ws/node")) &&
      sockets.some((s) => s.url.includes("19511") && s.url.includes("/ws/client")),
    1000,
    "initial Relay A node & client sockets"
  );
  const paCfgPath = path.join(paHomeDir, ".equaxis", "pa-node.json");
  const seededDisk = JSON.parse(fs.readFileSync(paCfgPath, "utf8"));
  seededDisk.approvalSecret = "sec-f04a-alpha-2222";
  fs.writeFileSync(paCfgPath, JSON.stringify(seededDisk, null, 2), "utf8");

  // 触发带 approvalSecret 的重新建连，使 NodeSocketTarget 携带 approvalSecret
  const beforeConnectCount = sockets.length;
  const connPromise = manager.connectNode({});
  await waitFor(() => sockets.length > beforeConnectCount, 1000, "connectNode socket");
  const nodeWsA1 = sockets.slice(beforeConnectCount).find((s) => s.url.includes("/ws/node"));
  const clientWsA1 = sockets.filter((s) => s.url.includes("19511") && s.url.includes("/ws/client")).at(-1);
  assert.ok(nodeWsA1 && clientWsA1);

  // close reason 携带明文 token 与 approvalSecret（在 open 前触发 close，验证 closeError 落入 lastError 与 reject 前已脱敏）
  const beforePartialCount = sockets.length;
  const partialRelayB = {
    ...seededDisk,
    relayUrl: "http://127.0.0.1:19512",
    token: ""
  };
  fs.writeFileSync(paCfgPath, JSON.stringify(partialRelayB, null, 2), "utf8");
  nodeWsA1.emitClose(1006, "kicked tok-f04a-alpha-1111 sec-f04a-alpha-2222");
  clientWsA1.emitClose(1006, "client kicked tok-f04a-alpha-1111");
  await assert.rejects(connPromise, (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    assert.equal(msg.includes("tok-f04a-alpha-1111"), false);
    assert.equal(msg.includes("sec-f04a-alpha-2222"), false);
    return true;
  });

  const errSnap = await manager.getState();
  assert.equal(errSnap.localStatus.nodeLastError?.includes("tok-f04a-alpha-1111"), false);
  assert.equal(errSnap.localStatus.nodeLastError?.includes("sec-f04a-alpha-2222"), false);
  assert.equal(errSnap.localStatus.clientLastError?.includes("tok-f04a-alpha-1111"), false);

  await waitFor(
    () =>
      sockets.slice(beforePartialCount).some((s) => s.url.includes("/ws/node")) &&
      sockets.slice(beforePartialCount).some((s) => s.url.includes("/ws/client")),
    2000,
    "reconnect sockets after partial relayUrl-only config"
  );
  const reconnSlice1 = sockets.slice(beforePartialCount);
  assert.equal(
    reconnSlice1.some((s) => s.url.includes("19512")),
    false,
    "新 Relay B 缺少 token 时绝不能用旧 token 建连到 19512"
  );
  for (const s of reconnSlice1) {
    assert.ok(s.url.includes("19511") && s.url.includes("tok-f04a-alpha-1111"));
  }

  // 反例：只有新 token 而 relayUrl 为空时同样整组回退至 Relay A，且 wsFactory 抛错同时带新旧凭据时全部脱敏
  const nodeWsA2 = reconnSlice1.find((s) => s.url.includes("/ws/node"));
  const clientWsA2 = reconnSlice1.find((s) => s.url.includes("/ws/client"));
  nodeWsA2.emitOpen();
  clientWsA2.emitOpen();
  await waitFor(async () => (await manager.getState()).localStatus.nodeConnected, 1000);

  const beforePartialTokCount = sockets.length;
  fs.writeFileSync(
    paCfgPath,
    JSON.stringify({ ...seededDisk, relayUrl: "", token: "tok-f04a-beta-3333" }, null, 2),
    "utf8"
  );
  nodeWsA2.emitClose(1006, "drop2");
  clientWsA2.emitClose(1006, "drop2");
  await waitFor(
    () =>
      sockets.slice(beforePartialTokCount).some((s) => s.url.includes("/ws/node")) &&
      sockets.slice(beforePartialTokCount).some((s) => s.url.includes("/ws/client")),
    2000,
    "reconnect sockets after partial token-only config"
  );
  for (const s of sockets.slice(beforePartialTokCount)) {
    assert.ok(s.url.includes("19511") && s.url.includes("tok-f04a-alpha-1111"));
    assert.equal(s.url.includes("tok-f04a-beta-3333"), false);
  }

  // 验证完整切新配置后，重连异常捕获对新旧 token + approvalSecret 全量脱敏
  const nodeWsA3 = sockets.slice(beforePartialTokCount).find((s) => s.url.includes("/ws/node"));
  const clientWsA3 = sockets.slice(beforePartialTokCount).find((s) => s.url.includes("/ws/client"));
  nodeWsA3.emitOpen();
  clientWsA3.emitOpen();
  await waitFor(async () => (await manager.getState()).localStatus.nodeConnected, 1000);

  fs.writeFileSync(
    paCfgPath,
    JSON.stringify(
      {
        ...seededDisk,
        relayUrl: "http://127.0.0.1:19512",
        token: "tok-f04a-beta-3333",
        approvalSecret: "sec-f04a-beta-4444"
      },
      null,
      2
    ),
    "utf8"
  );
  throwOnUrl = true;
  nodeWsA3.emitClose(1006, "switch err");
  clientWsA3.emitClose(1006, "switch err");
  await waitFor(
    async () => {
      const st = await manager.getState();
      return Boolean(st.localStatus.nodeLastError) && Boolean(st.localStatus.clientLastError);
    },
    2000,
    "reconnect catch sanitized errors"
  );
  const postCatchSnap = await manager.getState();
  for (const field of [postCatchSnap.localStatus.nodeLastError, postCatchSnap.localStatus.clientLastError]) {
    for (const secret of [
      "tok-f04a-alpha-1111",
      "sec-f04a-alpha-2222",
      "tok-f04a-beta-3333",
      "sec-f04a-beta-4444"
    ]) {
      assert.equal(field?.includes(secret), false, `重连异常不得泄露 ${secret}: ${field}`);
    }
  }
});

test("F04-B: StreamRingBuffer 预脱敏/身份隔离/断连清场与 PaRtcBridge 异步发送复核", async (t) => {
  const {
    PaFleetManager,
    PaRtcBridge,
    SessionStreamRingBuffer
  } = await loadMainModule("pa-fleet-manager");

  // 1) SessionStreamRingBuffer 单元测试：同身份保留，切身份与 clear() 立即清场
  const ring = new SessionStreamRingBuffer();
  ring.bindIdentity("http://a\0node-a\0dev-a");
  const stampedUnit = ring.stampEvent("s-unit", { type: "text_delta", delta: "hello" });
  assert.equal(ring.resume("s-unit", stampedUnit.streamId, 0).events.length, 1);
  ring.bindIdentity("http://a\0node-a\0dev-a");
  assert.equal(ring.resume("s-unit", stampedUnit.streamId, 0).events.length, 1);
  ring.bindIdentity("http://b\0node-a\0dev-a");
  assert.equal(ring.resume("s-unit", stampedUnit.streamId, 0).snapshotRequired, true);
  assert.equal(ring.resume("s-unit", stampedUnit.streamId, 0).events.length, 0);
  const stampedUnit2 = ring.stampEvent("s-unit", { type: "text_delta", delta: "world" });
  assert.equal(ring.resume("s-unit", stampedUnit2.streamId, 0).events.length, 1);
  ring.clear();
  assert.equal(ring.resume("s-unit", stampedUnit2.streamId, 0).snapshotRequired, true);

  // 2) PaFleetManager 集成验证：事件入 ring 前先脱敏，resume_session 不含原始令牌，切 Relay / disconnectNode 清场，RTC 异步回包防串台
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-f04b-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  const sockets = [];
  const events = [];
  let releaseSlowModels = null;
  let slowModelsEntered = false;
  const harness = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  harness.host.modelsList = () =>
    new Promise((resolve) => {
      slowModelsEntered = true;
      releaseSlowModels = () => resolve([{ provider: "p", id: "m-1", name: "Model 1" }]);
    });

  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    coalesceMs: 10,
    snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harness.FakeStep2Ws(url),
    host: harness.host
  });
  manager.onEvent((ev) => events.push(ev));
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19521",
    token: "tok-f04b-alpha-1111",
    nodeId: "node-f04b",
    autoConnectNode: true,
    autoConnectClient: false,
    rtcDirectEnabled: true,
    reconnect: false
  });
  const paCfgPath = path.join(paHomeDir, ".equaxis", "pa-node.json");
  const diskCfg = JSON.parse(fs.readFileSync(paCfgPath, "utf8"));
  diskCfg.approvalSecret = "sec-f04b-alpha-2222";
  fs.writeFileSync(paCfgPath, JSON.stringify(diskCfg, null, 2), "utf8");

  const beforeConnA = sockets.length;
  const connAPromise = manager.connectNode({});
  await waitFor(() => sockets.length > beforeConnA, 1000, "connectNode A socket");
  const wsA = sockets.slice(beforeConnA).find((s) => s.url.includes("/ws/node"));
  wsA.emitOpen();
  await connAPromise;
  await waitFor(() => wsA.sent.some((f) => f.type === "node_snapshot"), 1000);

  // 发送含敏感令牌的本地事件，再通过 resume_session 验证 ring 内存储已预脱敏
  harness.getAgentListener()?.({
    type: "text_delta",
    sessionId: "sess-f04b",
    delta: "leaked=tok-f04b-alpha-1111 and sec=sec-f04b-alpha-2222"
  });
  await waitFor(
    () => wsA.sent.some((f) => f.type === "node_events"),
    1000,
    "Relay A node_events emitted"
  );
  const evFrameA = wsA.sent.find((f) => f.type === "node_events");
  const streamIdA = evFrameA.events[0].streamId;
  assert.ok(streamIdA);

  wsA.emitJson({
    type: "cmd_dispatch",
    cmdId: "cmd-resume-a",
    action: "resume_session",
    payload: { sessionId: "sess-f04b", streamId: streamIdA, lastSeq: 0 }
  });
  await waitFor(
    () => wsA.sent.some((f) => f.type === "cmd_result" && f.cmdId === "cmd-resume-a"),
    1000,
    "resume_session result on Relay A"
  );
  const resumeResA = wsA.sent.find((f) => f.type === "cmd_result" && f.cmdId === "cmd-resume-a");
  assert.equal(resumeResA.data.events.length, 1);
  const resumeRawA = JSON.stringify(resumeResA);
  assert.equal(resumeRawA.includes("tok-f04b-alpha-1111"), false, "resume_session 不得回放原始 token");
  assert.equal(resumeRawA.includes("sec-f04b-alpha-2222"), false, "resume_session 不得回放原始 approvalSecret");

  // 打开 RTC 会话并派发异步悬停的 get_models，随后切换 Relay B
  wsA.emitJson({
    type: "rtc_signal",
    connGen: "gen-f04b",
    fromDeviceId: "peer-f04b",
    signalType: "offer",
    payload: {},
    expiresAt: Date.now() + 30_000
  });
  await manager.rtcInboundFrame({
    connGen: "gen-f04b",
    peerDeviceId: "peer-f04b",
    frame: { type: "rtc_state", state: "open" }
  });
  const pendingRtcCmd = manager.rtcInboundFrame({
    connGen: "gen-f04b",
    peerDeviceId: "peer-f04b",
    frame: { type: "client_cmd", cmdId: "rtc-models-stale", action: "get_models", payload: {} }
  });
  await waitFor(() => slowModelsEntered, 1000, "RTC get_models suspended");
  const rtcOutCountBeforeSwitch = events.filter((e) => e.type === "rtc_outbound_frame").length;

  // 切换到 Relay B：应清空 StreamRingBuffer 并关闭旧 RTC 会话
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19522",
    token: "tok-f04b-beta-3333",
    nodeId: "node-f04b",
    autoConnectNode: true,
    autoConnectClient: false,
    reconnect: true
  });
  await waitFor(() => sockets.some((s) => s.url.includes("19522")), 1000);
  const wsB = sockets.find((s) => s.url.includes("19522") && s.url.includes("/ws/node"));
  wsB.emitOpen();
  await waitFor(() => wsB.sent.some((f) => f.type === "node_snapshot"), 1000);

  // 释放旧 RTC 命令：绝不能再发射 rtc_outbound_frame
  releaseSlowModels?.();
  await pendingRtcCmd;
  assert.equal(
    events.filter((e) => e.type === "rtc_outbound_frame").length,
    rtcOutCountBeforeSwitch,
    "切换 Relay B 后释放的旧 RTC 异步命令严禁发出 rtc_outbound_frame"
  );

  // 在 Relay B 上用旧 streamIdA 请求 resume_session：因切身份清场，必须要求 snapshotRequired=true 且 events=[]
  wsB.emitJson({
    type: "cmd_dispatch",
    cmdId: "cmd-resume-b-stale",
    action: "resume_session",
    payload: { sessionId: "sess-f04b", streamId: streamIdA, lastSeq: 0 }
  });
  await waitFor(
    () => wsB.sent.some((f) => f.type === "cmd_result" && f.cmdId === "cmd-resume-b-stale"),
    1000
  );
  const resumeResB = wsB.sent.find((f) => f.type === "cmd_result" && f.cmdId === "cmd-resume-b-stale");
  assert.equal(resumeResB.data.snapshotRequired, true);
  assert.equal(resumeResB.data.events.length, 0);

  // 在 Relay B 上写入新事件后主动 disconnectNode 再重连，同样必须清场旧环
  harness.getAgentListener()?.({ type: "text_delta", sessionId: "sess-f04b", delta: "b-msg" });
  await waitFor(() => wsB.sent.some((f) => f.type === "node_events"), 1000);
  const streamIdB = wsB.sent.find((f) => f.type === "node_events").events[0].streamId;

  await manager.disconnectNode({ disableAutoConnect: false });
  const beforeConnB2 = sockets.length;
  const connB2Promise = manager.connectNode({});
  await waitFor(() => sockets.length > beforeConnB2, 1000, "connectNode B2 socket");
  const wsB2 = sockets.slice(beforeConnB2).find((s) => s.url.includes("/ws/node"));
  wsB2.emitOpen();
  await connB2Promise;
  await waitFor(() => wsB2.sent.some((f) => f.type === "node_snapshot"), 1000);
  wsB2.emitJson({
    type: "cmd_dispatch",
    cmdId: "cmd-resume-b-after-disc",
    action: "resume_session",
    payload: { sessionId: "sess-f04b", streamId: streamIdB, lastSeq: 0 }
  });
  await waitFor(
    () => wsB2.sent.some((f) => f.type === "cmd_result" && f.cmdId === "cmd-resume-b-after-disc"),
    1000
  );
  const resumeAfterDisc = wsB2.sent.find(
    (f) => f.type === "cmd_result" && f.cmdId === "cmd-resume-b-after-disc"
  );
  assert.equal(resumeAfterDisc.data.snapshotRequired, true);
  assert.equal(resumeAfterDisc.data.events.length, 0);

  // 3) PaRtcBridge 直接异步发送防线：命令执行中途被新世代 offer 覆写或 rtc_state=closed 时丢弃出站帧
  const bridge = new PaRtcBridge();
  const bridgeEvs = [];
  bridge.handleIncomingSignal(
    { connGen: "g-direct", fromDeviceId: "dev-1", signalType: "offer", payload: {}, expiresAt: Date.now() + 20_000 },
    true,
    (e) => bridgeEvs.push(e),
    { relayEpoch: 1, nodeId: "node-1" }
  );
  await bridge.handleInboundDataFrame(
    { connGen: "g-direct", peerDeviceId: "dev-1", frame: { type: "rtc_state", state: "open" } },
    () => ({}),
    (e) => bridgeEvs.push(e),
    { relayEpoch: 1, nodeId: "node-1" }
  );
  let releaseDirect = null;
  const directPromise = bridge.handleInboundDataFrame(
    { connGen: "g-direct", peerDeviceId: "dev-1", frame: { type: "client_cmd", cmdId: "c1", action: "get_models", payload: {} } },
    (sendFrame) => ({
      host: {
        ...harness.host,
        modelsList: () => new Promise((resolve) => { releaseDirect = () => resolve([]); })
      },
      activeNodeId: "node-1",
      activeToken: "tok",
      activeApprovalSecret: "",
      paHomeDir,
      piAgentHomeDir,
      knownSessionIds: new Set(),
      dedup: { begin: () => ({ kind: "new" }), complete: () => {}, fail: () => {}, updateStage: () => {}, getStatus: () => ({ ok: true, cmdId: "", status: "unknown" }) },
      streamBuffer: new SessionStreamRingBuffer(),
      prewarm: { getSlot: () => null, release: () => {}, prewarm: async () => ({ ok: true }) },
      loadProtocolModule: async () => ({}),
      sendNodeFrame: sendFrame,
      emitEvent: () => {},
      pushSnapshotNow: async () => {}
    }),
    (e) => bridgeEvs.push(e),
    { relayEpoch: 1, nodeId: "node-1" }
  );
  await waitFor(() => Boolean(releaseDirect), 1000);
  // 中途同 connGen 收到新节点世代的信号或关流，异步回复必须被 sendDirect 静默丢弃
  bridge.closePeer("dev-1", "revoked", (e) => bridgeEvs.push(e));
  releaseDirect();
  await directPromise;
  assert.equal(bridgeEvs.filter((e) => e.type === "rtc_outbound_frame").length, 0);

  // 验证同 connGen 被替换或 relayEpoch 变更时 sendDirect 同样丢弃出站帧
  bridge.handleIncomingSignal(
    { connGen: "g-epoch", fromDeviceId: "dev-2", signalType: "offer", payload: {}, expiresAt: Date.now() + 20_000 },
    true,
    (e) => bridgeEvs.push(e)
  );
  await bridge.handleInboundDataFrame(
    { connGen: "g-epoch", peerDeviceId: "dev-2", frame: { type: "rtc_state", state: "open" } },
    () => ({}),
    (e) => bridgeEvs.push(e)
  );
  let releaseEpochDirect = null;
  const epochDirectPromise = bridge.handleInboundDataFrame(
    { connGen: "g-epoch", peerDeviceId: "dev-2", frame: { type: "client_cmd", cmdId: "c2", action: "get_models", payload: {} } },
    (sendFrame) => ({
      host: {
        ...harness.host,
        modelsList: () => new Promise((resolve) => { releaseEpochDirect = () => resolve([]); })
      },
      activeNodeId: "node-1",
      activeToken: "tok",
      activeApprovalSecret: "",
      paHomeDir,
      piAgentHomeDir,
      knownSessionIds: new Set(),
      dedup: { begin: () => ({ kind: "new" }), complete: () => {}, fail: () => {}, updateStage: () => {}, getStatus: () => ({ ok: true, cmdId: "", status: "unknown" }) },
      streamBuffer: new SessionStreamRingBuffer(),
      prewarm: { getSlot: () => null, release: () => {}, prewarm: async () => ({ ok: true }) },
      loadProtocolModule: async () => ({}),
      sendNodeFrame: sendFrame,
      emitEvent: () => {},
      pushSnapshotNow: async () => {}
    }),
    (e) => bridgeEvs.push(e),
    { relayEpoch: 1, nodeId: "node-1" }
  );
  await waitFor(() => Boolean(releaseEpochDirect), 1000);
  // 模拟新节点世代重新绑定到同一 connGen
  bridge.handleIncomingSignal(
    { connGen: "g-epoch", fromDeviceId: "dev-2", signalType: "candidate", payload: {}, expiresAt: Date.now() + 20_000 },
    true,
    (e) => bridgeEvs.push(e),
    { relayEpoch: 2, nodeId: "node-2" }
  );
  releaseEpochDirect();
  await epochDirectPromise;
  assert.equal(bridgeEvs.filter((e) => e.type === "rtc_outbound_frame").length, 0);
});

test("F05: pairClaim 审批在途被 updateConfig 抢先覆写后，迟到审批不得回写覆盖新配置", async (t) => {
  const http = await import("node:http");
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-f05-pair-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  let resolvePairStatus = null;
  const srv = http.createServer((req, res) => {
    res.setHeader("Connection", "close");
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.includes("/api/pair/claim")) {
      res.end(
        JSON.stringify({
          ok: true,
          pairId: "pr-f05-1",
          verifyCode: "112233",
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        })
      );
      return;
    }
    if (req.url?.includes("/api/pair/status")) {
      new Promise((resolve) => {
        resolvePairStatus = resolve;
      }).then(() => {
        res.end(
          JSON.stringify({
            ok: true,
            status: "approved",
            deviceToken: "tok-stale-pair-0000",
            deviceId: "dev-stale-pair",
            approvalSecret: "sec-stale-pair-0000"
          })
        );
      });
      return;
    }
    res.end("{}");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  t.after(
    () =>
      new Promise((resolve) => {
        srv.closeAllConnections?.();
        srv.close(resolve);
      })
  );

  const sockets = [];
  const harness = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: (url) => new harness.FakeStep2Ws(url),
    host: harness.host
  });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pairPromise = manager.pairClaim({
    pairCode: "654321",
    relayUrl: `http://127.0.0.1:${port}`,
    waitForApproval: true,
    timeoutMs: 3000
  });
  await waitFor(() => Boolean(resolvePairStatus), 1000, "pairClaim waiting on /api/pair/status");

  // 审批未返回前用户通过 updateConfig 写入新配置
  await manager.updateConfig({
    relayUrl: "http://127.0.0.1:19529",
    token: "tok-newer-update-9999",
    nodeId: "node-newer-update",
    autoConnectNode: false,
    autoConnectClient: false,
    reconnect: false
  });

  resolvePairStatus();
  const pairRes = await pairPromise;
  assert.equal(pairRes.ok, false);
  assert.equal(pairRes.approved, false);
  assert.equal(pairRes.error, "Stale pairing approval discarded");

  const paCfgPath = path.join(paHomeDir, ".equaxis", "pa-node.json");
  const diskCfg = JSON.parse(fs.readFileSync(paCfgPath, "utf8"));
  assert.equal(diskCfg.nodeId, "node-newer-update");
  assert.equal(diskCfg.token, "tok-newer-update-9999");
  assert.equal(diskCfg.relayUrl, "http://127.0.0.1:19529");
  assert.equal(sockets.length, 0, "被取代的配对审批不得建连");
});

test("P0-3 & P1-3(Desktop): X-Equaxis-Token 请求头、desktop 双角色配对与 remoteResolveApproval 并发 cmdId 精确匹配", async (t) => {
  const http = await import("node:http");
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-p03-hdr-"));
  const workDir = path.join(tmpDir, "work");
  const paHomeDir = path.join(tmpDir, "pa-home");
  const piAgentHomeDir = path.join(tmpDir, "pi-home");
  for (const d of [workDir, paHomeDir, piAgentHomeDir]) fs.mkdirSync(d, { recursive: true });

  // 1) 真实 HTTP 间谍服务：校验 pairing.ts 管理接口发送 X-Equaxis-Token + Authorization 且绝不发送旧 X-PA-Token，
  //    并校验桌面端配对认领申请 role === "desktop"
  const capturedReqs = [];
  const spySrv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      capturedReqs.push({
        url: req.url,
        method: req.method,
        headers: { ...req.headers },
        body: rawBody ? JSON.parse(rawBody) : null
      });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/api/pair/create")) {
        res.end(
          JSON.stringify({
            ok: true,
            pairId: "pr-hdr-1",
            pairCode: "123456",
            pairUrl: "http://127.0.0.1/#pair=pr-hdr-1",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            maxAttempts: 5
          })
        );
        return;
      }
      if (req.url?.includes("/api/devices")) {
        res.end(JSON.stringify({ ok: true, devices: [], pendingPairs: [] }));
        return;
      }
      if (req.url?.includes("/api/pair/claim")) {
        res.end(
          JSON.stringify({
            ok: true,
            pairId: "pr-hdr-1",
            status: "pending_approval",
            verifyCode: "4321",
            expiresAt: new Date(Date.now() + 60_000).toISOString()
          })
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => spySrv.listen(0, "127.0.0.1", resolve));
  const spyPort = spySrv.address().port;
  t.after(
    () =>
      new Promise((resolve) => {
        spySrv.closeAllConnections?.();
        spySrv.close(resolve);
      })
  );

  const sockets = [];
  const harness = makeStep2WsHarness({ workDir, paHomeDir, piAgentHomeDir, sockets });
  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir,
    wsFactory: (url) => new harness.FakeStep2Ws(url),
    host: harness.host
  });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await manager.updateConfig({
    relayUrl: `http://127.0.0.1:${spyPort}`,
    token: "eqdv_hdr_check_tok",
    nodeId: "desk-hdr-1",
    autoConnectNode: false,
    autoConnectClient: true,
    reconnect: false
  });

  await manager.pairCreate();
  await manager.listDevices();
  await manager.pairClaim({
    relayUrl: `http://127.0.0.1:${spyPort}`,
    pairCode: "123456",
    deviceName: "Desk Claimer",
    waitForApproval: false
  });

  const createReq = capturedReqs.find((r) => r.url?.includes("/api/pair/create"));
  const listReq = capturedReqs.find((r) => r.url?.includes("/api/devices"));
  const claimReq = capturedReqs.find((r) => r.url?.includes("/api/pair/claim"));
  assert.ok(createReq && listReq && claimReq);
  for (const r of [createReq, listReq]) {
    assert.equal(r.headers["x-equaxis-token"], "eqdv_hdr_check_tok");
    assert.equal(r.headers.authorization, "Bearer eqdv_hdr_check_tok");
    assert.equal("x-pa-token" in r.headers, false, "must not send deprecated X-PA-Token header");
  }
  assert.equal(claimReq.body.role, "desktop", "desktop pairing must request desktop dual-role");

  // 2) remoteResolveApproval 并发精确 cmdId 匹配 + 乱序/陈旧回执隔离 + 旧版 app_* 兼容
  const connPromise = manager.connectFleet({});
  await waitFor(() => sockets.some((s) => s.url.includes("/ws/client")), 1000);
  const clientWs = sockets.find((s) => s.url.includes("/ws/client"));
  clientWs.emitOpen();
  await connPromise;

  const p1 = manager.remoteResolveApproval({
    nodeId: "win-concurrent",
    sessionId: "s-1",
    approvalId: "apr-1",
    decision: "approve"
  });
  const p2 = manager.remoteResolveApproval({
    nodeId: "win-concurrent",
    sessionId: "s-1",
    approvalId: "apr-2",
    decision: "reject"
  });
  const appFrames = clientWs.sent.filter((f) => f.type === "approve_action");
  assert.equal(appFrames.length, 2);
  const cmdId1 = appFrames[0].cmdId;
  const cmdId2 = appFrames[1].cmdId;
  assert.ok(cmdId1 && cmdId2 && cmdId1 !== cmdId2);

  let p1Settled = false;
  p1.then(
    () => { p1Settled = true; },
    () => { p1Settled = true; }
  );

  // 先返回第 2 条的 cmdId -> 仅 p2 完成，p1 仍保持 pending
  clientWs.emitJson({
    type: "cmd_result",
    cmdId: cmdId2,
    nodeId: "win-concurrent",
    action: "resolve_approval",
    ok: true,
    data: { ok: true, id: "apr-2" }
  });
  const res2 = await p2;
  assert.equal(res2.ok, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p1Settled, false, "p1 must not be resolved by p2 cmd_result");

  // 伪造无关 pa_stale_999 的 cmd_result 不得误结算 p1
  clientWs.emitJson({
    type: "cmd_result",
    cmdId: "pa_stale_999",
    nodeId: "win-concurrent",
    action: "resolve_approval",
    ok: true,
    data: { ok: true }
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p1Settled, false, "unrelated pa_* cmdId must not hijack pending approval");

  // 精确返回 cmdId1 失败 -> p1 返回 ok: false 且透传错误文案
  clientWs.emitJson({
    type: "cmd_result",
    cmdId: cmdId1,
    nodeId: "win-concurrent",
    action: "resolve_approval",
    ok: false,
    error: "approval expired"
  });
  const res1 = await p1;
  assert.equal(res1.ok, false);
  assert.match(String(res1.error ?? ""), /approval expired/);

  // 兼容旧版 Relay 覆写为 app_* 的降级匹配
  const pLegacy = manager.remoteResolveApproval({
    nodeId: "win-concurrent",
    sessionId: "s-1",
    approvalId: "apr-legacy",
    decision: "approve"
  });
  clientWs.emitJson({
    type: "cmd_result",
    cmdId: "app_legacy_fallback_1",
    nodeId: "win-concurrent",
    action: "resolve_approval",
    ok: true,
    data: { ok: true }
  });
  const resLegacy = await pLegacy;
  assert.equal(resLegacy.ok, true);
});

test("P1-6(PA Downlink): node-downlink 支持中文文件名非转义、合并暂存/未暂存 diffStat 与路径安全守卫", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pa-cn-diff-"));
  const repoDir = path.join(tmpDir, "repo");
  const paHomeDir = path.join(tmpDir, "pa-home");
  fs.mkdirSync(paHomeDir, { recursive: true });
  initTempGitRepo(repoDir);

  // 创建并提交含中文目录与文件名的受控文件，以及待删除文件
  const cnDir = path.join(repoDir, "中文目录");
  fs.mkdirSync(cnDir, { recursive: true });
  fs.writeFileSync(path.join(cnDir, "已提交文件.txt"), "第一行\n第二行\n", "utf8");
  fs.writeFileSync(path.join(cnDir, "将被删除.txt"), "bye\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "add chinese files"], { cwd: repoDir, stdio: "ignore" });

  // 构造 4 种工作树状态：未暂存修改 (M)、已暂存新增 (A)、未跟踪 (??)、已删除 (D)
  fs.writeFileSync(path.join(cnDir, "已提交文件.txt"), "第一行\n第二行已修改\n新增第三行\n", "utf8");
  fs.writeFileSync(path.join(cnDir, "已暂存新增.txt"), "暂存行1\n暂存行2\n", "utf8");
  execFileSync("git", ["add", "中文目录/已暂存新增.txt"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(cnDir, "未跟踪文档.txt"), "草稿1\n草稿2\n", "utf8");
  fs.unlinkSync(path.join(cnDir, "将被删除.txt"));

  const relayToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: relayToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");
  const manager = new PaFleetManager({
    repoRoot,
    paHomeDir,
    piAgentHomeDir: paHomeDir,
    snapshotIntervalMs: 60_000,
    host: {
      defaultCwd: repoDir,
      repoRoot,
      paHomeDir,
      piAgentHomeDir: paHomeDir,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || repoDir),
      getAuthorizedWorkspaceRoots: () => [repoDir],
      projectsList: async () => [{ id: "p1", name: "repo", path: repoDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () => [],
      sessionsRead: async () => { throw new Error("unused"); },
      sessionsReadRange: async () => ({
        sessionId: "", sessionPath: "", totalMessages: 0, startIndex: 0, endIndex: 0, hasMoreBefore: false, messages: []
      }),
      sessionsCreate: async () => { throw new Error("unused"); },
      agentSend: async () => ({ accepted: true }),
      agentAbort: async () => {},
      agentSetModel: async () => {},
      agentSetThinkingLevel: async () => {},
      setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
      modelsList: async () => [],
      approvalsList: async () => [],
      approvalsResolve: async () => ({ ok: true }),
      backgroundTasksSnapshot: async () => ({
        managedByHub: false, sessions: [], pendingApprovals: [], pendingApprovalCount: 0,
        totalRunning: 0, totalPendingApprovals: 0, latestCursor: 0, updatedAt: new Date().toISOString()
      }),
      onAgentEvent: () => () => {}
    }
  });
  t.after(async () => {
    await manager.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await manager.updateConfig({
    relayUrl: relay.baseUrl,
    token: relayToken,
    nodeId: "cn-diff-node",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(async () => {
    const st = await manager.getState();
    return st.localStatus.nodeConnected && st.localStatus.clientConnected && st.fleet.nodes.some((n) => n.nodeId === "cn-diff-node" && n.online);
  });

  const diff = await manager.remoteGetDiff({ nodeId: "cn-diff-node", cwd: repoDir });
  assert.equal(diff.ok, true);

  const byPath = new Map(diff.files.map((f) => [f.path, f]));
  assert.equal(byPath.get("中文目录/已提交文件.txt")?.status, "M");
  assert.equal(byPath.get("中文目录/已暂存新增.txt")?.status, "A");
  assert.equal(byPath.get("中文目录/未跟踪文档.txt")?.status, "??");
  assert.equal(byPath.get("中文目录/未跟踪文档.txt")?.added, 2);
  assert.equal(byPath.get("中文目录/将被删除.txt")?.status, "D");
  assert.equal(
    diff.files.some((f) => /\\[0-7]{3}/.test(f.path)),
    false,
    "git status/diff paths must not contain octal escape sequences"
  );
  assert.ok(diff.diffStat.includes("已提交文件.txt"), "diffStat must include unstaged changes");
  assert.ok(diff.diffStat.includes("已暂存新增.txt"), "diffStat must include staged (--cached) changes");

  // 读取中文路径补丁（未暂存 + 已暂存）
  const workingPatch = await manager.remoteGetDiffFile({
    nodeId: "cn-diff-node",
    cwd: repoDir,
    filePath: "中文目录/已提交文件.txt",
    staged: false
  });
  assert.equal(workingPatch.ok, true);
  assert.ok(workingPatch.patch.includes("+第二行已修改"));

  const stagedPatch = await manager.remoteGetDiffFile({
    nodeId: "cn-diff-node",
    cwd: repoDir,
    filePath: "中文目录/已暂存新增.txt",
    staged: true
  });
  assert.equal(stagedPatch.ok, true);
  assert.ok(stagedPatch.patch.includes("+暂存行1"));

  // get_diff_file 路径守卫拦截 NTFS ADS、Windows 保留设备名与跨目录穿越
  for (const unsafe of ["../outside.txt", "tracked.txt:hidden", "CON"]) {
    const blocked = await manager.remoteGetDiffFile({
      nodeId: "cn-diff-node",
      cwd: repoDir,
      filePath: unsafe
    });
    assert.equal(blocked.ok, false, `get_diff_file must block ${unsafe}`);
  }
});

test("P0-3 & P1-7(Cloud DO 实机行为): FleetRelayDO 角色隔离、64KiB 限流、快照白名单、cmdId 透传、离线队列上限与安全头", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { build } = await import("esbuild");
  const { pathToFileURL } = await import("node:url");
  const { verifyApprovalAction } = await import("../../src/pa-relay/protocol.mjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cloud-do-test-"));
  const outFile = path.join(tmpDir, "cloud-relay.mjs");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  await build({
    entryPoints: [path.join(repoRoot, "relay", "src", "index.ts")],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
    plugins: [
      {
        name: "mock-cloudflare-workers",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "cloudflare:workers",
            namespace: "cf-mock"
          }));
          b.onLoad({ filter: /.*/, namespace: "cf-mock" }, () => ({
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
            loader: "js"
          }));
        }
      }
    ]
  });

  const cloudMod = await import(pathToFileURL(outFile).href);
  const { FleetRelayDO } = cloudMod;
  const workerDefault = cloudMod.default;

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const accepted = new Map();
  const makeFakeDoWs = () => {
    const ws = {
      sent: [],
      closed: null,
      send(raw) { ws.sent.push(JSON.parse(String(raw))); },
      close(code, reason) { ws.closed = { code, reason }; }
    };
    return ws;
  };

  const prevWebSocketPair = globalThis.WebSocketPair;
  let lastAcceptedPair = null;
  globalThis.WebSocketPair = class FakeWebSocketPair {
    constructor() {
      const client = makeFakeDoWs();
      const server = makeFakeDoWs();
      lastAcceptedPair = { client, server };
      return [client, server];
    }
  };
  t.after(() => {
    if (prevWebSocketPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = prevWebSocketPair;
  });

  const sql = {
    exec(query, ...params) {
      const trimmed = String(query).trim();
      if (params.length === 0 && /^(CREATE|PRAGMA|ALTER|BEGIN|COMMIT|ROLLBACK)/i.test(trimmed)) {
        db.exec(trimmed);
        return { toArray: () => [], one: () => undefined };
      }
      const stmt = db.prepare(trimmed);
      if (/^(SELECT|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      }
      stmt.run(...params);
      return { toArray: () => [], one: () => undefined };
    }
  };

  const ctx = {
    storage: { sql },
    blockConcurrencyWhile(fn) { return fn(); },
    acceptWebSocket(ws, tags = []) { accepted.set(ws, [...tags]); },
    getWebSockets(tag) {
      const out = [];
      for (const [ws, tags] of accepted.entries()) {
        if (!tag || tags.includes(tag)) out.push(ws);
      }
      return out;
    },
    getTags(ws) { return accepted.get(ws) ?? []; }
  };

  const masterToken = generateRelayToken();
  const env = {
    RELAY_TOKEN: masterToken,
    ASSETS: {
      async fetch() {
        return new Response("<html>pa-web</html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" }
        });
      }
    }
  };
  const doInst = new FleetRelayDO(ctx, env);
  env.FLEET_RELAY = {
    idFromName: () => "singleton",
    get: () => ({ fetch: (req) => doInst.fetch(req) })
  };

  // 1) 所有静态资产、PWA 路由、ASSETS 代理与 404 均带安全响应头
  for (const urlPath of ["/", "/manifest.webmanifest", "/sw.js", "/app.css", "/app.js", "/unknown-404"]) {
    const res = await workerDefault.fetch(new Request(`https://relay.example.com${urlPath}`), env);
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", `nosniff missing on ${urlPath}`);
    assert.equal(res.headers.get("X-Frame-Options"), "DENY", `DENY missing on ${urlPath}`);
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer", `no-referrer missing on ${urlPath}`);
  }
  const do401 = await doInst.fetch(new Request("https://relay.example.com/nonexistent-do-route"));
  assert.equal(do401.status, 401);
  assert.equal(do401.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(do401.headers.get("X-Frame-Options"), "DENY");
  const do426 = await doInst.fetch(
    new Request("https://relay.example.com/nonexistent-do-route", {
      headers: { Authorization: `Bearer ${masterToken}` }
    })
  );
  assert.equal(do426.status, 426);
  assert.equal(do426.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(do426.headers.get("X-Frame-Options"), "DENY");
  assert.equal(do426.headers.get("Referrer-Policy"), "no-referrer");
  const do404 = await doInst.fetch(
    new Request("https://relay.example.com/ws/unknown", {
      headers: { Authorization: `Bearer ${masterToken}`, Upgrade: "websocket" }
    })
  );
  assert.equal(do404.status, 404);
  assert.equal(do404.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(do404.headers.get("X-Frame-Options"), "DENY");
  assert.equal(do404.headers.get("Referrer-Policy"), "no-referrer");

  // 2) readJsonRequest 64 KiB 上限（含 Content-Length 与无 Content-Length 流式读取两种路径）-> 413 payload_too_large
  const bigBody = JSON.stringify({ deviceId: "dev-big", role: "client", pairCode: "123456", deviceName: "z".repeat(70 * 1024) });
  const bigRes = await doInst.fetch(
    new Request("https://relay.example.com/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(bigBody)) },
      body: bigBody
    })
  );
  assert.equal(bigRes.status, 413);
  assert.equal((await bigRes.json()).error, "payload_too_large");

  const streamBigRes = await doInst.fetch(
    new Request("https://relay.example.com/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode('{"deviceId":"d","role":"client","pairCode":"123456","deviceName":"'));
          controller.enqueue(enc.encode("q".repeat(70 * 1024)));
          controller.enqueue(enc.encode('"}'));
          controller.close();
        }
      }),
      duplex: "half"
    })
  );
  assert.equal(streamBigRes.status, 413);
  assert.equal((await streamBigRes.json()).error, "payload_too_large");

  // 3) 云端配对 node 与 desktop 角色，校验角色矩阵与 /ws/client 403 阻断
  const pairDevice = async (deviceId, role) => {
    const createRes = await doInst.fetch(
      new Request("https://relay.example.com/api/pair/create", {
        method: "POST",
        headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
        body: "{}"
      })
    );
    const ticket = await createRes.json();
    const claimRes = await doInst.fetch(
      new Request("https://relay.example.com/api/pair/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairCode: ticket.pairCode, deviceId, deviceName: deviceId, role, platform: "win32" })
      })
    );
    const claim = await claimRes.json();
    await doInst.fetch(
      new Request("https://relay.example.com/api/pair/approve", {
        method: "POST",
        headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pairId: ticket.pairId })
      })
    );
    const stRes = await doInst.fetch(
      new Request(
        `https://relay.example.com/api/pair/status?pairId=${encodeURIComponent(ticket.pairId)}&deviceId=${encodeURIComponent(deviceId)}`,
        { headers: { "X-Equaxis-Claim-Secret": claim.claimSecret } }
      )
    );
    return stRes.json();
  };

  const nodeCred = await pairDevice("cloud-node-1", "node");
  const deskCred = await pairDevice("cloud-desk-1", "desktop");
  assert.match(nodeCred.deviceToken, /^eqdv_/);
  assert.match(deskCred.deviceToken, /^eqdv_/);
  assert.match(deskCred.approvalSecret, /^eqdv_/);

  // role=node 升级 /ws/client 必须 403 forbidden_node_role
  const nodeToClient = await doInst.fetch(
    new Request(`https://relay.example.com/ws/client?token=${encodeURIComponent(nodeCred.deviceToken)}`, {
      headers: { Upgrade: "websocket" }
    })
  );
  assert.equal(nodeToClient.status, 403);
  assert.equal((await nodeToClient.json()).error, "forbidden_node_role");

  // role=desktop 冒充其他 nodeId 必须 403
  const deskSpoof = await doInst.fetch(
    new Request(`https://relay.example.com/ws/node?nodeId=cloud-node-1&token=${encodeURIComponent(deskCred.deviceToken)}`, {
      headers: { Upgrade: "websocket" }
    })
  );
  assert.equal(deskSpoof.status, 403);

  // 辅助：调用 DO fetch 注册真实 tag 集合（Node 标准 Response 不允许 101，忽略 101 RangeError 即可拿到 acceptWebSocket 注册的 server WS）
  const attachViaUpgrade = async (urlPath) => {
    lastAcceptedPair = null;
    try {
      await doInst.fetch(new Request(`https://relay.example.com${urlPath}`, { headers: { Upgrade: "websocket" } }));
    } catch (err) {
      // catch-ok: Node Undici Response 拒绝 status 101，acceptWebSocket 已在构造 Response 前完成
      if (!(err instanceof RangeError)) throw err;
    }
    assert.ok(lastAcceptedPair?.server, `upgrade ${urlPath} should have called acceptWebSocket`);
    return lastAcceptedPair.server;
  };

  const nodeWs = await attachViaUpgrade(`/ws/node?nodeId=cloud-node-1&token=${encodeURIComponent(nodeCred.deviceToken)}`);
  const deskNodeWs = await attachViaUpgrade(`/ws/node?nodeId=cloud-desk-1&token=${encodeURIComponent(deskCred.deviceToken)}`);
  const deskClientWs = await attachViaUpgrade(`/ws/client?token=${encodeURIComponent(deskCred.deviceToken)}`);

  assert.ok(ctx.getTags(deskClientWs).includes("auth:desktop"));
  assert.ok(ctx.getTags(nodeWs).includes("auth:node"));

  // 4) 二次防御：node WS 发送客户端特权帧一律返回 forbidden_node_role
  for (const frame of [
    { type: "approve_action", cmdId: "cf-forbid-1", nodeId: "cloud-desk-1", sessionId: "s", approvalId: "a", decision: "approve" },
    { type: "client_cmd", cmdId: "cf-forbid-2", nodeId: "cloud-desk-1", action: "get_status", payload: {} },
    { type: "flush_offline_item", cmdId: "cf-forbid-3", id: "q1" },
    { type: "drop_offline_item", cmdId: "cf-forbid-4", id: "q1" }
  ]) {
    await doInst.webSocketMessage(nodeWs, JSON.stringify(frame));
    const reply = nodeWs.sent.find((m) => m.cmdId === frame.cmdId);
    assert.equal(reply?.ok, false, `${frame.cmdId} must fail on cloud DO`);
    assert.equal(reply?.error, "forbidden_node_role");
  }
  assert.equal(deskNodeWs.sent.some((m) => m.type === "cmd_dispatch"), false);

  // 5) node_snapshot 白名单清洗与 50 条上限写入 DO SQLite
  await doInst.webSocketMessage(
    deskNodeWs,
    JSON.stringify({
      type: "node_snapshot",
      extraLeak: "should-strip",
      sessions: Array.from({ length: 70 }, (_, i) => ({
        sessionId: `cs-${i}`,
        cwd: "/work",
        isRunning: i === 0,
        evilField: "drop"
      })),
      pendingApprovals: Array.from({ length: 70 }, (_, i) => ({
        id: `ca-${i}`,
        sessionId: `cs-${i}`,
        toolName: "bash",
        summary: "s".repeat(500),
        evilApproval: "drop"
      }))
    })
  );
  const storedSnapRow = db.prepare("SELECT snapshot_json FROM nodes WHERE node_id = ?").get("cloud-desk-1");
  const storedSnap = JSON.parse(storedSnapRow.snapshot_json);
  assert.equal("extraLeak" in storedSnap, false);
  assert.equal(storedSnap.sessions.length, 50);
  assert.equal("evilField" in storedSnap.sessions[0], false);
  assert.equal(storedSnap.pendingApprovals.length, 50);
  assert.equal(storedSnap.pendingApprovals[0].summary.length, 320);
  assert.equal("evilApproval" in storedSnap.pendingApprovals[0], false);

  // 6) approve_action 透传 cmdId + HMAC 验签 + 缺省防碰撞
  await doInst.webSocketMessage(
    deskClientWs,
    JSON.stringify({
      type: "approve_action",
      cmdId: "pa_cloud_exact_7",
      nodeId: "cloud-desk-1",
      sessionId: "cs-0",
      approvalId: "ca-0",
      decision: "approve"
    })
  );
  const cloudAppDispatch = deskNodeWs.sent.find(
    (m) => m.type === "cmd_dispatch" && m.cmdId === "pa_cloud_exact_7"
  );
  assert.ok(cloudAppDispatch, "cloud DO must preserve client approve_action cmdId");
  assert.equal(
    verifyApprovalAction(deskCred.approvalSecret, {
      nodeId: "cloud-desk-1",
      sessionId: "cs-0",
      approvalId: "ca-0",
      decision: "approve",
      exp: cloudAppDispatch.payload.exp,
      sig: cloudAppDispatch.payload.sig
    }).ok,
    true
  );

  // 7) 离线入队校验：未注册节点拒收；已注册离线节点满 50 条后第 51 条返回 offline_queue_full
  accepted.delete(deskNodeWs); // 模拟 cloud-desk-1 离线
  await doInst.webSocketMessage(
    deskClientWs,
    JSON.stringify({
      type: "client_cmd",
      cmdId: "cloud-ghost",
      nodeId: "ghost-node-99",
      action: "dispatch_task",
      payload: { prompt: "nope" }
    })
  );
  const ghostReply = deskClientWs.sent.find((m) => m.cmdId === "cloud-ghost");
  assert.equal(ghostReply?.ok, false);
  assert.match(String(ghostReply?.error ?? ""), /not registered/i);

  for (let i = 1; i <= 51; i += 1) {
    await doInst.webSocketMessage(
      deskClientWs,
      JSON.stringify({
        type: "client_cmd",
        cmdId: `cloud-oq-${i}`,
        nodeId: "cloud-desk-1",
        action: "dispatch_task",
        payload: { prompt: `msg ${i}` }
      })
    );
  }
  const cloudOk50 = deskClientWs.sent.find((m) => m.type === "cmd_result" && m.cmdId === "cloud-oq-50");
  const cloudReject51 = deskClientWs.sent.find((m) => m.type === "cmd_result" && m.cmdId === "cloud-oq-51");
  assert.equal(cloudOk50?.ok, true);
  assert.equal(cloudOk50?.queuedOffline, true);
  assert.equal(cloudReject51?.ok, false);
  assert.equal(cloudReject51?.error, "offline_queue_full");
  const oqCount = db.prepare("SELECT COUNT(*) AS cnt FROM offline_queue WHERE node_id = ?").get("cloud-desk-1").cnt;
  assert.equal(oqCount, 50);
});

test("Wave 2 回归：Cloud DO 定向 RTC、devices 鉴权、JSON 401、pair_pending 过滤、SQLite 限流持久化与离线队列跨节点隔离", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { build } = await import("esbuild");
  const { pathToFileURL } = await import("node:url");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cloud-do-w2-"));
  const outFile = path.join(tmpDir, "cloud-relay.mjs");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  await build({
    entryPoints: [path.join(repoRoot, "relay", "src", "index.ts")],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
    plugins: [
      {
        name: "mock-cloudflare-workers",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "cloudflare:workers",
            namespace: "cf-mock"
          }));
          b.onLoad({ filter: /.*/, namespace: "cf-mock" }, () => ({
            contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
            loader: "js"
          }));
        }
      }
    ]
  });

  const { FleetRelayDO } = await import(pathToFileURL(outFile).href);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const accepted = new Map();
  const makeFakeDoWs = () => {
    const ws = {
      sent: [],
      closed: null,
      send(raw) { ws.sent.push(JSON.parse(String(raw))); },
      close(code, reason) { ws.closed = { code, reason }; }
    };
    return ws;
  };
  const prevWebSocketPair = globalThis.WebSocketPair;
  let lastPair = null;
  globalThis.WebSocketPair = class FakeWebSocketPair {
    constructor() {
      const client = makeFakeDoWs();
      const server = makeFakeDoWs();
      lastPair = { client, server };
      return [client, server];
    }
  };
  t.after(() => {
    if (prevWebSocketPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = prevWebSocketPair;
  });

  const sql = {
    exec(query, ...params) {
      const trimmed = String(query).trim();
      if (params.length === 0 && /^(CREATE|PRAGMA|ALTER|BEGIN|COMMIT|ROLLBACK)/i.test(trimmed)) {
        db.exec(trimmed);
        return { toArray: () => [], one: () => undefined };
      }
      const stmt = db.prepare(trimmed);
      if (/^(SELECT|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      }
      stmt.run(...params);
      return { toArray: () => [], one: () => undefined };
    }
  };
  const createCtx = () => ({
    storage: { sql },
    blockConcurrencyWhile(fn) { return fn(); },
    acceptWebSocket(ws, tags = []) { accepted.set(ws, [...tags]); },
    getWebSockets(tag) {
      const out = [];
      for (const [ws, tags] of accepted.entries()) {
        if (!tag || tags.includes(tag)) out.push(ws);
      }
      return out;
    },
    getTags(ws) { return accepted.get(ws) ?? []; }
  });

  const masterToken = generateRelayToken();
  const env = { RELAY_TOKEN: masterToken };
  let doInst = new FleetRelayDO(createCtx(), env);

  // 1) HTTP 401 返回标准 JSON
  const res401 = await doInst.fetch(new Request("https://relay.example.com/api/devices"));
  assert.equal(res401.status, 401);
  assert.deepEqual(await res401.json(), { ok: false, error: "Unauthorized" });

  // 2) SQLite 限流跨 DO 重启持久化（重建 FleetRelayDO 实例共享同一 SQLite DB）
  for (let i = 1; i <= 4; i += 1) {
    const r = await doInst.fetch(new Request("https://relay.example.com/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
      body: JSON.stringify({ pairId: "pr_nope", deviceId: "brute-ip-dev", role: "client" })
    }));
    assert.equal(r.status, 404);
  }
  doInst = new FleetRelayDO(createCtx(), env);
  const locked5 = await doInst.fetch(new Request("https://relay.example.com/api/pair/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ pairId: "pr_nope", deviceId: "brute-ip-dev", role: "client" })
  }));
  assert.equal(locked5.status, 429);
  assert.equal((await locked5.json()).error, "pair_locked");

  const pairDevice = async (deviceId, role) => {
    const tkt = await (await doInst.fetch(new Request("https://relay.example.com/api/pair/create", {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: "{}"
    }))).json();
    const clm = await (await doInst.fetch(new Request("https://relay.example.com/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.1" },
      body: JSON.stringify({ pairCode: tkt.pairCode, deviceId, deviceName: deviceId, role, platform: "linux" })
    }))).json();
    await doInst.fetch(new Request("https://relay.example.com/api/pair/approve", {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pairId: tkt.pairId })
    }));
    return (await (await doInst.fetch(new Request(
      `https://relay.example.com/api/pair/status?pairId=${encodeURIComponent(tkt.pairId)}&deviceId=${encodeURIComponent(deviceId)}`,
      { headers: { "X-Equaxis-Claim-Secret": clm.claimSecret } }
    ))).json()).deviceToken;
  };

  const tokNode1 = await pairDevice("c-node-1", "node");
  const tokNode2 = await pairDevice("c-node-2", "node");
  const tokDesk = await pairDevice("c-desk-1", "desktop");
  const tokClient = await pairDevice("c-cli-1", "client");

  // 3) GET /api/devices 对 role=node 返回 403
  const devForbid = await doInst.fetch(new Request("https://relay.example.com/api/devices", {
    headers: { Authorization: `Bearer ${tokNode1}` }
  }));
  assert.equal(devForbid.status, 403);
  assert.deepEqual(await devForbid.json(), { ok: false, error: "forbidden_node_role" });

  const attachViaUpgrade = async (urlPath) => {
    lastPair = null;
    try {
      await doInst.fetch(new Request(`https://relay.example.com${urlPath}`, { headers: { Upgrade: "websocket" } }));
    } catch (err) {
      // catch-ok: Node Undici Response 拒绝 status 101，acceptWebSocket 已在构造 Response 前完成
      if (!(err instanceof RangeError)) throw err;
    }
    assert.ok(lastPair?.server, `upgrade ${urlPath} should have called acceptWebSocket`);
    return lastPair.server;
  };
  const n1Ws = await attachViaUpgrade(`/ws/node?nodeId=c-node-1&token=${encodeURIComponent(tokNode1)}`);
  const n2Ws = await attachViaUpgrade(`/ws/node?nodeId=c-node-2&token=${encodeURIComponent(tokNode2)}`);
  const dNodeWs = await attachViaUpgrade(`/ws/node?nodeId=c-desk-1&token=${encodeURIComponent(tokDesk)}`);
  const cliWs = await attachViaUpgrade(`/ws/client?token=${encodeURIComponent(tokClient)}`);

  // 4) WS list_devices 对 role=node 返回 forbidden_node_role
  await doInst.webSocketMessage(n1Ws, JSON.stringify({ type: "list_devices", cmdId: "c-ld-1" }));
  assert.equal(n1Ws.sent.find((m) => m.cmdId === "c-ld-1")?.error, "forbidden_node_role");

  // 5) pair_pending 过滤掉 auth:node
  const pTkt = await (await doInst.fetch(new Request("https://relay.example.com/api/pair/create", {
    method: "POST",
    headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
    body: "{}"
  }))).json();
  await doInst.fetch(new Request("https://relay.example.com/api/pair/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.2" },
    body: JSON.stringify({ pairCode: pTkt.pairCode, deviceId: "new-cli", role: "client" })
  }));
  assert.equal(dNodeWs.sent.some((m) => m.type === "pair_pending"), true);
  assert.equal(n1Ws.sent.some((m) => m.type === "pair_pending"), false);

  // 6) 定向 RTC 信令
  const exp = Date.now() + 30_000;
  await doInst.webSocketMessage(n1Ws, JSON.stringify({ type: "rtc_signal", connGen: "co-1", targetDeviceId: "c-cli-1", signalType: "offer", expiresAt: exp }));
  await doInst.webSocketMessage(n1Ws, JSON.stringify({ type: "rtc_signal", connGen: "co-2", targetDeviceId: "c-node-2", signalType: "answer", expiresAt: exp }));
  await doInst.webSocketMessage(cliWs, JSON.stringify({ type: "rtc_signal", connGen: "co-3", targetDeviceId: "c-node-1", signalType: "answer", expiresAt: exp }));
  assert.equal(n1Ws.sent.find((m) => m.connGen === "co-1")?.reason, "forbidden_node_role");
  assert.equal(n1Ws.sent.find((m) => m.connGen === "co-2")?.reason, "forbidden_node_role");
  assert.equal(cliWs.sent.find((m) => m.connGen === "co-3")?.reason, "forbidden_node_role");

  // 7) 离线队列按 nodeId 隔离与跨节点 cmdId 冲突拒收
  accepted.delete(n1Ws);
  await doInst.webSocketMessage(cliWs, JSON.stringify({ type: "client_cmd", cmdId: "c-shared-1", nodeId: "c-node-1", action: "dispatch_task", payload: { prompt: "x" } }));
  assert.equal(cliWs.sent.find((m) => m.cmdId === "c-shared-1" && m.type === "cmd_result")?.queuedOffline, true);

  await doInst.webSocketMessage(n2Ws, JSON.stringify({ type: "cmd_result", cmdId: "c-shared-1", action: "dispatch_task", ok: true }));
  assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM offline_queue WHERE id = 'c-shared-1' AND node_id = 'c-node-1'").get().cnt, 1);

  accepted.delete(n2Ws);
  const sentBeforeConflict = cliWs.sent.length;
  await doInst.webSocketMessage(cliWs, JSON.stringify({ type: "client_cmd", cmdId: "c-shared-1", nodeId: "c-node-2", action: "dispatch_task", payload: { prompt: "y" } }));
  const cConflict = cliWs.sent.slice(sentBeforeConflict).find((m) => m.cmdId === "c-shared-1" && m.nodeId === "c-node-2" && m.type === "cmd_result");
  assert.equal(cConflict?.ok, false);
  assert.equal(cConflict?.error, "cmd_id_conflict");
});

test("Wave 2 回归：PaFleetManager 断连清空 streamRingBuffer；PaRtcBridge 超 200 KiB 回退 WSS", async (t) => {
  const { PaFleetManager, PaRtcBridge } = await loadMainModule("pa-fleet-manager");

  // 1) PaRtcBridge 超 200 KiB 回退 WSS，broadcastStreamFrame 跳过超限帧
  const bridge = new PaRtcBridge();
  const rtcEvents = [];
  const wssFrames = [];
  bridge.handleIncomingSignal(
    { connGen: "g-big", fromDeviceId: "peer-big", signalType: "offer", payload: {}, expiresAt: Date.now() + 20_000 },
    true,
    (e) => rtcEvents.push(e),
    { relayEpoch: 1, nodeId: "n-big" }
  );
  await bridge.handleInboundDataFrame(
    { connGen: "g-big", peerDeviceId: "peer-big", frame: { type: "rtc_state", state: "open" } },
    () => ({}),
    (e) => rtcEvents.push(e),
    { relayEpoch: 1, nodeId: "n-big" }
  );
  bridge.broadcastStreamFrame(
    { type: "node_events", nodeId: "n-big", events: [{ type: "text_delta", delta: "a".repeat(205 * 1024) }] },
    (e) => rtcEvents.push(e),
    { relayEpoch: 1, nodeId: "n-big" }
  );
  assert.equal(rtcEvents.filter((e) => e.type === "rtc_outbound_frame").length, 0);

  const bigContent = "B".repeat(210 * 1024);
  await bridge.handleInboundDataFrame(
    { connGen: "g-big", peerDeviceId: "peer-big", frame: { type: "client_cmd", cmdId: "big-read", action: "get_models", payload: {} } },
    (sendFrame) => ({
      activeNodeId: "n-big",
      activeToken: "",
      activeApprovalSecret: "",
      knownSessionIds: new Set(),
      loadProtocolModule: async () => ({}),
      sendNodeFrame: sendFrame,
      emitEvent: () => {},
      pushSnapshotNow: async () => {},
      host: {
        defaultCwd: "/work",
        modelsList: async () => [{ provider: "test", id: "big", name: bigContent, configured: true }]
      }
    }),
    (e) => rtcEvents.push(e),
    { relayEpoch: 1, nodeId: "n-big" },
    (f) => { wssFrames.push(f); return true; }
  );
  assert.equal(rtcEvents.filter((e) => e.type === "rtc_outbound_frame").length, 0, "oversized frame must not go over RTC");
  assert.equal(wssFrames.length, 1, "oversized frame must fall back to WSS");
  assert.equal(wssFrames[0].cmdId, "big-read");

  // 2) PaFleetManager 节点意外断连 (1006) 后清空 streamRingBuffer，重连 resume_session 返回 snapshotRequired=true
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-fleet-disc-"));
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const sockets = [];
  const harness = makeStep2WsHarness({
    workDir,
    paHomeDir: tmpDir,
    piAgentHomeDir: tmpDir,
    sockets
  });
  const manager = new PaFleetManager({
    repoRoot,
    host: harness.host,
    paHomeDir: tmpDir,
    piAgentHomeDir: tmpDir,
    coalesceMs: 10,
    snapshotIntervalMs: 60_000,
    wsFactory: (url) => new harness.FakeStep2Ws(url)
  });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const connPromise = manager.connectNode({
    relayUrl: "http://127.0.0.1:30199",
    token: "tok-disc-ring",
    nodeName: "disc-node"
  });
  await waitFor(() => sockets.length > 0, 1000, "node socket");
  const ws1 = sockets[0];
  ws1.emitOpen();
  await connPromise;

  harness.getAgentListener()?.({ type: "text_delta", sessionId: "s-disc", delta: "before-drop" });
  await waitFor(() => ws1.sent.some((f) => f.type === "node_events"), 1000);
  const streamId1 = ws1.sent.find((f) => f.type === "node_events").events[0].streamId;

  ws1.emitClose(1006, "Abnormal drop");
  await waitFor(() => sockets.length > 1, 2000, "reconnect socket");
  const ws2 = sockets[1];
  ws2.emitOpen();
  await waitFor(() => ws2.sent.some((f) => f.type === "node_hello"), 1000);
  ws2.emitJson({ type: "cmd_dispatch", cmdId: "res-after-drop", action: "resume_session", payload: { sessionId: "s-disc", streamId: streamId1, lastSeq: 0 } });
  await waitFor(() => ws2.sent.some((f) => f.type === "cmd_result" && f.cmdId === "res-after-drop"), 1000);
  const resAfterDrop = ws2.sent.find((f) => f.type === "cmd_result" && f.cmdId === "res-after-drop");
  assert.equal(resAfterDrop.data.snapshotRequired, true);
  assert.deepEqual(resAfterDrop.data.events, []);
});

test("PA Relay 安全与回退闭环：真实 Relay 下 WebRTC 超 200 KiB 回退 WSS 单播路由 + Cloud DO 对称性回归", async (t) => {
  // Part A: 真实 startLocalPaRelay + 真实多客户端 WS + PaFleetManager/PaRtcBridge 超 200 KiB WSS 回退单播验证
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-rtc-fallback-e2e-"));
  const workDir = path.join(tmpDir, "work");
  const paHome = path.join(tmpDir, "home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paHome, { recursive: true });

  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");

  const pairLocalDevice = async (deviceId, role) => {
    const tkt = await (
      await fetch(`${relay.baseUrl}/api/pair/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
        body: "{}"
      })
    ).json();
    const clm = await (
      await fetch(`${relay.baseUrl}/api/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairCode: tkt.pairCode, deviceId, deviceName: deviceId, role, platform: "win32" })
      })
    ).json();
    await fetch(`${relay.baseUrl}/api/pair/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${masterToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pairId: tkt.pairId })
    });
    const st = await (
      await fetch(
        `${relay.baseUrl}/api/pair/status?pairId=${encodeURIComponent(tkt.pairId)}&deviceId=${encodeURIComponent(deviceId)}`,
        { headers: { "X-Equaxis-Claim-Secret": clm.claimSecret } }
      )
    ).json();
    return st;
  };

  const deskPair = await pairLocalDevice("rtc-desk-1", "desktop");
  const cliAPair = await pairLocalDevice("rtc-cli-a", "client");
  const cliBPair = await pairLocalDevice("rtc-cli-b", "client");
  const bigName = "X".repeat(215 * 1024);

  const mgr = new PaFleetManager({
    repoRoot,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    snapshotIntervalMs: 60_000,
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir: paHome,
      piAgentHomeDir: paHome,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () => [],
      sessionsRead: async () => { throw new Error("not found"); },
      sessionsReadRange: async () => ({ sessionId: "", sessionPath: "", totalMessages: 0, startIndex: 0, endIndex: 0, hasMoreBefore: false, messages: [] }),
      sessionsCreate: async () => ({ session: { id: "s1", cwd: workDir, path: path.join(paHome, "s1.jsonl"), name: "s1", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messageCount: 0, permissionMode: "default" }, messages: [] }),
      agentSend: async () => ({ accepted: true }),
      agentAbort: async () => {},
      agentSetModel: async () => {},
      agentSetThinkingLevel: async () => {},
      setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
      modelsList: async () => [{ provider: "test", id: "big-model", name: bigName, configured: true }],
      approvalsList: async () => [],
      approvalsResolve: async () => ({ ok: true }),
      backgroundTasksSnapshot: async () => ({ managedByHub: false, sessions: [], pendingApprovals: [], pendingApprovalCount: 0, totalRunning: 0, totalPendingApprovals: 0, latestCursor: 0, updatedAt: new Date().toISOString() }),
      onAgentEvent: () => () => {}
    }
  });

  const wsBase = relay.baseUrl.replace("http://", "ws://");
  const openClient = async (token) => {
    const ws = new WebSocket(`${wsBase}/ws/client?token=${encodeURIComponent(token)}`);
    const msgs = [];
    ws.addEventListener("message", (e) => msgs.push(JSON.parse(String(e.data))));
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return { ws, msgs };
  };
  const clientA = await openClient(cliAPair.deviceToken);
  const clientB = await openClient(cliBPair.deviceToken);
  const mgrEvents = [];
  mgr.onEvent((ev) => mgrEvents.push(ev));

  t.after(async () => {
    for (const c of [clientA, clientB]) {
      try { c.ws.close(); } catch { /* catch-ok: 测试清理 */ }
    }
    await mgr.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await mgr.updateConfig({
    relayUrl: relay.baseUrl,
    token: deskPair.deviceToken,
    approvalSecret: deskPair.approvalSecret,
    deviceId: deskPair.deviceId,
    nodeId: deskPair.deviceId,
    nodeName: "RTC Desk",
    autoConnectNode: true,
    autoConnectClient: false,
    rtcDirectEnabled: true,
    reconnect: true
  });
  await waitFor(async () => (await mgr.getState()).localStatus.nodeConnected, 4000, "desk node connected");

  // clientA 通过真实 Relay 发送 RTC offer 给 rtc-desk-1
  clientA.ws.send(JSON.stringify({
    type: "rtc_signal",
    connGen: "e2e-fb-gen-1",
    targetDeviceId: "rtc-desk-1",
    signalType: "offer",
    payload: { sdp: "v=0" },
    expiresAt: Date.now() + 30_000
  }));
  await waitFor(() => mgrEvents.some((e) => e.type === "rtc_signal" && e.signal?.connGen === "e2e-fb-gen-1"), 3000, "rtc offer arrived");

  await mgr.rtcInboundFrame({
    connGen: "e2e-fb-gen-1",
    peerDeviceId: "rtc-cli-a",
    frame: { type: "rtc_state", state: "open" }
  });
  const res = await mgr.rtcInboundFrame({
    connGen: "e2e-fb-gen-1",
    peerDeviceId: "rtc-cli-a",
    frame: { type: "client_cmd", cmdId: "big-fb-cmd-1", action: "get_models", payload: {} }
  });
  assert.equal(res.ok, true);

  // clientA 必须通过真实 WSS 收到 >200 KiB 回退响应，且旁观者 clientB 不得收到
  const gotA = await waitFor(
    () => clientA.msgs.find((m) => m.type === "cmd_result" && m.cmdId === "big-fb-cmd-1") ?? null,
    3000,
    "clientA receives >200 KiB WSS fallback result"
  );
  assert.equal(gotA.ok, true);
  assert.equal(gotA.data?.models?.[0]?.name?.length, bigName.length);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    clientB.msgs.some((m) => m.type === "cmd_result" && m.cmdId === "big-fb-cmd-1"),
    false,
    "bystander clientB must not receive unicast WSS fallback"
  );

  // Part B: Cloud DO (relay/src/index.ts + pairing.ts) 对称回归：已批准票据过期/吊销清理、同节点载荷冲突与 requestDeviceId 单播路由
  const { DatabaseSync } = await import("node:sqlite");
  const { pathToFileURL } = await import("node:url");
  const { build } = await import("esbuild");
  const doTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-do-p2-"));
  const outFile = path.join(doTmpDir, "relay-do-p2.mjs");
  t.after(() => fs.rmSync(doTmpDir, { recursive: true, force: true }));

  await build({
    entryPoints: [path.join(repoRoot, "relay", "src", "index.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: outFile,
    plugins: [
      {
        name: "stub-cf-workers-p2",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "cloudflare:workers",
            namespace: "stub-cf-p2"
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "stub-cf-p2" }, () => ({
            contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
            loader: "js"
          }));
        }
      }
    ]
  });

  const { FleetRelayDO } = await import(pathToFileURL(outFile).href);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const accepted = new Map();
  const makeFakeDoWs = () => {
    const ws = {
      sent: [],
      closed: null,
      send(raw) { ws.sent.push(JSON.parse(String(raw))); },
      close(code, reason) { ws.closed = { code, reason }; }
    };
    return ws;
  };
  const prevWebSocketPair = globalThis.WebSocketPair;
  let lastPair = null;
  globalThis.WebSocketPair = class FakeWebSocketPair {
    constructor() {
      const client = makeFakeDoWs();
      const server = makeFakeDoWs();
      lastPair = { client, server };
      return [client, server];
    }
  };
  t.after(() => {
    if (prevWebSocketPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = prevWebSocketPair;
  });

  const sql = {
    exec(query, ...params) {
      const trimmed = String(query).trim();
      if (params.length === 0 && /^(CREATE|PRAGMA|ALTER|BEGIN|COMMIT|ROLLBACK)/i.test(trimmed)) {
        db.exec(trimmed);
        return { toArray: () => [], one: () => undefined };
      }
      const stmt = db.prepare(trimmed);
      if (/^(SELECT|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      }
      stmt.run(...params);
      return { toArray: () => [], one: () => undefined };
    }
  };
  const doCtx = {
    storage: { sql },
    blockConcurrencyWhile(fn) { return fn(); },
    acceptWebSocket(ws, tags = []) { accepted.set(ws, [...tags]); },
    getWebSockets(tag) {
      const out = [];
      for (const [ws, tags] of accepted.entries()) {
        if (!tag || tags.includes(tag)) out.push(ws);
      }
      return out;
    },
    getTags(ws) { return accepted.get(ws) ?? []; }
  };

  const doMaster = generateRelayToken();
  const doInst = new FleetRelayDO(doCtx, { RELAY_TOKEN: doMaster });

  const doCreateClaimApprove = async (deviceId, role) => {
    const tkt = await (await doInst.fetch(new Request("https://relay.example.com/api/pair/create", {
      method: "POST",
      headers: { Authorization: `Bearer ${doMaster}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttlMs: 30_000 })
    }))).json();
    const clm = await (await doInst.fetch(new Request("https://relay.example.com/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.9" },
      body: JSON.stringify({ pairCode: tkt.pairCode, deviceId, deviceName: deviceId, role, platform: "linux" })
    }))).json();
    await doInst.fetch(new Request("https://relay.example.com/api/pair/approve", {
      method: "POST",
      headers: { Authorization: `Bearer ${doMaster}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pairId: tkt.pairId })
    }));
    return { pairId: tkt.pairId, claimSecret: clm.claimSecret };
  };

  // B1) Cloud DO 已批准票据超时后过期且清空 pending_device_token / pending_approval_secret
  const doExp = await doCreateClaimApprove("do-exp-node", "node");
  const realNow = Date.now();
  const nowMock = t.mock.method(Date, "now", () => realNow + 120_000);
  const doExpSt = await (await doInst.fetch(new Request(
    `https://relay.example.com/api/pair/status?pairId=${encodeURIComponent(doExp.pairId)}&deviceId=do-exp-node`,
    { headers: { "X-Equaxis-Claim-Secret": doExp.claimSecret } }
  ))).json();
  nowMock.mock.restore();
  assert.equal(doExpSt.status, "expired");
  assert.equal(doExpSt.deviceToken, undefined);
  assert.equal(doExpSt.approvalSecret, undefined);
  const expRow = db.prepare("SELECT pending_device_token, pending_approval_secret FROM pairings WHERE pair_id = ?").get(doExp.pairId);
  assert.equal(expRow.pending_device_token, null);
  assert.equal(expRow.pending_approval_secret, null);

  // B2) Cloud DO 消费前吊销设备，立刻擦除票据暂存凭据并拒发
  const doRev = await doCreateClaimApprove("do-rev-node", "node");
  await doInst.fetch(new Request("https://relay.example.com/api/devices/revoke", {
    method: "POST",
    headers: { Authorization: `Bearer ${doMaster}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "do-rev-node" })
  }));
  const doRevSt = await (await doInst.fetch(new Request(
    `https://relay.example.com/api/pair/status?pairId=${encodeURIComponent(doRev.pairId)}&deviceId=do-rev-node`,
    { headers: { "X-Equaxis-Claim-Secret": doRev.claimSecret } }
  ))).json();
  assert.equal(doRevSt.deviceToken, undefined);
  assert.equal(doRevSt.approvalSecret, undefined);
  assert.notEqual(doRevSt.status, "approved");

  // B3) Cloud DO 同节点离线队列载荷冲突拒收 + requestDeviceId WSS 回退单播路由
  const doPairConsume = async (deviceId, role) => {
    const info = await doCreateClaimApprove(deviceId, role);
    return (await (await doInst.fetch(new Request(
      `https://relay.example.com/api/pair/status?pairId=${encodeURIComponent(info.pairId)}&deviceId=${encodeURIComponent(deviceId)}`,
      { headers: { "X-Equaxis-Claim-Secret": info.claimSecret } }
    ))).json()).deviceToken;
  };
  const doNodeTok = await doPairConsume("do-node-1", "node");
  const doCliATok = await doPairConsume("do-cli-a", "client");
  const doCliBTok = await doPairConsume("do-cli-b", "client");

  const attachDo = async (urlPath) => {
    lastPair = null;
    try {
      await doInst.fetch(new Request(`https://relay.example.com${urlPath}`, { headers: { Upgrade: "websocket" } }));
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
    }
    return lastPair.server;
  };
  const doNodeWs = await attachDo(`/ws/node?nodeId=do-node-1&token=${encodeURIComponent(doNodeTok)}`);
  const doCliAWs = await attachDo(`/ws/client?token=${encodeURIComponent(doCliATok)}`);
  const doCliBWs = await attachDo(`/ws/client?token=${encodeURIComponent(doCliBTok)}`);

  // 节点发带 requestDeviceId 的大帧回退结果，仅路由给 do-cli-a，不泄露给 do-cli-b
  const beforeA = doCliAWs.sent.length;
  const beforeB = doCliBWs.sent.length;
  await doInst.webSocketMessage(doNodeWs, JSON.stringify({
    type: "cmd_result",
    cmdId: "do-fb-1",
    action: "get_models",
    requestDeviceId: "do-cli-a",
    ok: true,
    data: { marker: "only-a" }
  }));
  assert.equal(doCliAWs.sent.slice(beforeA).some((m) => m.cmdId === "do-fb-1" && m.data?.marker === "only-a"), true);
  assert.equal(doCliBWs.sent.slice(beforeB).some((m) => m.cmdId === "do-fb-1"), false);

  // 同节点离线队列载荷冲突拒收
  accepted.delete(doNodeWs);
  await doInst.webSocketMessage(doCliAWs, JSON.stringify({
    type: "client_cmd",
    cmdId: "do-oq-1",
    nodeId: "do-node-1",
    action: "dispatch_task",
    payload: { prompt: "DO Task A", cwd: "/a" }
  }));
  const beforeDoDup = doCliAWs.sent.length;
  await doInst.webSocketMessage(doCliAWs, JSON.stringify({
    type: "client_cmd",
    cmdId: "do-oq-1",
    nodeId: "do-node-1",
    action: "dispatch_task",
    payload: { cwd: "/a", prompt: "DO Task A" }
  }));
  assert.equal(doCliAWs.sent.slice(beforeDoDup).find((m) => m.type === "cmd_result" && m.cmdId === "do-oq-1")?.ok, true);

  const beforeDoConflict = doCliAWs.sent.length;
  await doInst.webSocketMessage(doCliAWs, JSON.stringify({
    type: "client_cmd",
    cmdId: "do-oq-1",
    nodeId: "do-node-1",
    action: "dispatch_task",
    payload: { prompt: "DO Task B CONFLICT", cwd: "/a" }
  }));
  const doConflictMsg = doCliAWs.sent.slice(beforeDoConflict).find((m) => m.type === "cmd_result" && m.cmdId === "do-oq-1");
  assert.equal(doConflictMsg?.ok, false);
  assert.equal(doConflictMsg?.error, "cmd_id_conflict");
  assert.equal(doCliAWs.sent.slice(beforeDoConflict).some((m) => m.type === "dispatch_ack" && m.cmdId === "do-oq-1"), false);
});

test("DesktopPrewarmManager Redline #18 与隔离环境：拒绝预热 zen/bypass、自动补温锁定 default 且指纹跟随隔离 paHomeDir", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-prewarm-r18-"));
  const workDir = path.join(tmpDir, "work");
  const paHome = path.join(tmpDir, "isolated-pa-home");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(paHome, ".equaxis"), { recursive: true });
  fs.writeFileSync(path.join(paHome, ".equaxis", "config.json"), JSON.stringify({ profile: "v1" }), "utf8");

  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const { PaFleetManager } = await loadMainModule("pa-fleet-manager");

  let seq = 0;
  const createdModes = [];
  const createdSessions = [];

  const mgr = new PaFleetManager({
    repoRoot,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    snapshotIntervalMs: 60_000,
    host: {
      defaultCwd: workDir,
      repoRoot,
      paHomeDir: paHome,
      piAgentHomeDir: paHome,
      assertAuthorizedWorkspace: (cwd) => path.resolve(cwd || workDir),
      getAuthorizedWorkspaceRoots: () => [workDir],
      projectsList: async () => [{ id: "p1", name: "work", path: workDir, exists: true }],
      sessionsList: async () => [],
      sessionsListAll: async () => [],
      sessionsRead: async () => { throw new Error("not found"); },
      sessionsReadRange: async () => ({ sessionId: "", sessionPath: "", totalMessages: 0, startIndex: 0, endIndex: 0, hasMoreBefore: false, messages: [] }),
      sessionsCreate: async ({ cwd, permissionMode }) => {
        seq += 1;
        const id = `r18-s-${seq}`;
        createdModes.push(permissionMode ?? "default");
        const session = {
          id,
          cwd,
          path: path.join(paHome, `${id}.jsonl`),
          name: `Session ${seq}`,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messageCount: 0,
          permissionMode: permissionMode ?? "default"
        };
        createdSessions.push(session);
        return { session, messages: [] };
      },
      agentSend: async () => ({ accepted: true }),
      agentAbort: async () => {},
      agentSetModel: async () => {},
      agentSetThinkingLevel: async () => {},
      setPermissionMode: async ({ mode }) => ({ ok: true, mode, requestedMode: mode }),
      modelsList: async () => [],
      approvalsList: async () => [],
      approvalsResolve: async () => ({ ok: true }),
      backgroundTasksSnapshot: async () => ({ managedByHub: false, sessions: [], pendingApprovals: [], pendingApprovalCount: 0, totalRunning: 0, totalPendingApprovals: 0, latestCursor: 0, updatedAt: new Date().toISOString() }),
      onAgentEvent: () => () => {}
    }
  });

  const clientWs = new WebSocket(`${relay.baseUrl.replace("http://", "ws://")}/ws/client?token=${encodeURIComponent(masterToken)}`);
  const clientMsgs = [];
  clientWs.addEventListener("message", (evt) => clientMsgs.push(JSON.parse(String(evt.data))));
  await new Promise((resolve, reject) => {
    clientWs.addEventListener("open", resolve, { once: true });
    clientWs.addEventListener("error", reject, { once: true });
  });

  t.after(async () => {
    try { clientWs.close(); } catch { /* catch-ok: 测试清理 */ }
    await mgr.dispose();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await mgr.updateConfig({
    relayUrl: relay.baseUrl,
    token: masterToken,
    nodeId: "r18-warm-pc",
    nodeName: "R18 Warm PC",
    autoConnectNode: true,
    autoConnectClient: true,
    reconnect: true
  });
  await waitFor(async () => {
    const st = await mgr.getState();
    return st.localStatus.nodeConnected && st.localStatus.clientConnected && st.fleet.nodes.some((n) => n.nodeId === "r18-warm-pc" && n.online);
  }, 4000, "r18 node ready");

  const sendPrewarm = async (cmdId, permissionMode) => {
    clientWs.send(JSON.stringify({
      type: "client_cmd",
      cmdId,
      nodeId: "r18-warm-pc",
      action: "prewarm",
      payload: { cwd: workDir, ...(permissionMode ? { permissionMode } : {}) }
    }));
    return await waitFor(() => clientMsgs.find((m) => m.type === "cmd_result" && m.cmdId === cmdId) ?? null, 3000, cmdId);
  };

  // 1) Redline #18: 严禁预热 zen 与 bypass 宽松模式
  const zenRes = await sendPrewarm("pw-zen", "zen");
  assert.equal(zenRes.ok, false, "prewarm must reject zen mode");
  const bypassRes = await sendPrewarm("pw-bypass", "bypass");
  assert.equal(bypassRes.ok, false, "prewarm must reject bypass mode");
  assert.equal(createdSessions.length, 0, "rejected zen/bypass prewarm must not spawn sessions");

  // 2) 非 default 模式 (acceptEdits) 认领后，后台自动补温必须强制回落为安全 default 模式
  const aeRes = await sendPrewarm("pw-ae", "acceptEdits");
  assert.equal(aeRes.ok, true);
  assert.equal(createdModes[0], "acceptEdits");

  const dispAe = await mgr.remoteDispatch({
    nodeId: "r18-warm-pc",
    prompt: "claim acceptEdits warm slot",
    cwd: workDir,
    permissionMode: "acceptEdits"
  });
  assert.equal(dispAe.warmHit, true);

  await waitFor(() => createdModes.length >= 2, 2000, "background refill session created");
  assert.equal(createdModes[1], "default", "background refill must always use safe default permissionMode");

  // 3) 变更隔离目录 paHome/.equaxis/config.json 后，扩展指纹必须随之变化，自动失效旧槽位 (warmHit === false)
  fs.writeFileSync(path.join(paHome, ".equaxis", "config.json"), JSON.stringify({ profile: "v2-changed" }), "utf8");
  const dispAfterCfgChange = await mgr.remoteDispatch({
    nodeId: "r18-warm-pc",
    prompt: "must miss stale warm slot after isolated config change",
    cwd: workDir,
    permissionMode: "default"
  });
  assert.equal(dispAfterCfgChange.warmHit, false, "isolated paHomeDir config.json change must invalidate prewarm fingerprint");

  // 4) 兄弟审计：PaFleetManager 脱敏器在深度 > 8 与循环引用对象下不得 fail-open 泄漏密钥或崩溃
  const deepLeakSecret = "sk-ant-api03-deepsecret1234567890abcdefghijklmnop";
  const circ = { label: `outer-${deepLeakSecret}` };
  circ.self = circ;
  const deepPayload = { l1: { l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: { l10: deepLeakSecret, circ } } } } } } } } } };
  const deepHarnessSockets = [];
  const deepHarness = makeStep2WsHarness({
    workDir,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    sockets: deepHarnessSockets
  });
  const deepMgr = new PaFleetManager({
    repoRoot,
    host: deepHarness.host,
    paHomeDir: paHome,
    piAgentHomeDir: paHome,
    coalesceMs: 10,
    snapshotIntervalMs: 60_000,
    wsFactory: (url) => new deepHarness.FakeStep2Ws(url)
  });
  t.after(() => deepMgr.dispose());
  const deepConnP = deepMgr.connectNode({
    relayUrl: "http://127.0.0.1:30198",
    token: "eqdv_deep_tok_12345",
    nodeName: "deep-node"
  });
  await waitFor(() => deepHarnessSockets.length > 0, 1000, "deep socket");
  deepHarnessSockets[0].emitOpen();
  await deepConnP;
  deepHarness.getAgentListener()?.({
    type: "tool_end",
    sessionId: "s-deep",
    toolCallId: "tc-deep",
    result: deepPayload,
    extraCircular: circ
  });
  await waitFor(() => deepHarnessSockets[0].sent.some((f) => f.type === "node_events"), 1500, "deep node_events");
  const serializedDeep = JSON.stringify(deepHarnessSockets[0].sent);
  assert.equal(serializedDeep.includes(deepLeakSecret), false, "scrubValueSecrets must not fail-open past depth 8 or crash on circular refs");
});
