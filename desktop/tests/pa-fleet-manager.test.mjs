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
