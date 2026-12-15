import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const storeLib = await loadMainModule("desktop-runtime/pending-queues");
const bundle = await build({
  stdin: {
    contents: `export { createStore } from "zustand/vanilla";
      export { createPromptQueueActions } from "./src/renderer/store/slices/session-queue-actions";
      export { installWindowQueueRecovery } from "./src/renderer/store/window-queue-recovery";`,
    resolveDir: desktopRoot
  },
  tsconfig: path.join(desktopRoot, "tsconfig.json"), bundle: true, platform: "node", format: "esm", write: false
});
const { createStore, createPromptQueueActions, installWindowQueueRecovery } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pending-"));
  const state = path.join(root, ".equaxis");
  const settings = path.join(state, "desktop-settings.json");
  fs.mkdirSync(path.join(state, "agent", "sessions"), { recursive: true });
  const file = storeLib.pendingQueueFile(settings);
  const owner = { id: "s1", cwd: root, path: path.join(root, "s1.jsonl") };
  const snapshot = (text = "next", id = "s1") => ({ ...owner, id,
    items: [{ id: "item-" + id, sessionId: id, text, createdAt: Date.now() }] });
  const save = (row, expectedRevision = null) =>
    storeLib.savePendingQueue(settings, { id: row.id, snapshot: row, expectedRevision });
  const runtime = new DesktopRuntime({
    repoRoot, defaultCwd: root, piAgentHomeDir: root, settingsFile: settings,
    uiStateFile: path.join(state, "ui.json"), projectsFile: path.join(state, "projects.json"),
    scratchSessionsDir: path.join(state, "scratch"), autoStartCompanionWorker: false, autoStartScheduleRunner: false
  });
  const enable = value => runtime.settingsUpdate({ patch: { code: { recoverTextQueueOnReload: value } } });
  const previousWindow = globalThis.window;
  globalThis.window = { equaxis: runtime };
  const cleanups = [];
  t.after(async () => {
    cleanups.forEach(stop => stop());
    globalThis.window = previousWindow;
    await runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  function openWindow(session, sendPrompt = () => assert.fail("unexpected send")) {
    const store = createStore((set, get) => ({
      bootstrap: {}, queueRecoveryEnabled: true, sessions: [session], activeSessionId: session.id,
      queueHolds: {}, queuedPromptsBySession: {}, queueRecoveryStatus: {},
      approvals: [], streamingSessionIds: [], sendPrompt,
      ...createPromptQueueActions(set, get, new Set(), new Set())
    }));
    cleanups.push(installWindowQueueRecovery(store, () => runtime));
    return store;
  }
  return { root, file, settings, enable, owner, save, snapshot, runtime, openWindow };
}

const settled = () => new Promise(resolve => setImmediate(resolve));

test("queue storage is opt-in, expires rows and never stores attachments or recognizable credentials", async t => {
  const { file, enable, save, snapshot, runtime } = fixture(t);
  assert.throws(() => save(snapshot()), /disabled/);
  assert.equal(fs.existsSync(file), false);
  await enable(true);
  const row = snapshot();
  for (const invalid of [
    snapshot("Authorization: Bearer " + "x".repeat(48)),
    { ...row, items: [{ ...row.items[0], images: [{}] }] },
    { ...row, items: [{ ...row.items[0], promptPrefix: "other" }] },
    { ...row, items: [{ ...row.items[0], sessionId: "other" }] }
  ]) assert.equal(save(invalid).skipped, true);
  assert.equal(fs.existsSync(file), false);
  save(row);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(Math.abs(data.rows[0].expiresAt - Date.now() - 86_400_000) < 5000);
  data.rows[0].expiresAt = Date.now() - 1;
  fs.writeFileSync(file, JSON.stringify(data));
  assert.deepEqual(await runtime.invokeRpc("sessionPendingQueuesGet"), []);
  assert.equal(fs.existsSync(file), false);
  save(row);
  await enable(false);
  assert.equal(fs.existsSync(file), false);
  await enable(true);
  assert.deepEqual(await runtime.sessionPendingQueuesGet(), []);
});

test("stale writers cannot bring back a consumed item or overwrite an unrelated queue", async t => {
  const { runtime, snapshot, save, enable } = fixture(t);
  await enable(true);
  const row = snapshot();
  const first = save(row);
  save(snapshot("other", "s2"));
  await runtime.invokeRpc("sessionPendingQueuesSave", { id: "s1", snapshot: null, expectedRevision: first.revision });
  assert.throws(() => save(row, first.revision), /another window/);
  assert.deepEqual((await runtime.sessionPendingQueuesGet()).map(r => r.snapshot.id), ["s2"]);
});

test("cold recovery waits for exact ownership, pauses and confirms removal before dispatch", async t => {
  const { owner, file, openWindow, enable } = fixture(t);
  await enable(true);
  const first = openWindow({ ...owner, isRunning: true });
  await settled();
  first.getState().enqueuePrompt({ text: "one" });
  first.getState().enqueuePrompt({ text: "two" });
  await settled();
  assert.equal(first.getState().queueRecoveryStatus.s1, "saved");
  const sent = [];
  const second = openWindow({ ...owner, cwd: owner.cwd + "-other" }, text => {
    sent.push([text, JSON.parse(fs.readFileSync(file, "utf8")).rows[0].snapshot.items.map(i => i.text)]);
    return true;
  });
  await settled();
  assert.deepEqual(second.getState().queuedPromptsBySession, {});
  second.setState({ sessions: [{ ...owner, path: "another.jsonl" }] });
  assert.deepEqual(second.getState().queuedPromptsBySession, {});
  second.setState({ sessions: [owner] });
  assert.equal(second.getState().queueHolds.s1, "restored");
  assert.equal(await second.getState().flushNextQueuedPrompt("s1"), false);
  assert.deepEqual(sent, []);
  second.getState().setQueueHold("s1", null);
  await settled();
  assert.deepEqual(sent, [["one", ["two"]]]);
  const third = openWindow(owner);
  await settled();
  assert.deepEqual(third.getState().queuedPromptsBySession.s1.map(i => i.text), ["two"]);
  assert.equal(third.getState().queueHolds.s1, "restored");
  third.getState().discardQueuedPrompts("s1");
  await settled();
  assert.equal(third.getState().queueHolds.s1, undefined);
  assert.equal(fs.existsSync(file), false);
});

test("a failed pre-send write keeps the item paused and never calls sendPrompt", async t => {
  const { file, owner, openWindow, enable, snapshot, save } = fixture(t);
  await enable(true);
  save(snapshot());
  let sends = 0;
  const store = openWindow(owner, () => { sends++; return true; });
  await settled();
  fs.writeFileSync(file, "{broken");
  store.getState().setQueueHold(owner.id, null);
  await settled();
  assert.equal(sends, 0);
  assert.equal(store.getState().queuedPromptsBySession.s1[0].text, "next");
  assert.equal(store.getState().queueHolds.s1, "failed");
  assert.equal(store.getState().queueRecoveryStatus.s1, "saveFailed");
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  await enable(false);
  assert.equal(fs.existsSync(file), false);
});

test("only a current authorized session can rebind a moved queue, with a separate resume", async t => {
  const { root, runtime, enable, openWindow } = fixture(t);
  await enable(true);
  const { session } = await runtime.sessionsCreate({ cwd: root, permissionMode: "plan" });
  const store = openWindow(session);
  await settled();
  const item = { id: "q", sessionId: session.id, ownerCwd: root + "-old", text: "review", createdAt: Date.now() };
  store.setState({ queuedPromptsBySession: { [session.id]: [item] }, queueHolds: { [session.id]: "moved" } });
  assert.equal(await store.getState().rebindQueuedPromptsToCwd(session.id, root + "-missing"), false);
  assert.equal(await store.getState().steerQueuedPrompt(session.id, item.id), false);
  assert.equal(await store.getState().rebindQueuedPromptsToCwd(session.id, root), true);
  await settled();
  assert.equal(store.getState().queueHolds[session.id], "manual");
  assert.equal(store.getState().queuedPromptsBySession[session.id][0].ownerCwd, root);
  assert.equal(await store.getState().flushNextQueuedPrompt(session.id), false);
});

test("P1-32: failed or in-flight sessionPendingQueuesGet never deadlocks queueWriteBarrier", async t => {
  const { owner, enable } = fixture(t);
  await enable(true);

  // 1) sessionPendingQueuesGet 抛出失败后，queueRecoveryFailed=true，但用户仍可正常入队并发送，不永久锁死
  const sentOnFailure = [];
  const failClient = {
    sessionPendingQueuesGet: async () => { throw new Error("IPC unavailable"); },
    sessionPendingQueuesSave: async () => ({ revision: null, skipped: false })
  };
  const failStore = createStore((set, get) => ({
    bootstrap: {}, queueRecoveryEnabled: true, queueRecoveryFailed: false,
    sessions: [{ ...owner, isRunning: false }], activeSessionId: owner.id,
    queueHolds: {}, queuedPromptsBySession: {}, queueRecoveryStatus: {},
    approvals: [], streamingSessionIds: [],
    sendPrompt: async text => { sentOnFailure.push(text); return true; },
    ...createPromptQueueActions(set, get, new Set(), new Set())
  }));
  const stopFail = installWindowQueueRecovery(failStore, () => failClient);
  t.after(stopFail);
  await settled();
  assert.equal(failStore.getState().queueRecoveryFailed, true);
  failStore.getState().enqueuePrompt({ text: "send-after-get-error" });
  await settled();
  assert.deepEqual(sentOnFailure, ["send-after-get-error"]);
  assert.deepEqual(failStore.getState().queuedPromptsBySession, {});

  // 2) sessionPendingQueuesGet 仍在途（尚未 ready）时入队并立即触发发送，等待加载落定后顺利发包而非恒返 false
  let resolveGet;
  const inflightSent = [];
  const slowClient = {
    sessionPendingQueuesGet: () => new Promise(resolve => { resolveGet = resolve; }),
    sessionPendingQueuesSave: async () => ({ revision: null, skipped: false })
  };
  const slowStore = createStore((set, get) => ({
    bootstrap: {}, queueRecoveryEnabled: true, queueRecoveryFailed: false,
    sessions: [{ ...owner, isRunning: true }], activeSessionId: owner.id,
    queueHolds: {}, queuedPromptsBySession: {}, queueRecoveryStatus: {},
    approvals: [], streamingSessionIds: [],
    sendPrompt: async text => { inflightSent.push(text); return true; },
    ...createPromptQueueActions(set, get, new Set(), new Set())
  }));
  const stopSlow = installWindowQueueRecovery(slowStore, () => slowClient);
  t.after(stopSlow);
  const queued = slowStore.getState().enqueuePrompt({ text: "early-before-ready" });
  assert.ok(queued);
  const steerPromise = slowStore.getState().steerQueuedPrompt(owner.id, queued.id);
  resolveGet([]);
  assert.equal(await steerPromise, true);
  assert.deepEqual(inflightSent, ["early-before-ready"]);
});

test("P1-32: restoreAvailable skip does not leave stale pending entry deadlocking future save or dispatch", async t => {
  const { owner, enable, snapshot, save, runtime } = fixture(t);
  await enable(true);
  // 磁盘已有一条同会话待恢复记录
  save(snapshot("stale-disk-item"));

  // 1) 同会话在 load 完成前已有活跃内存队列：restoreAvailable 跳过恢复但必须清理 pending 并继承 revision，后续 save 与发送正常
  let releaseGet;
  const rowsPromise = runtime.sessionPendingQueuesGet();
  const delayedClient = {
    sessionPendingQueuesGet: () => new Promise(resolve => { releaseGet = () => rowsPromise.then(resolve); }),
    sessionPendingQueuesSave: params => runtime.sessionPendingQueuesSave(params)
  };
  const liveSent = [];
  const store = createStore((set, get) => ({
    bootstrap: {}, queueRecoveryEnabled: true, queueRecoveryFailed: false,
    sessions: [{ ...owner, isRunning: true }], activeSessionId: owner.id,
    queueHolds: {}, queuedPromptsBySession: {}, queueRecoveryStatus: {},
    approvals: [], streamingSessionIds: [],
    sendPrompt: async text => { liveSent.push(text); return true; },
    ...createPromptQueueActions(set, get, new Set(), new Set())
  }));
  const stop = installWindowQueueRecovery(store, () => delayedClient);
  t.after(stop);
  store.getState().enqueuePrompt({ text: "live-user-prompt" });
  releaseGet();
  await settled();
  await settled();
  assert.equal(store.getState().queueRecoveryStatus[owner.id], "saved");
  store.setState({ sessions: [{ ...owner, isRunning: false }] });
  assert.equal(await store.getState().flushNextQueuedPrompt(owner.id), true);
  assert.deepEqual(liveSent, ["live-user-prompt"]);

  // 2) 磁盘记录 path 与当前会话不匹配时，当前会话新入队与发送不得被 pending.has(id) 永久锁死，且不覆写原磁盘记录
  save(snapshot("other-path-item"));
  const movedSent = [];
  const movedSession = { ...owner, path: path.join(owner.cwd, "different-session.jsonl"), isRunning: true };
  const movedStore = createStore((set, get) => ({
    bootstrap: {}, queueRecoveryEnabled: true, queueRecoveryFailed: false,
    sessions: [movedSession], activeSessionId: owner.id,
    queueHolds: {}, queuedPromptsBySession: {}, queueRecoveryStatus: {},
    approvals: [], streamingSessionIds: [],
    sendPrompt: async text => { movedSent.push(text); return true; },
    ...createPromptQueueActions(set, get, new Set(), new Set())
  }));
  const stopMoved = installWindowQueueRecovery(movedStore, () => runtime);
  t.after(stopMoved);
  await settled();
  movedStore.getState().enqueuePrompt({ text: "send-on-different-path" });
  await settled();
  movedStore.setState({ sessions: [{ ...movedSession, isRunning: false }] });
  assert.equal(await movedStore.getState().flushNextQueuedPrompt(owner.id), true);
  assert.deepEqual(movedSent, ["send-on-different-path"]);
  assert.equal((await runtime.sessionPendingQueuesGet())[0]?.snapshot.items[0]?.text, "other-path-item");
});
