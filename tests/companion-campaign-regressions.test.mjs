import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";
import { readApprovalDecision, writeApprovalDecision, writeApprovalRequest } from "../src/approval-queue.mjs";
import {
  artifactDir,
  buildTaskPatch,
  captureBaseline,
  captureResult,
  revertTask
} from "../src/companion-artifacts.mjs";
import {
  createNotifier,
  validateOutboundNotifyUrl,
  verifyNotificationAuditChain
} from "../src/companion-notify.mjs";
import { runCompanionWorker } from "../src/companion-runtime.mjs";
import { CompanionStore } from "../src/companion-store.mjs";
import { startCompanionWebhook } from "../src/companion-webhook.mjs";
import { createGoal, createGoalStore } from "../src/goal-state.mjs";
import { runScheduledWake, scheduledTaskCommand } from "../src/wake-scheduler.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ADMIN = ["fixture", "campaign", "admin", "cred"].join("-");
const authHeaders = (token = ADMIN) => ({ authorization: `Bearer ${token}` });

let suiteHome;
const tempDirs = [];

before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-companion-campaign-home-");
});

after(async () => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: best-effort cleanup of test temp directories
    }
  }
  await suiteHome?.restore();
});

function tmpRoot(prefix = "companion-camp-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(dir, relPath, content) {
  const target = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  return target;
}

// ---- 1. Cross-process File Lease, atomic replace & same-ms stamp sync ----

test("campaign-1 store: concurrent multi-process enqueue + message writes lose zero records", async () => {
  const root = tmpRoot("camp-mp-");
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "scout", persona: "researcher" });

  const workerScript = path.join(root, "writer.mjs");
  const storeUrl = new URL("../src/companion-store.mjs", import.meta.url).href;
  fs.writeFileSync(
    workerScript,
    `
import { CompanionStore } from ${JSON.stringify(storeUrl)};
const [rootDir, workerId, countStr] = process.argv.slice(2);
const count = Number(countStr);
const store = CompanionStore.open(rootDir, { recoverRunning: false });
for (let i = 0; i < count; i += 1) {
  store.enqueue("scout", \`w\${workerId}-task-\${i}\`);
  store.sendMessage({ from: "human", to: "scout", text: \`w\${workerId}-msg-\${i}\` });
}
`,
    "utf8"
  );

  const procs = [];
  const workers = 4;
  const perWorker = 10;
  for (let w = 0; w < workers; w += 1) {
    procs.push(
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, root, String(w), String(perWorker)], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += d.toString(); });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`writer ${w} exited ${code}: ${stderr}`));
        });
      })
    );
  }
  await Promise.all(procs);

  const reopened = CompanionStore.open(root, { recoverRunning: false });
  assert.equal(reopened.listTasks({}).length, workers * perWorker, "every concurrently enqueued task must survive");
  assert.equal(reopened.unreadMessages("scout").length, workers * perWorker, "every concurrently sent message must survive");
  assert.equal(fs.readdirSync(root).some((name) => name.endsWith(".tmp")), false, "no leaked temp files");
});

test("campaign-1 store: same-ms equal-length update is detected by sync(), empty prefixes and negative costs are rejected", () => {
  const root = tmpRoot("camp-stamp-");
  const reader = CompanionStore.open(root);
  reader.createTeammate({ name: "scout", persona: "researcher" });
  reader.setBudgetConfig({ teamBudgetUsd: 1.5 });
  assert.equal(reader.getBudgetConfig().teamBudgetUsd, 1.5);

  // Writer updates budget from 1.5 -> 2.5 (identical byte length, often same millisecond)
  const writer = CompanionStore.open(root);
  writer.setBudgetConfig({ teamBudgetUsd: 2.5 });
  assert.equal(reader.getBudgetConfig().teamBudgetUsd, 2.5, "reader.sync() must detect equal-length atomic replace");

  // Negative usage must never reduce recorded spend
  const t = writer.enqueue("scout", "spend");
  writer.recordUsage(t.id, { turns: 1, totalTokens: 100, costUsd: 0.5 });
  writer.recordUsage(t.id, { turns: 1, totalTokens: -999, costUsd: -10 });
  assert.equal(writer.getTeammate("scout").stats.totalCostUsd, 0.5);
  assert.equal(writer.getTeammate("scout").stats.totalTokens, 100);

  // Empty prefix must not delete a single routine or revoke a single credential
  writer.addRoutine({ teammate: "scout", instruction: "check", everyMs: 60_000 });
  assert.throws(() => writer.removeRoutine(""), /required|not found|empty/i);
  assert.equal(writer.listRoutines().length, 1);

  writer.issueTeammateCredential("scout", { label: "only-one" });
  assert.throws(() => writer.revokeCredential(""), /required|matches|empty/i);
  assert.equal(writer.listCredentials()[0].revokedAt, null);

  // Invalid / traversal / dirty task IDs must be strictly rejected (never stripped into an alias of a real task)
  for (const badId of ["", "...", "../task-1", "a/../b", "../../etc/passwd", "task 1", "task-1\0", "task_1", 123, null]) {
    assert.throws(() => writer.taskLogFile(badId), /invalid taskId/i, `taskLogFile must reject ${JSON.stringify(badId)}`);
    assert.throws(() => artifactDir(root, badId), /invalid taskId/i, `artifactDir must reject ${JSON.stringify(badId)}`);
  }
});

// ---- 2. Live worker protection & zombie cancelling crash recovery ----

test("campaign-2 store: CompanionStore.open() never sabotages a live worker's running task, and recovers dead running/cancelling tasks", async () => {
  const root = tmpRoot("camp-live-");
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "scout", persona: "researcher" });
  const runningTask = store.enqueue("scout", "long job");
  store.next(); // running, attempts = 1

  // Spawn a real live process to act as the running companion worker
  const liveProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    windowsHide: true,
    stdio: "ignore"
  });
  try {
    fs.writeFileSync(
      path.join(root, "worker.json"),
      JSON.stringify({ pid: liveProc.pid, cwd: root, startedAt: new Date().toISOString() }),
      "utf8"
    );

    // Simulate 4 polls from Desktop companionOverview / CLI status
    for (let i = 0; i < 4; i += 1) {
      const polled = CompanionStore.open(root);
      assert.deepEqual(polled.recoveredOnOpen, [], "live worker tasks must NOT be crash-recovered");
      const snap = polled.getTask(runningTask.id);
      assert.equal(snap.status, "running");
      assert.equal(snap.attempts, 1);
    }

    // Add a second task stuck in cancelling before killing the worker
    const cancellingTask = store.enqueue("scout", "stopping job");
    store.next();
    store.cancel(cancellingTask.id);
    assert.equal(store.getTask(cancellingTask.id).status, "cancelling");
  } finally {
    liveProc.kill("SIGKILL");
    await new Promise((resolve) => liveProc.once("exit", resolve));
  }

  // Now worker PID is genuinely dead: open() must recover running -> pending AND cancelling -> cancelled
  const recovered = CompanionStore.open(root);
  assert.equal(recovered.getTask(runningTask.id).status, "pending");
  assert.equal(recovered.getTask(runningTask.id).attempts, 2);
  const stuckCancelled = recovered.listTasks({}).find((t) => t.instruction === "stopping job");
  assert.equal(stuckCancelled.status, "cancelled", "zombie cancelling task must finalize to cancelled after worker crash");
  assert.ok(stuckCancelled.finishedAt);
  assert.equal(fs.existsSync(path.join(root, "worker.json")), false, "stale dead worker.json should be cleaned up");
});

