import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-companion-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { CompanionStore, MAX_ATTEMPTS } from "../src/companion-store.mjs";
import { createNotifier, formatTaskMessage } from "../src/companion-notify.mjs";
import { buildTeammatePrompt, extractResult, parsePiJsonReply, runCompanionWorker } from "../src/companion-runtime.mjs";

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "companion-test-"));
}

function seededStore(root) {
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "scout", persona: "a careful researcher", workspace: "scout" });
  return store;
}

// ---- store ----

test("companion store: createTeammate persists and reloads", () => {
  const root = tmpRoot();
  const store = seededStore(root);
  const reopened = CompanionStore.open(root);
  assert.equal(reopened.listTeammates().length, 1);
  assert.equal(reopened.getTeammate("scout").persona, "a careful researcher");
});

test("companion store: rejects duplicate names and bad kebab-case", () => {
  const store = seededStore(tmpRoot());
  assert.throws(() => store.createTeammate({ name: "scout" }), /already exists/);
  assert.throws(() => store.createTeammate({ name: "Bad Name!" }), /kebab-case/);
});

test("companion store: queue is FIFO and enqueue requires a known teammate", () => {
  const store = seededStore(tmpRoot());
  assert.throws(() => store.enqueue("ghost", "do things"), /not found/);
  const first = store.enqueue("scout", "first task");
  const second = store.enqueue("scout", "second task");
  assert.equal(store.next().id, first.id);
  assert.equal(store.next().id, second.id);
  assert.equal(store.next(), null);
});

test("companion store: complete/fail bump teammate stats and record results", () => {
  const store = seededStore(tmpRoot());
  const done = store.enqueue("scout", "good task");
  store.next();
  store.complete(done.id, "all good");
  const failed = store.enqueue("scout", "bad task");
  store.next();
  store.fail(failed.id, new Error("boom"));
  const teammate = store.getTeammate("scout");
  assert.equal(teammate.stats.completed, 1);
  assert.equal(teammate.stats.failed, 1);
  assert.equal(store.getTask(done.id).result, "all good");
  assert.match(store.getTask(failed.id).error, /boom/);
});

test("companion store: crash recovery requeues running tasks under the attempt cap", () => {
  const root = tmpRoot();
  const store = seededStore(root);
  const task = store.enqueue("scout", "interrupted work");
  store.next(); // now running; simulate a crashed worker by not completing

  const reopened = CompanionStore.open(root);
  assert.deepEqual(reopened.recoveredOnOpen, [task.id]);
  const recovered = reopened.getTask(task.id);
  assert.equal(recovered.status, "pending");
  // attempts: 1 from the original claim, +1 from crash recovery
  assert.equal(recovered.attempts, 2);

  // Drive attempts to the cap: each open() with a running task requeues.
  let current = recovered;
  while (current.attempts < MAX_ATTEMPTS) {
    reopened.next();
    current = reopened.getTask(current.id);
  }
  const final = CompanionStore.open(root);
  const failedTask = final.getTask(task.id);
  assert.equal(failedTask.status, "failed");
  assert.match(failedTask.error, /worker crashed/);
});

test("companion store: deleteTeammate keeps running tasks but drops the rest", () => {
  const store = seededStore(tmpRoot());
  const running = store.enqueue("scout", "in flight");
  store.enqueue("scout", "queued");
  store.next();
  assert.equal(store.getTask(running.id).status, "running");
  store.deleteTeammate("scout");
  const tasks = store.listTasks({});
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, running.id);
});

test("companion store: teammate ids are stable across reloads", () => {
  const root = tmpRoot();
  const store = seededStore(root);
  const task = store.enqueue("scout", "a task");
  // Regression: reload used to regenerate teammate UUIDs, which orphaned
  // every queued task's teammateId.
  const reopened = CompanionStore.open(root);
  const teammate = reopened.teammates.find((t) => t.id === task.teammateId);
  assert.ok(teammate, "queued task must still resolve its teammate after reload");
  assert.equal(teammate.name, "scout");
  const again = CompanionStore.open(root);
  assert.equal(again.getTeammate("scout").id, teammate.id, "id must not change on a second reload");
});