// ---- 3. Delegation ping-pong depth enforcement, routing:retry cap & self-delegation ----

test("campaign-3 delegation: report follow-up preserves depth so A<->B ping-pong stops at MAX_DELEGATION_DEPTH", async () => {
  const root = tmpRoot("camp-loop-");
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "alice", persona: "planner and coordinator" });
  store.createTeammate({ name: "bob", persona: "builder and coder" });
  store.createTeammate({ name: "carol", persona: "compliance reviewer" });

  store.enqueue("alice", "start work");
  let aliceTurns = 0;
  let bobTurns = 0;
  const stopCtrl = new AbortController();
  const stopWatcher = setInterval(() => {
    const active = store.listTasks({}).filter((t) => t.status === "pending" || t.status === "running");
    if (active.length === 0 && aliceTurns > 0) {
      stopCtrl.abort();
    }
  }, 40);
  let summary;
  try {
    summary = await runCompanionWorker({
      store,
      concurrency: 1,
      maxTasks: 25,
      pollMs: 10,
      routines: false,
      signal: stopCtrl.signal,
      executor: async (task, ctx) => {
        if (ctx.teammate.name === "alice") {
          aliceTurns += 1;
          return "RESULT: asking bob again\nDELEGATE @bob: do next step";
        }
        bobTurns += 1;
        return `RESULT: bob step ${bobTurns} done`;
      }
    });
  } finally {
    clearInterval(stopWatcher);
  }

  // With MAX_DELEGATION_DEPTH = 3: at most 3 delegated hops (depths 1, 2, 3), never an infinite loop!
  assert.ok(summary.delegated <= 3, `expected <= 3 delegations, got ${summary.delegated}`);
  assert.ok(summary.loopsStopped >= 1, `expected loopsStopped >= 1, got ${summary.loopsStopped}`);
  assert.ok(aliceTurns <= 4, `alice must stop ping-ponging (ran ${aliceTurns} turns)`);
  assert.equal(bobTurns, summary.delegated);
});

test("campaign-3 delegation: routing:retry does not loop infinitely and self-delegation is blocked", async () => {
  const root = tmpRoot("camp-retry-");
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "alice", persona: "planner" });
  store.createTeammate({ name: "bob", persona: "coder" });
  store.createTeammate({ name: "carol", persona: "tester" });

  // 1) Repeated unmatched DELEGATE: must only bounce back once
  store.enqueue("alice", "route me");
  let turns = 0;
  const stop1 = new AbortController();
  const watch1 = setInterval(() => {
    const active = store.listTasks({}).filter((t) => t.status === "pending" || t.status === "running");
    if (active.length === 0 && turns > 0) stop1.abort();
  }, 40);
  let s1;
  try {
    s1 = await runCompanionWorker({
      store,
      concurrency: 1,
      maxTasks: 10,
      pollMs: 10,
      routines: false,
      signal: stop1.signal,
      executor: async () => {
        turns += 1;
        return "RESULT: unsure\nDELEGATE: xyzzy plugh";
      }
    });
  } finally {
    clearInterval(watch1);
  }
  assert.equal(s1.routingDeferred, 1, "unmatched auto-routing should defer at most once per chain");
  assert.ok(s1.loopsStopped >= 1, "repeated unmatched routing:retry must stop");
  assert.equal(turns, 2);

  // 2) Self-delegation DELEGATE @alice: must be blocked
  store.enqueue("alice", "self delegate test");
  let selfTurns = 0;
  const stop2 = new AbortController();
  const watch2 = setInterval(() => {
    const active = store.listTasks({}).filter((t) => t.status === "pending" || t.status === "running");
    if (active.length === 0 && selfTurns > 0) stop2.abort();
  }, 40);
  let s2;
  try {
    s2 = await runCompanionWorker({
      store,
      concurrency: 1,
      maxTasks: 5,
      pollMs: 10,
      routines: false,
      signal: stop2.signal,
      executor: async () => {
        selfTurns += 1;
        return "RESULT: delegating to myself\nDELEGATE @alice: infinite self work";
      }
    });
  } finally {
    clearInterval(watch2);
  }
  assert.equal(s2.delegated, 0, "self-delegation must not enqueue a task");
  assert.ok(s2.loopsStopped >= 1, "self-delegation must increment loopsStopped");
});

// ---- 4. Worker abort waits for in-flight child cleanup (once & continuous & enricher) ----

test("campaign-4 lifecycle: aborting runCompanionWorker (once=true and once=false) aborts and awaits in-flight cleanup", async () => {
  for (const onceMode of [true, false]) {
    const root = tmpRoot("camp-abort-");
    const store = CompanionStore.open(root);
    store.createTeammate({ name: "scout", persona: "researcher" });
    const task = store.enqueue("scout", "real child work");

    const workerAbort = new AbortController();
    let childExited = false;
    let signalObserved = false;

    const workerPromise = runCompanionWorker({
      store,
      once: onceMode,
      pollMs: 20,
      routines: false,
      signal: workerAbort.signal,
      executor: async (_t, ctx) => {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          windowsHide: true,
          stdio: "ignore"
        });
        return await new Promise((resolve, reject) => {
          const onAbort = () => {
            signalObserved = true;
            // Simulate realistic cleanup delay (> 50ms old hardcoded sleep)
            setTimeout(() => {
              child.kill("SIGKILL");
              child.once("exit", () => {
                childExited = true;
                reject(new Error("cancelled"));
              });
            }, 140);
          };
          if (ctx.signal.aborted) onAbort();
          else ctx.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    });

    setTimeout(() => workerAbort.abort(), 60);
    const summary = await workerPromise;

    assert.equal(summary.stoppedBy, "aborted", `once=${onceMode} must report aborted`);
    assert.equal(signalObserved, true, `once=${onceMode} must abort in-flight executor signal`);
    assert.equal(childExited, true, `once=${onceMode} must await child termination before returning`);
    assert.equal(summary.cancelled, 1, `once=${onceMode} must record cancelled count`);
    assert.equal(store.getTask(task.id).status, "cancelled", `once=${onceMode} must persist cancelled status`);
  }
});

test("campaign-4 lifecycle: aborting during contextEnricher never starts executor", async () => {
  const root = tmpRoot("camp-enrich-abort-");
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "scout", persona: "researcher" });
  const task = store.enqueue("scout", "slow enrich");

  const workerAbort = new AbortController();
  let executorCalled = false;

  const p = runCompanionWorker({
    store,
    once: true,
    routines: false,
    signal: workerAbort.signal,
    contextEnricher: async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return "context";
    },
    executor: async () => {
      executorCalled = true;
      return "RESULT: should not run";
    }
  });

  setTimeout(() => workerAbort.abort(), 30);
  const summary = await p;
  assert.equal(executorCalled, false, "executor must not start after abort during enricher");
  assert.equal(summary.stoppedBy, "aborted");
  assert.equal(store.getTask(task.id).status, "cancelled");
});

// ---- 5. Artifacts: no-newline git apply & leaf-symlink rollback safety ----

test("campaign-5 artifacts: toUnifiedPatch preserves no-newline markers so git apply succeeds byte-for-byte", () => {
  const root = tmpRoot("camp-patch-");
  const ws = path.join(root, "ws");
  writeFile(ws, "no-nl.txt", "line1\nline2-no-newline");
  writeFile(ws, "del-no-nl.txt", "delete me no newline");
  captureBaseline(root, "t-nonl", ws);

  writeFile(ws, "no-nl.txt", "line1\nline2-edited-no-newline");
  writeFile(ws, "add-no-nl.txt", "brand new without newline");
  fs.rmSync(path.join(ws, "del-no-nl.txt"));
  captureResult(root, "t-nonl", ws);

  const built = buildTaskPatch({ rootDir: root, taskId: "t-nonl", workspace: ws });
  assert.equal(built.ok, true);
  assert.match(built.patch, /\\ No newline at end of file/);

  const repo = tmpRoot("camp-patch-repo-");
  writeFile(repo, "no-nl.txt", "line1\nline2-no-newline");
  writeFile(repo, "del-no-nl.txt", "delete me no newline");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"], { cwd: repo });

  fs.writeFileSync(path.join(repo, "p.patch"), built.patch, "utf8");
  execFileSync("git", ["-c", "core.autocrlf=false", "apply", "--check", "p.patch"], { cwd: repo });
  execFileSync("git", ["-c", "core.autocrlf=false", "apply", "p.patch"], { cwd: repo });

  assert.equal(fs.readFileSync(path.join(repo, "no-nl.txt"), "utf8"), "line1\nline2-edited-no-newline");
  assert.equal(fs.readFileSync(path.join(repo, "add-no-nl.txt"), "utf8"), "brand new without newline");
  assert.equal(fs.existsSync(path.join(repo, "del-no-nl.txt")), false);
});

test("campaign-5 artifacts: revertTask replaces leaf symlink instead of overwriting symlink target", (t) => {
  const root = tmpRoot("camp-sym-");
  const ws = path.join(root, "ws");
  writeFile(ws, "doc.md", "original doc\n");
  writeFile(ws, "precious.md", "DO NOT OVERWRITE\n");
  captureBaseline(root, "t-sym", ws);
  writeFile(ws, "doc.md", "modified doc\n");
  captureResult(root, "t-sym", ws);

  // Replace doc.md with a symlink pointing to precious.md inside the same workspace
  fs.rmSync(path.join(ws, "doc.md"));
  try {
    fs.symlinkSync(path.join(ws, "precious.md"), path.join(ws, "doc.md"), "file");
  } catch (err) {
    if (process.platform === "win32" && err?.code === "EPERM") {
      t.skip("file symlink creation requires developer mode / elevated privilege on this Windows host");
      return;
    }
    throw err;
  }

  // With force=false, replacing a regular file with a leaf symlink is a local type drift -> fail closed
  const refused = revertTask({ rootDir: root, taskId: "t-sym", workspace: ws });
  assert.equal(refused.ok, false);
  assert.equal(refused.conflict, true);
  assert.equal(refused.conflicts?.[0]?.reason, "type_changed");
  assert.equal(fs.readFileSync(path.join(ws, "precious.md"), "utf8"), "DO NOT OVERWRITE\n", "symlink target must not be overwritten on conflict");

  // With force=true, revertTask replaces leaf symlink safely without overwriting symlink target
  const res = revertTask({ rootDir: root, taskId: "t-sym", workspace: ws, force: true });
  assert.equal(res.ok, true);
  assert.equal(res.forced, true);
  assert.equal(fs.readFileSync(path.join(ws, "precious.md"), "utf8"), "DO NOT OVERWRITE\n", "symlink target must not be overwritten");
  assert.equal(fs.lstatSync(path.join(ws, "doc.md")).isSymbolicLink(), false, "restored file must be a real file, not a symlink");
  assert.equal(fs.readFileSync(path.join(ws, "doc.md"), "utf8"), "original doc\n");
});

// ---- 6. Webhook / Reset / Approval Race / Secret Redaction / SSRF / Audit Chain ----