test("companion store: teammateDirectory enforces workspace containment via path-safety", (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = seededStore(root);
  const teammate = store.getTeammate("scout");
  const dir = store.teammateDirectory(teammate, "/proj");
  assert.equal(dir, path.join(store.rootDir, "workspaces", "scout"));

  // 禁止任意绝对路径、.. 越权、NTFS ADS 与保留设备名
  assert.throws(() => store.teammateDirectory({ ...teammate, workspace: "/abs" }, "/proj"), /escapes/i);
  assert.throws(() => store.teammateDirectory({ ...teammate, workspace: "../outside" }, root), /traversal/i);
  assert.throws(() => store.teammateDirectory({ ...teammate, workspace: "evil:ads" }, root), /alternate data stream/i);
  assert.throws(() => store.teammateDirectory({ ...teammate, workspace: "CON.txt" }, root), /reserved device/i);
  assert.throws(() => store.createTeammate({ name: "bad-ws", workspace: "/etc" }), /absolute path|escapes/i);

  // 允许位于受控 companion/workspaces 目录内的显式绝对路径
  const controlledAbs = path.join(store.rootDir, "workspaces", "scout");
  assert.equal(store.teammateDirectory({ ...teammate, workspace: controlledAbs }, root), path.resolve(controlledAbs));
});