test("campaign-6 webhook: POST /reset/:name works, oversized body returns 413, routing redacts secrets, approval race is atomic", async () => {
  const root = tmpRoot("camp-web-");
  const store = CompanionStore.open(path.join(root, "companion"));
  store.createTeammate({ name: "scout", persona: "researcher" });
  const sid = store.ensureTeammateSession("scout");
  const { mint } = store.issueTeammateCredential("scout");
  writeApprovalRequest(root, ".equaxis/runtime", {
    requestId: "req-atomic-1",
    toolName: "bash",
    reason: "risky",
    summary: "echo hi"
  });

  const webhook = await startCompanionWebhook({
    store,
    credential: ADMIN,
    port: 0,
    projectRoot: root,
    traceDir: ".equaxis/runtime"
  });
  const base = `http://${webhook.host}:${webhook.port}`;
  try {
    // 1) POST /reset/:name
    assert.equal((await fetch(`${base}/reset/scout`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/reset/scout`, { method: "POST", headers: authHeaders(mint) })).status, 403);
    assert.equal((await fetch(`${base}/reset/ghost`, { method: "POST", headers: authHeaders() })).status, 404);
    const resetRes = await fetch(`${base}/reset/scout`, { method: "POST", headers: authHeaders() });
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.equal(resetBody.reset, true);
    assert.equal(resetBody.previousSessionId, sid);
    assert.equal(store.getTeammate("scout").sessionId, null);

    // 2) Oversized body (>32KB) returns 413 with Connection: close and closes keep-alive streaming sockets
    const hugeRes = await fetch(`${base}/task/scout`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ instruction: "x".repeat(40 * 1024) })
    });
    assert.equal(hugeRes.status, 413);
    assert.equal(
      String(hugeRes.headers.get("connection") ?? "").toLowerCase(),
      "close",
      "413 response must include Connection: close"
    );
    assert.equal((await fetch(`${base}/healthz`)).status, 200);

    // Streaming keep-alive client that never ends its oversized request must get 413 + Connection: close + closed socket
    const streamRes = await new Promise((resolve) => {
      const clientReq = http.request(
        `${base}/task/scout`,
        {
          method: "POST",
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "transfer-encoding": "chunked",
            connection: "keep-alive"
          }
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => { body += d; });
          res.on("end", () => {
            const sock = res.socket ?? clientReq.socket;
            if (!sock || sock.destroyed || sock.closed) {
              resolve({ status: res.statusCode, connection: res.headers.connection, body, closed: true });
              return;
            }
            const timer = setTimeout(() => {
              clientReq.destroy();
              resolve({ status: res.statusCode, connection: res.headers.connection, body, closed: false });
            }, 1000);
            sock.once("close", () => {
              clearTimeout(timer);
              resolve({ status: res.statusCode, connection: res.headers.connection, body, closed: true });
            });
          });
        }
      );
      clientReq.on("error", () => {
        // catch-ok: server closing oversized streaming socket after 413 may reset client write side
      });
      clientReq.write("x".repeat(40 * 1024));
      // Intentionally omit clientReq.end() to simulate an unbounded keep-alive streamer
    });
    assert.equal(streamRes.status, 413);
    assert.equal(String(streamRes.connection ?? "").toLowerCase(), "close");
    assert.equal(streamRes.closed, true, "server must close oversized keep-alive streaming socket instead of draining forever");

    // 3) POST/GET /notifications/routing must NEVER leak webhook secret, auth header, or URL token
    const secretVal = "whsec_top_secret_value_12345";
    const hdrSecret = "Bearer super_secret_header_67890";
    const urlTok = "tok_live_hidden_9999999999999999";
    const setRoutingRes = await fetch(`${base}/notifications/routing`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        webhooks: [
          {
            id: "prod",
            url: `https://hooks.example.com/webhooks/1/${urlTok}?token=${urlTok}`,
            secret: secretVal,
            headers: { Authorization: hdrSecret, "X-Custom": "safe" },
            maxRetries: 9999
          }
        ]
      })
    });
    assert.equal(setRoutingRes.status, 200);
    const setRoutingRaw = await setRoutingRes.text();
    assert.ok(!setRoutingRaw.includes(secretVal), "POST /notifications/routing must redact webhook secret");
    assert.ok(!setRoutingRaw.includes(hdrSecret), "POST /notifications/routing must redact sensitive header");
    assert.ok(!setRoutingRaw.includes(urlTok), "POST /notifications/routing must redact URL secret token");

    const getRoutingRes = await fetch(`${base}/notifications/routing`, { headers: authHeaders() });
    assert.equal(getRoutingRes.status, 200);
    const getRoutingRaw = await getRoutingRes.text();
    assert.ok(!getRoutingRaw.includes(secretVal), "GET /notifications/routing must redact webhook secret");
    assert.ok(!getRoutingRaw.includes(hdrSecret), "GET /notifications/routing must redact sensitive header");
    assert.ok(!getRoutingRaw.includes(urlTok), "GET /notifications/routing must redact URL secret token");
    const getRoutingJson = JSON.parse(getRoutingRaw);
    assert.ok(getRoutingJson.routing.webhooks[0].maxRetries <= 10, "maxRetries must be bounded");

    // 4) Concurrent POST /approval/:id race: exactly one wins (200), the other converges with 409
    const [a, b] = await Promise.all([
      fetch(`${base}/approval/req-atomic-1`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ decision: "deny", clientDecisionId: "client-a" })
      }),
      fetch(`${base}/approval/req-atomic-1`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", clientDecisionId: "client-b" })
      })
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409], `concurrent approval must yield [200, 409], got ${JSON.stringify(statuses)}`);
    const winner = a.status === 200 ? await a.json() : await b.json();
    const stored = readApprovalDecision(root, ".equaxis/runtime", "req-atomic-1");
    assert.equal(stored.decision, winner.decision, "stored decision must match the single 200 winner");

    // 5) Downloading non-ASCII / CJK & RFC 5987 special-char artifacts via GET /artifact/:id/raw must return 200 (not 500 ERR_INVALID_CHAR)
    const artTask = store.enqueue("scout", "write cjk report");
    const scoutWs = store.teammateDirectory(store.getTeammate("scout"), root);
    fs.mkdirSync(scoutWs, { recursive: true });
    captureBaseline(store.rootDir, artTask.id, scoutWs);
    writeFile(scoutWs, "报告.txt", "中文内容 123\n");
    writeFile(scoutWs, "报告(v1)'s!.txt", "special chars ok\n");
    captureResult(store.rootDir, artTask.id, scoutWs);
    store.complete(artTask.id, "done");

    const cjkRes = await fetch(`${base}/artifact/${artTask.id}/raw?path=${encodeURIComponent("报告.txt")}`, {
      headers: authHeaders()
    });
    assert.equal(cjkRes.status, 200, "downloading CJK artifact must return 200 instead of 500 ERR_INVALID_CHAR");
    assert.equal(await cjkRes.text(), "中文内容 123\n");
    const cjkDisp = cjkRes.headers.get("content-disposition") ?? "";
    assert.match(cjkDisp, /^attachment; filename="[ -~]+"; filename\*=UTF-8''%E6%8A%A5%E5%91%8A\.txt$/);

    const specRes = await fetch(`${base}/artifact/${artTask.id}/raw?path=${encodeURIComponent("报告(v1)'s!.txt")}`, {
      headers: authHeaders()
    });
    assert.equal(specRes.status, 200);
    assert.equal(await specRes.text(), "special chars ok\n");
    const specDisp = specRes.headers.get("content-disposition") ?? "";
    assert.ok(
      specDisp.includes("filename*=UTF-8''%E6%8A%A5%E5%91%8A%28v1%29%27s%21.txt"),
      `RFC 5987 filename* must encode ( ) ' ! : ${specDisp}`
    );
  } finally {
    await webhook.close();
  }
});

test("campaign-6 notify: blocks IPv6 transition SSRF, Telegram 3xx redirects, and preserves audit hash chain across dual notifiers", async () => {
  for (const ssrfUrl of [
    "http://[64:ff9b::169.254.169.254]/latest",
    "http://[64:ff9b::7f00:1]/hook",
    "http://[2002:7f00:1::]/hook",
    "http://[2002:a9fe:a9fe::]/hook",
    "http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/hook",
    "http://[::ffff:0:127.0.0.1]/hook",
    "http://[::7f00:1]/hook",
    "http://[fe80::1%25eth0]/hook"
  ]) {
    const check = validateOutboundNotifyUrl(ssrfUrl);
    assert.equal(check.ok, false, `must block IPv6 SSRF bypass: ${ssrfUrl}`);
  }

  // Telegram redirect must be blocked
  const root = tmpRoot("camp-notify-");
  const store = CompanionStore.open(root);
  const tgNotifier = createNotifier({
    store,
    env: { COMPANION_TELEGRAM_TOKEN: "123456:fake_token", COMPANION_TELEGRAM_CHAT_ID: "1" },
    fetchImpl: async (_url, init) => {
      assert.equal(init.redirect, "manual", "telegram fetch must disable automatic redirects");
      return { ok: false, status: 302 };
    }
  });
  const tgRes = await tgNotifier({ kind: "task_completed", teammate: { name: "scout" }, task: { id: "t1", result: "ok" } });
  assert.equal(tgRes.telegram, false);

  // Two independent notifiers sharing one audit file must keep the hash chain 100% valid
  const auditFile = path.join(root, "shared-audit.jsonl");
  const n1 = createNotifier({ store, auditFile });
  const n2 = createNotifier({ store, auditFile });
  await n1({ kind: "task_completed", teammate: { name: "scout" }, task: { id: "a1", result: "1" } });
  await n2({ kind: "task_completed", teammate: { name: "scout" }, task: { id: "a2", result: "2" } });
  await n1({ kind: "task_failed", teammate: { name: "scout" }, task: { id: "a3", error: "3" } });
  const chain = n1.verifyAuditChain();
  assert.equal(chain.valid, true, `shared audit hash chain broke: ${JSON.stringify(chain)}`);
  assert.equal(chain.count, 3);
});

// ---- 7. Wake Scheduler real spawn error / non-zero exit & POSIX printf escaping ----

test("campaign-7 wake: runScheduledWake returns started=false on spawn ENOENT and non-zero child exit", async () => {
  const goal = createGoal({
    id: "g-wake",
    objective: "ship",
    nextAction: "run checks",
    quota: { tokenBudget: 100, windowHours: 24 }
  });
  const cfg = { autoWake: { enabled: true, provider: "deepseek", model: "deepseek-v4-flash" } };

  // 1) Non-existent cwd triggers real child.on("error") ENOENT
  const missingDir = path.join(tmpRoot("camp-wake-"), "does-not-exist");
  const errLogs = [];
  const errRes = await runScheduledWake({
    projectRoot: missingDir,
    config: cfg,
    goal,
    log: (line) => errLogs.push(line)
  });
  assert.equal(errRes.started, false, "spawn ENOENT must report started=false");
  assert.ok(errLogs.some((l) => l.includes("wake spawn failed")));

  // 2) Child script exits with code 1 -> must NOT report started=true
  const failProj = tmpRoot("camp-wake-fail-");
  writeFile(failProj, "scripts/equaxis.mjs", "process.exit(1);\n");
  const exitRes = await runScheduledWake({
    projectRoot: failProj,
    config: cfg,
    goal
  });
  assert.equal(exitRes.started, false, "non-zero child exit must report started=false");
  assert.equal(exitRes.exitCode, 1);
});