test("companion extension: uses ctx.cwd instead of startup process.cwd()", async (t) => {
  const startupDir = tmpRoot();
  const activeDir = tmpRoot();
  const prevCwd = process.cwd();
  t.after(async () => {
    process.chdir(prevCwd);
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
    fs.rmSync(startupDir, { recursive: true, force: true });
    fs.rmSync(activeDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(startupDir, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(activeDir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(startupDir, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  fs.writeFileSync(path.join(activeDir, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");

  process.chdir(startupDir);

  const { default: companionExtension } = await import("../.pi/extensions/companion.ts");
  const tools = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    on() {}
  };
  companionExtension(mockPi);

  await tools.get("companion_create_teammate").execute(
    "tc-1",
    { name: "ctx-scout", persona: "runs in active workspace" },
    undefined,
    undefined,
    { cwd: activeDir }
  );

  const { resolveProjectCompanionDir } = await import("#protocol/equaxis-paths");
  assert.equal(CompanionStore.open(resolveProjectCompanionDir(startupDir)).getTeammate("ctx-scout"), null);
  assert.equal(CompanionStore.open(resolveProjectCompanionDir(activeDir)).getTeammate("ctx-scout")?.name, "ctx-scout");
});

test("companion store: feed round-trips and tolerates corruption", () => {
  const store = seededStore(tmpRoot());
  store.appendFeed({ kind: "task_completed", text: "hello" });
  fs.appendFileSync(store.feedFile, "not json\n", "utf8");
  const entries = store.readFeed();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, "hello");
  assert.equal(entries[1].kind, "corrupt_line");
});

// ---- notify ----

test("companion notify: formatTaskMessage covers done and failed", () => {
  const done = formatTaskMessage({ kind: "task_completed", teammate: { name: "scout" }, task: { result: "summary" } });
  assert.match(done, /\[scout\] task done:\nsummary/);
  const failed = formatTaskMessage({ kind: "task_failed", teammate: { name: "scout" }, task: { error: "boom" } });
  assert.match(failed, /task failed: boom/);
});

test("companion notify: always writes the feed; telegram only when configured", async () => {
  const store = seededStore(tmpRoot());
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const event = { kind: "task_completed", teammate: { name: "scout" }, task: { id: "t1", result: "done" } };

  const bare = createNotifier({ store });
  const bareReport = await bare(event);
  assert.equal(bareReport.telegram, false);
  assert.equal(store.readFeed().length, 1);

  const configured = createNotifier({
    store,
    fetchImpl,
    env: { COMPANION_TELEGRAM_TOKEN: "test-token-value", COMPANION_TELEGRAM_CHAT_ID: "42" }
  });
  const report = await configured(event);
  assert.equal(report.telegram, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.telegram\.org/);
  assert.equal(calls[0].body.chat_id, "42");
  assert.equal(store.readFeed().length, 2);
});

test("companion notify: a telegram failure never fails the notification", async () => {
  const store = seededStore(tmpRoot());
  const failing = createNotifier({
    store,
    fetchImpl: async () => ({ ok: false, status: 500 }),
    env: { COMPANION_TELEGRAM_TOKEN: "test-token-value", COMPANION_TELEGRAM_CHAT_ID: "42" }
  });
  const report = await failing({ kind: "task_failed", teammate: { name: "scout" }, task: { error: "x" } });
  assert.equal(report.telegram, false);
  assert.equal(report.feed, true);
});

// ---- runtime ----

test("companion runtime: buildTeammatePrompt includes persona, instruction and workspace", () => {
  const prompt = buildTeammatePrompt(
    { name: "scout", persona: "a careful researcher", model: null },
    { id: "t1", instruction: "survey the repo" },
    { workspacePath: "/proj/.pi/companion/workspaces/scout" }
  );
  assert.match(prompt, /You are scout, a persistent AI teammate/);
  assert.match(prompt, /a careful researcher/);
  assert.match(prompt, /survey the repo/);
  assert.match(prompt, /companion\/workspaces\/scout/);
  assert.match(prompt, /RESULT:/);
});

test("companion runtime: extractResult prefers the RESULT section and truncates", () => {
  assert.equal(extractResult("work work\nRESULT:\nfinal answer"), "final answer");
  assert.equal(extractResult("RESULT: inline"), "inline");
  assert.equal(extractResult("no marker"), "no marker");
  const long = "x".repeat(5000);
  assert.ok(extractResult(long).length <= 4000);
});

test("companion runtime: worker drains the queue and notifies", async () => {
  const store = seededStore(tmpRoot());
  store.enqueue("scout", "task one");
  store.enqueue("scout", "task two");
  const notifications = [];
  const notify = async (event) => notifications.push(event.kind);
  const replies = new Map([
    ["task one", "noise\nRESULT:\nfirst done"],
    ["task two", "RESULT: second done"]
  ]);
  const summary = await runCompanionWorker({
    store,
    notify,
    pollMs: 10,
    maxTasks: 2,
    executor: (task) => replies.get(store.getTask(task.id).instruction) ?? "RESULT: ok"
  });
  assert.equal(summary.processed, 2);
  assert.deepEqual(notifications, ["task_completed", "task_completed"]);
});

test("companion runtime: worker failure records the error and notifies task_failed", async () => {
  const store = seededStore(tmpRoot());
  store.enqueue("scout", "explode");
  const notifications = [];
  const summary = await runCompanionWorker({
    store,
    notify: async (event) => notifications.push(event.kind),
    executor: () => {
      throw new Error("kaboom");
    },
    maxTasks: 1
  });
  assert.equal(summary.completed, 0);
  assert.equal(summary.failed, 1);
  assert.deepEqual(notifications, ["task_failed"]);
  assert.match(store.listTasks({ status: "failed" })[0].error, /kaboom/);
});

test("companion runtime: parsePiJsonReply extracts the final assistant text from a JSONL stream", () => {
  const stream = [
    JSON.stringify({ type: "session", id: "s1" }),
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "thinking out loud" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FINAL: OK" }] } }),
    JSON.stringify({ type: "agent_end", messages: [
      { role: "system", content: "" },
      { role: "assistant", content: [{ type: "text", text: "FINAL: OK" }] }
    ] })
  ].join("\n");
  assert.equal(parsePiJsonReply(stream), "FINAL: OK");
  const minimal = JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: "plain text reply" }] });
  assert.equal(parsePiJsonReply(minimal), "plain text reply");
  assert.equal(parsePiJsonReply("not json\n{}\n"), "");
  assert.equal(parsePiJsonReply(""), "");
});

test("companion runtime: once processes exactly one task", async () => {
  const store = seededStore(tmpRoot());
  store.enqueue("scout", "a");
  store.enqueue("scout", "b");
  const summary = await runCompanionWorker({
    store,
    executor: () => "RESULT: ok",
    once: true
  });
  assert.equal(summary.processed, 1);
  assert.equal(summary.stoppedBy, "once");
  assert.equal(store.listTasks({ status: "pending" }).length, 1);
});

test("companion runtime: aborted signal stops the idle loop", async () => {
  const store = seededStore(tmpRoot());
  const controller = new AbortController();
  const workerPromise = runCompanionWorker({
    store,
    executor: () => "RESULT: ok",
    pollMs: 10,
    signal: controller.signal
  });
  setTimeout(() => controller.abort(), 30);
  const summary = await workerPromise;
  assert.equal(summary.stoppedBy, "aborted");
  assert.equal(summary.processed, 0);
});

test("Wave2 companion regressions: orphaned routines load/sync safely, deleteTeammate prunes, credentials 0o600, depth cap on named delegation, status context, PWA downloads", async () => {
  const { MAX_DELEGATION_DEPTH } = await import("../src/companion-team.mjs");
  const { handleAuthenticatedRoute } = await import("../src/companion-webhook/routes.mjs");
  const { APP_JS } = await import("../src/companion-pwa.mjs");

  const root = tmpRoot();
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "alice", persona: "coder" });
  store.createTeammate({ name: "bob", persona: "reviewer" });
  store.addRoutine({ teammate: "alice", instruction: "check build", everyMs: 60_000 });
  assert.throws(() => store.addRoutine({ teammate: "ghost", instruction: "nope", everyMs: 60_000 }), /not found/);

  // Write an orphaned routine directly to disk: load() and sync() must succeed
  const orphan = { id: "orphan-1", teammate: "deleted-bot", instruction: "stale", everyMs: 60_000, enabled: true, lastRunAt: null, lastTaskId: null, createdAt: new Date().toISOString() };
  fs.writeFileSync(store.routinesFile, JSON.stringify({ routines: [...store.listRoutines(), orphan] }, null, 2), "utf8");
  const reopened = CompanionStore.open(root);
  assert.equal(reopened.listRoutines().length, 2);
  reopened.sync();
  assert.equal(reopened.listRoutines().length, 2);

  // deleteTeammate prunes alice's routine from memory & disk
  reopened.deleteTeammate("alice");
  assert.equal(reopened.listRoutines().some((r) => r.teammate === "alice"), false);
  const onDisk = JSON.parse(fs.readFileSync(store.routinesFile, "utf8"));
  assert.equal(onDisk.routines.some((r) => r.teammate === "alice"), false);

  // complete()/fail() bump stats and flush cleanly; credentials use 0o600 with no leftover tmp files
  const t1 = reopened.enqueue("bob", "ok task");
  reopened.next();
  reopened.complete(t1.id, "done");
  assert.equal(reopened.getTeammate("bob").stats.completed, 1);

  const issued = reopened.issueTeammateCredential("bob", { label: "ci" });
  assert.ok(issued.mint);
  const credFile = reopened.credentialFile();
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
  }
  assert.equal(fs.readdirSync(root).some((f) => f.endsWith(".tmp")), false);

  // Named delegation at depth >= MAX_DELEGATION_DEPTH is stopped
  reopened.createTeammate({ name: "carol", persona: "helper" });
  reopened.enqueue("bob", "trigger deep delegate", {
    handoff: { from: "carol", fromTaskId: "prev", depth: MAX_DELEGATION_DEPTH, at: new Date().toISOString() }
  });
  const summary = await runCompanionWorker({
    store: reopened,
    routines: false,
    maxTasks: 1,
    executor: () => "RESULT: done\nDELEGATE @carol: keep looping"
  });
  assert.ok(summary.loopsStopped >= 1, `expected loopsStopped >= 1, got ${summary.loopsStopped}`);
  assert.equal(
    reopened.listTasks({ status: "pending" }).filter((t) => t.runSource?.startsWith("delegated:")).length,
    0,
    "outgoing named delegation at MAX_DELEGATION_DEPTH must not enqueue a pending delegated task"
  );

  // /status exposes context boolean per teammate
  reopened.ensureTeammateSession("bob");
  let statusRes = null;
  const fakeRes = {
    writeHead() {},
    end(body) { statusRes = JSON.parse(body); }
  };
  await handleAuthenticatedRoute(
    { method: "GET" },
    fakeRes,
    new URL("http://127.0.0.1/status"),
    { principal: { type: "admin" } },
    { store: reopened, projectRoot: root, traceDir: root, log: () => {}, sseHub: { pollGlobalEvents() {} } }
  );
  const bobDetail = statusRes.teammateDetails.find((d) => d.name === "bob");
  const carolDetail = statusRes.teammateDetails.find((d) => d.name === "carol");
  assert.equal(bobDetail.context, true);
  assert.equal(carolDetail.context, false);

  // PWA APP_JS intercepts auth downloads and refreshes before reloading routines after delete
  assert.match(APP_JS, /function downloadAuthedLink/);
  assert.match(APP_JS, /data-auth-download="1"/);
  assert.match(APP_JS, /remove"[\s\S]{0,120}await refresh\(\);\s*await loadRoutines\(\);/);
});