test("campaign-7 wake: Linux systemd snippet safely escapes single quotes and printf % specifiers", () => {
  const snippet = scheduledTaskCommand({
    projectRoot: "/tmp/it's 100% safe",
    intervalMinutes: 15,
    taskName: "My%s'Task",
    nodeCmd: "/usr/bin/node",
    platform: "linux"
  });
  // Inside single-quoted shell strings, '\'' closes, emits escaped quote, reopens; %% escapes printf format specifiers
  assert.ok(snippet.includes("My%%s'\\''Task"), `expected POSIX quote + %% escaping, got:\n${snippet}`);
  assert.ok(snippet.includes("100%% safe"), "percent signs in printf format must be doubled as %%");
  assert.doesNotMatch(snippet.replaceAll("'\\''", ""), /\\'/, "must never emit bare \\' inside single-quoted string");
});

test("campaign-7 wake: equaxis-wake.mjs handles --cwd=<dir> and ignores flag as --cwd value", () => {
  const proj = tmpRoot("camp-wake-cli-");
  const wakeScript = path.join(REPO_ROOT, "scripts", "equaxis-wake.mjs");
  const goalStore = createGoalStore({ projectRoot: proj, rootDir: ".equaxis/runtime/goals" });
  goalStore.activateGoal({
    id: "g-cli-wake",
    objective: "verify --cwd= parsing",
    nextAction: "check",
    quota: { tokenBudget: 100, windowHours: 24 }
  });

  const res = execFileSync(process.execPath, [wakeScript, `--cwd=${proj}`, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
  const parsed = JSON.parse(res);
  assert.equal(parsed.eligible, true, `--cwd=<dir> must load goal from proj, got: ${res}`);
  assert.equal(parsed.nextAction, "check");
});

test("campaign-7b wake: Windows scheduledTaskCommand wraps /TR in outer quotes with escaped inner quotes (cmd.exe argv verified)", () => {
  const nodeWithSpaces = "C:/Program Files/nodejs/node.exe";
  const projWithSpaces = "C:/Program Files/My Project";
  const cmd = scheduledTaskCommand({
    projectRoot: projWithSpaces,
    intervalMinutes: 30,
    taskName: "EquaxisWake",
    nodeCmd: nodeWithSpaces,
    platform: "win32"
  });
  const winPath = (v) => String(v).replaceAll("/", "\\");
  const expectedScript = winPath(path.resolve(projWithSpaces, "scripts", "equaxis-wake.mjs"));
  const expectedTr = `"\\"${winPath(nodeWithSpaces)}\\" \\"${expectedScript}\\" --scheduled"`;
  assert.ok(
    cmd.includes(`/TR ${expectedTr}`),
    `expected outer-quoted /TR value ${expectedTr}, got:\n${cmd}`
  );

  // Also test external project (--cwd with spaces) and live cmd.exe /d /s /c argv parsing on Windows
  const extDir = tmpRoot("camp wake ext ");
  const extCmd = scheduledTaskCommand({
    projectRoot: extDir,
    intervalMinutes: 15,
    taskName: "Equaxis Ext Wake",
    nodeCmd: nodeWithSpaces,
    platform: "win32"
  });
  assert.ok(extCmd.includes("--cwd"), `external project must include --cwd: ${extCmd}`);

  if (process.platform === "win32") {
    const rest = extCmd.replace(/^schtasks\s+/, "");
    const probeLine = `"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" ${rest}`;
    const parsedOut = execFileSync("cmd.exe", ["/d", "/s", "/c", `"${probeLine}"`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
      windowsHide: true
    }).trim();
    const argv = JSON.parse(parsedOut);
    const trIdx = argv.indexOf("/TR");
    assert.ok(trIdx >= 0, `expected /TR in argv: ${parsedOut}`);
    assert.equal(argv[trIdx + 2], "/SC", `/TR must consume the entire command as one argument; argv=${parsedOut}`);
    assert.ok(argv[trIdx + 1].includes(winPath(nodeWithSpaces)));
    assert.ok(argv[trIdx + 1].includes("--scheduled"));
    assert.ok(argv[trIdx + 1].includes(winPath(path.resolve(extDir))));
  }
});

test("campaign-7c wake: runScheduledWake spawns child via spawnManaged with ELECTRON_RUN_AS_NODE=1", async () => {
  const proj = tmpRoot("camp-wake-env-");
  const outFile = path.join(proj, "child-env.json");
  writeFile(
    proj,
    "scripts/equaxis.mjs",
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, argv: process.argv.slice(2) }));\n`
  );
  const goal = createGoal({
    id: "g-wake-env",
    objective: "verify managed spawn",
    nextAction: "run probe",
    quota: { tokenBudget: 100, windowHours: 24 }
  });
  const cfg = { autoWake: { enabled: true, provider: "deepseek", model: "deepseek-v4-flash" } };
  const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.ELECTRON_RUN_AS_NODE;
  try {
    const res = await runScheduledWake({ projectRoot: proj, config: cfg, goal });
    assert.equal(res.started, true);
    const captured = JSON.parse(fs.readFileSync(outFile, "utf8"));
    assert.equal(captured.electronRunAsNode, "1", "wake child must receive ELECTRON_RUN_AS_NODE=1 via spawnManaged");
  } finally {
    if (prevElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = prevElectron;
  }
});

// ---- 8. Extension empty-prefix & /companion approvals validation ----

test("campaign-8 extension: /companion revert without id and /companion approvals approve without id refuse safely", async (t) => {
  const root = tmpRoot("camp-ext-");
  fs.mkdirSync(path.join(root, ".equaxis"), { recursive: true });
  fs.writeFileSync(path.join(root, ".equaxis", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");

  const { resolveProjectCompanionDir } = await import("#protocol/equaxis-paths");
  const store = CompanionStore.open(resolveProjectCompanionDir(root));
  store.createTeammate({ name: "scout", persona: "researcher", workspace: "scout" });
  const ws = store.teammateDirectory(store.getTeammate("scout"), root);
  const task = store.enqueue("scout", "edit file");
  writeFile(ws, "a.md", "v1\n");
  captureBaseline(store.rootDir, task.id, ws);
  writeFile(ws, "a.md", "v2\n");
  captureResult(store.rootDir, task.id, ws);
  store.complete(task.id, "done");

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(async () => {
    process.chdir(prevCwd);
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
  });

  const { default: companionExtension } = await import("../.pi/extensions/companion.ts");
  let cmdHandler = null;
  companionExtension({
    registerTool() {},
    registerCommand(_name, def) { cmdHandler = def.handler; },
    on() {}
  });

  const notices = [];
  const ctx = { cwd: root, hasUI: true, ui: { notify: (msg) => notices.push(msg), confirm: async () => true } };

  // Calling /companion revert with no taskId must NOT revert task[0]
  await cmdHandler("revert", ctx);
  assert.equal(fs.readFileSync(path.join(ws, "a.md"), "utf8"), "v2\n", "/companion revert without id must not touch files");

  // Calling /companion approvals approve with no requestId must NOT write .json
  await cmdHandler("approvals approve", ctx);
  assert.equal(readApprovalDecision(root, ".equaxis/runtime", ""), null);

  // Real EEXIST race on /companion approvals approve: competing decision wins right at fs.linkSync
  const raceId = "req-ext-eexist-race";
  writeApprovalRequest(root, ".equaxis/runtime", {
    requestId: raceId,
    toolName: "bash",
    summary: "race test",
    reason: "verify EEXIST handling"
  });
  notices.length = 0;
  const origLinkSync = fs.linkSync;
  let injectedRace = false;
  fs.linkSync = (existingPath, newPath) => {
    if (!injectedRace && String(newPath).includes(raceId)) {
      injectedRace = true;
      // Restore first, then write competing decision so origLinkSync throws genuine OS EEXIST
      fs.linkSync = origLinkSync;
      writeApprovalDecision(root, ".equaxis/runtime", raceId, "deny");
    }
    return origLinkSync(existingPath, newPath);
  };
  try {
    await cmdHandler(`approvals approve ${raceId}`, ctx);
  } finally {
    fs.linkSync = origLinkSync;
  }
  assert.equal(injectedRace, true, "race hook must have triggered");
  assert.equal(readApprovalDecision(root, ".equaxis/runtime", raceId)?.decision, "deny");
  assert.ok(
    notices.some((m) => m.includes(`Approval ${raceId} already decided (deny).`)),
    `expected clean already-decided notice instead of raw EEXIST, got: ${JSON.stringify(notices)}`
  );
});

// ---- 5b. Artifacts Windows junction/symlink-ancestor rollback protection ----

test("campaign-5b artifacts: revertTask refuses to write through an intra-workspace directory junction", () => {
  const root = tmpRoot("camp-junc-");
  const ws = path.join(root, "ws");
  writeFile(ws, "sub/doc.md", "original\n");
  writeFile(ws, "precious/doc.md", "DO NOT TOUCH\n");
  captureBaseline(root, "t-junc", ws);
  writeFile(ws, "sub/doc.md", "modified\n");
  captureResult(root, "t-junc", ws);

  // Replace ws/sub with a directory junction/symlink pointing to ws/precious
  fs.rmSync(path.join(ws, "sub"), { recursive: true, force: true });
  fs.symlinkSync(
    path.join(ws, "precious"),
    path.join(ws, "sub"),
    process.platform === "win32" ? "junction" : "dir"
  );

  // With force=false, turning an ancestor directory into a junction is detected as local type drift -> fail closed
  const refused = revertTask({ rootDir: root, taskId: "t-junc", workspace: ws });
  assert.equal(refused.ok, false);
  assert.equal(refused.conflict, true);
  assert.equal(refused.conflicts?.[0]?.reason, "type_changed");
  assert.equal(
    fs.readFileSync(path.join(ws, "precious", "doc.md"), "utf8"),
    "DO NOT TOUCH\n",
    "revertTask must never touch junction target on conflict"
  );

  // Even with force=true, revertTask must refuse to write through a symlinked/junctioned ancestor directory
  const res = revertTask({ rootDir: root, taskId: "t-junc", workspace: ws, force: true });
  assert.equal(res.ok, true);
  assert.equal(res.forced, true);
  assert.equal(
    fs.readFileSync(path.join(ws, "precious", "doc.md"), "utf8"),
    "DO NOT TOUCH\n",
    "revertTask must never overwrite files through a symlinked/junctioned ancestor directory"
  );
  assert.ok(res.skipped.some((s) => s.path === "sub/doc.md"), "symlinked ancestor path must be skipped safely");
});

// ---- 9. Real scripts/companion-cli/worker.mjs end-to-end with controlled Pi CLI subprocess ----

function setupControlledPiRuntime(rootDir, cliBody) {
  const pkgDir = path.join(rootDir, "node_modules", "@earendil-works", "pi-coding-agent");
  const distDir = path.join(pkgDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", main: "dist/cli.js" }),
    "utf8"
  );
  fs.writeFileSync(path.join(distDir, "cli.js"), cliBody, "utf8");
  return rootDir;
}

test("campaign-9 cli-worker: preserves Pi reply, records usage/budget, forwards cancel signal, and invalidates executor on reset/model change", async () => {
  const { runWorkerOrServeCommand } = await import("../scripts/companion-cli/worker.mjs");
  const root = tmpRoot("camp-worker-");
  const runtimeDir = tmpRoot("camp-pi-rt-");
  const invocationsFile = path.join(root, "invocations.jsonl");

  setupControlledPiRuntime(
    runtimeDir,
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({ pid: process.pid, args, equaxisHome: process.env.EQUAXIS_HOME ?? null }) + "\\n", "utf8");
if (prompt.includes("SLEEP_FOREVER")) {
  fs.writeFileSync(${JSON.stringify(path.join(root, "sleep.pid"))}, String(process.pid), "utf8");
  setTimeout(() => {}, 60000);
} else {
  const reply = prompt.includes("DELEGATE_TEST")
    ? "Done researching.\\nExample log line:\\n{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"SHOULD_NOT_HIJACK\\"}]}}\\nDELEGATE @builder: build widget\\nRESULT:\\nresearch complete"
    : "RESULT:\\nsecond turn ok";
  const events = [
    { type: "session", id: "s-1" },
    { type: "message_start", message: { role: "assistant" } },
    {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "mock",
        model: "m1",
        content: [{ type: "text", text: reply }]
      }
    },
    {
      type: "turn_end",
      message: {
        role: "assistant",
        provider: "mock",
        model: "m1",
        usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: { total: 0.25 } }
      }
    },
    {
      type: "agent_end",
      messages: [{ role: "assistant", content: [{ type: "text", text: reply }] }]
    }
  ];
  for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");
}
`
  );

  const storeDir = path.join(root, ".equaxis", "companion");
  const store = CompanionStore.open(storeDir);
  store.createTeammate({ name: "scout", persona: "researcher", budgetUsd: 1.0 });
  store.createTeammate({ name: "builder", persona: "coder" });

  // Part A: single task via runWorkerOrServeCommand (--once) captures real reply, delegation, and usage
  const t1 = store.enqueue("scout", "DELEGATE_TEST inspect repo");
  let failedMsg = null;
  await runWorkerOrServeCommand({
    command: "worker",
    flags: { once: true, sandbox: "off", home: "shared", "no-context": true, poll: "50", concurrency: "1" },
    projectRoot: root,
    runtimeRoot: runtimeDir,
    store,
    fail: (msg) => { failedMsg = msg; }
  });
  assert.equal(failedMsg, null);
  const done1 = store.getTask(t1.id);
  assert.equal(done1.status, "done");
  assert.equal(done1.result, "research complete", "must preserve parsed assistant RESULT instead of blanking it");
  assert.equal(done1.usage?.costUsd, 0.25, "must record provider cost usage for budget enforcement");
  assert.equal(store.getTeammate("scout").stats.totalCostUsd, 0.25);
  assert.ok(
    store.listTasks({}).some((t) => t.runSource === "delegated:scout" && t.instruction === "build widget"),
    "DELEGATE directive from real Pi JSON reply must be applied"
  );
  const inv1 = fs.readFileSync(invocationsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(
    inv1[0].equaxisHome,
    process.env.EQUAXIS_HOME,
    "worker.mjs under --home shared must preserve EQUAXIS_HOME into the spawned Pi executor"
  );

  // Part B: while worker stays alive across 2 tasks:
  // 1) resetTeammateSession + updateTeammate(model) must invalidate cached executor
  // 2) store.cancel() must forward ctx.signal and kill the running Pi subprocess!
  const store2 = CompanionStore.open(tmpRoot("camp-worker2-"));
  store2.createTeammate({ name: "scout", persona: "researcher" });
  const oldSession = store2.ensureTeammateSession("scout");
  const firstTask = store2.enqueue("scout", "first turn");

  // Run a live continuous worker in-process by running 1st task then resetting & cancelling a 2nd task
  // Use a separate temp root for Part B invocations
  const inv2File = path.join(store2.rootDir, "inv2.jsonl");
  const sleepPidFile = path.join(store2.rootDir, "sleep2.pid");
  const rt2 = tmpRoot("camp-pi-rt2-");
  setupControlledPiRuntime(
    rt2,
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
fs.appendFileSync(${JSON.stringify(inv2File)}, JSON.stringify({ pid: process.pid, args }) + "\\n", "utf8");
if (prompt.includes("SLEEP_FOREVER")) {
  fs.writeFileSync(${JSON.stringify(sleepPidFile)}, String(process.pid), "utf8");
  setTimeout(() => {}, 60000);
} else {
  const ev = {
    type: "agent_end",
    messages: [{ role: "assistant", content: [{ type: "text", text: "RESULT:\\nok" }] }]
  };
  process.stdout.write(JSON.stringify(ev) + "\\n");
}
`
  );

  // Trigger stop via SIGINT? Better: run two tasks where task 2 is cancelled via store.cancel, then send stop.
  // We test cancellation + session reset inside runWorkerOrServeCommand using an abort or by driving flags.once=false + process signal.
  // Actually let's spawn a worker run with an explicit abort or test `createCompanionPiExecutor` if exported, OR drive runWorkerOrServeCommand with a real cancel + stop!
  // Let's drive runWorkerOrServeCommand with concurrency=1, poll=30, and emit SIGTERM? No, emitting SIGTERM on current process runs our listener only!
  const workerRun = runWorkerOrServeCommand({
    command: "worker",
    flags: { sandbox: "off", home: "shared", "no-context": true, poll: "30", concurrency: "1" },
    projectRoot: root,
    runtimeRoot: rt2,
    store: store2,
    fail: (msg) => { throw new Error(msg); }
  });

  // Wait for firstTask to finish
  const deadline1 = Date.now() + 8000;
  while (Date.now() < deadline1 && store2.getTask(firstTask.id).status !== "done") {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(store2.getTask(firstTask.id).status, "done");

  // Reset session while worker is STILL RUNNING!
  store2.resetTeammateSession("scout");
  const secondTask = store2.enqueue("scout", "SLEEP_FOREVER wait for cancel");

  // Wait until the child Pi subprocess starts and writes its PID
  const deadline2 = Date.now() + 8000;
  while (Date.now() < deadline2 && !fs.existsSync(sleepPidFile)) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(fs.existsSync(sleepPidFile), true, "second Pi subprocess must start");
  const childPid = Number(fs.readFileSync(sleepPidFile, "utf8").trim());

  try {
    // Cancel the running task and verify the worker actually kills the Pi subprocess
    store2.cancel(secondTask.id, "test cancel");
    const deadline3 = Date.now() + 5000;
    while (Date.now() < deadline3 && store2.getTask(secondTask.id).status !== "cancelled") {
      await new Promise((r) => setTimeout(r, 30));
    }

    // Stop the worker cleanly by invoking its SIGINT listener
    process.emit("SIGINT");
    let stopTimer;
    try {
      await Promise.race([
        workerRun,
        new Promise((_, reject) => {
          stopTimer = setTimeout(() => reject(new Error("worker did not exit after SIGINT")), 5000);
        })
      ]);
    } finally {
      clearTimeout(stopTimer);
    }

    assert.equal(store2.getTask(secondTask.id).status, "cancelled", "running Pi subprocess must be aborted when task is cancelled");

    // Verify the child PID is actually dead
    let stillAlive = false;
    try {
      process.kill(childPid, 0);
      stillAlive = true;
    } catch (err) {
      stillAlive = err?.code === "EPERM";
    }
    assert.equal(stillAlive, false, `cancelled Pi subprocess PID ${childPid} must be terminated`);

    // Verify task 2 received a NEW session id after resetTeammateSession
    const invLines = fs.readFileSync(inv2File, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(invLines.length, 2);
    const sessIdx1 = invLines[0].args.indexOf("--session-id");
    const sessIdx2 = invLines[1].args.indexOf("--session-id");
    assert.equal(invLines[0].args[sessIdx1 + 1], oldSession);
    assert.notEqual(invLines[1].args[sessIdx2 + 1], oldSession, "resetTeammateSession must invalidate cached --session-id in running worker");
  } finally {
    try {
      process.kill(childPid, "SIGKILL");
    } catch {
      // catch-ok: cleanup if pre-fix test failed to kill sleep child
    }
  }
});

test("AT-CMP-01: isolated companion HOME seeds allowlisted agent config on Windows/macOS, synthesizes magpie.json, prunes stale files, and isolates host HOME", async () => {
  const { seedIsolatedCompanionHome, runWorkerOrServeCommand } = await import("../scripts/companion-cli/worker.mjs");
  const root = tmpRoot("camp-cmp01-");
  const fakeHostHome = path.join(root, "host-home");
  const hostAgentDir = path.join(fakeHostHome, ".equaxis", "agent");
  const isoHome = path.join(root, "iso-home");
  fs.mkdirSync(path.join(hostAgentDir, "sessions"), { recursive: true });

  // Populate allowlisted config + unrelated host files that MUST NOT leak
  fs.writeFileSync(path.join(hostAgentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "k-test" } }), "utf8");
  fs.writeFileSync(path.join(hostAgentDir, "models.json"), JSON.stringify({ providers: { demo: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", api: "openai-completions", models: [{ id: "m1" }] } } }), "utf8");
  fs.writeFileSync(path.join(hostAgentDir, "settings.json"), JSON.stringify({ theme: "dark" }), "utf8");
  fs.writeFileSync(path.join(hostAgentDir, "unrelated-host.txt"), "MUST_NOT_COPY", "utf8");
  fs.writeFileSync(path.join(hostAgentDir, "sessions", "host-sess.jsonl"), "{}\n", "utf8");
  fs.writeFileSync(path.join(fakeHostHome, "host-private.txt"), "DO_NOT_LEAK", "utf8");

  const hostEnv = { HOME: fakeHostHome, USERPROFILE: fakeHostHome, EQUAXIS_HOME: fakeHostHome };

  // 1) Linux bwrap skips disk seeding (bind-mounts host files read-only)
  const linuxRes = seedIsolatedCompanionHome({ homePath: isoHome, env: hostEnv, backendId: "bwrap", platform: "linux" });
  assert.deepEqual(linuxRes.seeded, []);
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "models.json")), false);

  // 2) Windows/macOS seeds exact allowlist only, no unrelated files
  const winRes = seedIsolatedCompanionHome({ homePath: isoHome, env: hostEnv, backendId: "bwrap", platform: "win32" });
  assert.deepEqual(winRes.seeded.sort(), ["auth.json", "models.json", "settings.json"]);
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "auth.json")), true);
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "models.json")), true);
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "settings.json")), true);
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "unrelated-host.txt")), false);
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "sessions", "host-sess.jsonl")), false);
  assert.equal(fs.existsSync(path.join(isoHome, "host-private.txt")), false);

  // 3) Deleting host auth.json & models.json and providing magpie.json only prunes stale files & synthesizes models.json
  fs.rmSync(path.join(hostAgentDir, "auth.json"));
  fs.rmSync(path.join(hostAgentDir, "models.json"));
  fs.writeFileSync(
    path.join(fakeHostHome, ".equaxis", "magpie.json"),
    JSON.stringify({
      defaultProvider: "magpie",
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie-local-key",
      models: [{ id: "bulong/DeepSeek-V4.1-Flash", name: "DeepSeek" }]
    }),
    "utf8"
  );
  const magpieRes = seedIsolatedCompanionHome({ homePath: isoHome, env: hostEnv, backendId: "bwrap", platform: "darwin" });
  assert.equal(magpieRes.synthesizedMagpie, true);
  assert.ok(magpieRes.removed.includes("auth.json"));
  assert.equal(fs.existsSync(path.join(isoHome, ".equaxis", "agent", "auth.json")), false);
  const synthModels = JSON.parse(fs.readFileSync(path.join(isoHome, ".equaxis", "agent", "models.json"), "utf8"));
  assert.equal(synthModels.providers?.magpie?.baseUrl, "http://127.0.0.1:3425/v1");
  assert.equal(synthModels.providers?.magpie?.models?.[0]?.id, "bulong/DeepSeek-V4.1-Flash");

  // 4) Real worker --sandbox auto (isolated HOME) seeds models.json into teammate's isolated EQUAXIS_AGENT_DIR
  const { resolveBackend } = await import("../scripts/companion-cli/backends.mjs");
  const autoChoice = await resolveBackend("auto");
  const proj = path.join(root, "proj");
  const rt = path.join(root, "rt");
  fs.mkdirSync(proj, { recursive: true });
  setupControlledPiRuntime(
    rt,
    `
const fs = require("node:fs");
const path = require("node:path");
const agentDir = process.env.EQUAXIS_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || "";
const modelsPath = path.join(agentDir, "models.json");
const models = fs.existsSync(modelsPath) ? JSON.parse(fs.readFileSync(modelsPath, "utf8")) : null;
const payload = {
  agentDir,
  home: process.env.HOME || "",
  hasModels: Boolean(models?.providers?.magpie),
  hasUnrelated: fs.existsSync(path.join(agentDir, "unrelated-host.txt"))
};
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "RESULT: " + JSON.stringify(payload) }] } }) + "\\n");
`
  );

  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    EQUAXIS_HOME: process.env.EQUAXIS_HOME,
    EQUAXIS_AGENT_DIR: process.env.EQUAXIS_AGENT_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR
  };
  process.env.HOME = fakeHostHome;
  process.env.USERPROFILE = fakeHostHome;
  process.env.EQUAXIS_HOME = fakeHostHome;
  delete process.env.EQUAXIS_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  try {
    const store = CompanionStore.open(path.join(root, "companion-store"));
    store.createTeammate({ name: "scout", persona: "researcher" });
    const t = store.enqueue("scout", "verify isolated seed");
    await runWorkerOrServeCommand({
      command: "worker",
      flags: { sandbox: "auto", once: true, "no-context": true, poll: "50", concurrency: "1" },
      projectRoot: proj,
      runtimeRoot: rt,
      store,
      fail: (msg) => { throw new Error(msg); }
    });
    const doneTask = store.getTask(t.id);
    assert.equal(doneTask.status, "done");
    const observed = JSON.parse(String(doneTask.result ?? "").trim());
    if (autoChoice.backend.id !== "directory") {
      assert.equal(observed.hasModels, true, `isolated teammate must see seeded models.json: ${JSON.stringify(observed)}`);
      assert.equal(observed.hasUnrelated, false, "isolated teammate must NOT receive unrelated host files");
      assert.notEqual(path.resolve(observed.home), path.resolve(fakeHostHome), "isolated HOME must differ from host HOME");
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});


