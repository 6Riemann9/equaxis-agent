import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { createBoardStore, resolveSwarmDir } from "../src/swarm/board-store.mjs";
import { createRosterStore } from "../src/swarm/roster-store.mjs";
import { createSwarmManager } from "../src/swarm/swarm-manager.mjs";
import { guardWorktreeBeforeKill } from "../src/swarm/worktree-ops.mjs";
import { executeCrossRepoRefactor } from "../src/swarm/multi-repo-orchestrator.mjs";
import { executeSwarmWorkflowDag, parseAndValidateWorkflowDag } from "../src/swarm/workflow-dag.mjs";
import { createPiJsonExecutor } from "../src/subagent-executor.mjs";
import { SubagentRuntime, classifyRetryFailure } from "../src/subagent-runtime.mjs";
import { createTaskStore } from "../src/task-store.mjs";

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
}

function initTempGitRepo(dir, files = { "README.md": "# demo\n" }) {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.email", "campaign@equaxis.local"]);
  runGit(dir, ["config", "user.name", "Campaign Test"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "chore: initial commit"]);
  return dir;
}

function createFakeManagedSessions({ onEnsure, onPrompt } = {}) {
  const active = new Map();
  const listeners = [];
  return {
    active,
    ensureManagedSession: async (opts) => {
      if (onEnsure) await onEnsure(opts);
      const rec = {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        sessionFile: opts.sessionFile ?? null,
        status: "ready",
        isRunning: false,
        env: opts.env ?? {}
      };
      active.set(opts.sessionId, rec);
      return rec;
    },
    listManagedSessions: ({ sessionId } = {}) => {
      if (sessionId) {
        const hit = active.get(sessionId);
        return hit ? [hit] : [];
      }
      return [...active.values()];
    },
    promptManagedSession: async (opts) => {
      const rec = active.get(opts.sessionId);
      if (rec) rec.isRunning = true;
      if (onPrompt) await onPrompt(opts, rec);
      return { ok: true };
    },
    abortManagedSession: async ({ sessionId }) => {
      const rec = active.get(sessionId);
      if (rec) rec.isRunning = false;
      return { ok: true };
    },
    stopManagedSession: async ({ sessionId }) => {
      active.delete(sessionId);
      return { ok: true };
    },
    setManagedSessionModel: async () => ({ ok: true }),
    emit: (ev) => {
      for (const fn of listeners) fn(ev);
    },
    onEvent: (fn) => listeners.push(fn)
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function spawnNodeScript(code, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (codeExit) => {
      if (codeExit === 0) resolve({ stdout, stderr });
      else reject(new Error(`child exited ${codeExit}: ${stderr || stdout}`));
    });
  });
}

test("Defect 1: post-merge killWorker guards new uncommitted/committed work, allows clean squash kill, and clean unmerged kill cleans empty branch for recreation", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-def1-"));
  const repo = initTempGitRepo(path.join(base, "repo"), { "app.txt": "v1\n" });
  const prevHome = process.env.EQUAXIS_HOME;
  const isoHome = path.join(base, "home");
  process.env.EQUAXIS_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const sessions = createFakeManagedSessions();
  const mgr = createSwarmManager({ projectRoot: repo, sessions });
  t.after(async () => mgr.dispose());

  // (a) Spawn worker w1 in worktree, commit/merge feature A, then make new work in worktree
  const addRes = await mgr.add({ swarmId: "d1", name: "w1", brief: "feature A", workspace: "worktree" });
  const w1Path = addRes.added[0].worktreePath;
  fs.writeFileSync(path.join(w1Path, "feature-a.txt"), "feature A\n", "utf8");
  const mergeRes = await mgr.worktreeMerge({ swarmId: "d1", name: "w1", autoCommit: true });
  assert.equal(mergeRes.merged, true);

  // New uncommitted edit after merge MUST block non-force kill
  fs.writeFileSync(path.join(w1Path, "feature-b.txt"), "uncommitted feature B\n", "utf8");
  await assert.rejects(
    () => mgr.killWorker({ swarmId: "d1", name: "w1", force: false }),
    (err) => err?.code === "EDIRTYWORKTREE" && err?.statusCode === 409
  );
  assert.equal(fs.existsSync(path.join(w1Path, "feature-b.txt")), true, "uncommitted work must not be deleted");

  // Commit feature B on worker branch (clean worktree, but new unmerged commit after merge) MUST ALSO block non-force kill
  runGit(w1Path, ["add", "feature-b.txt"]);
  runGit(w1Path, ["commit", "-m", "feat: B"]);
  await assert.rejects(
    () => mgr.killWorker({ swarmId: "d1", name: "w1", force: false }),
    (err) => err?.code === "EDIRTYWORKTREE" && err?.statusCode === 409
  );

  // Fail-closed rev-list: invalid/nonexistent baseBranch MUST NOT fail open as 0 unmerged commits
  const badBaseGuard = await guardWorktreeBeforeKill({
    projectRoot: repo,
    worktreePath: w1Path,
    branch: "swarm/d1/w1",
    baseBranch: "refs/heads/nonexistent-base",
    force: false
  });
  assert.equal(badBaseGuard.allowed, false, "guardWorktreeBeforeKill must fail closed when git rev-list fails");

  // Force kill cleans up w1
  await mgr.killWorker({ swarmId: "d1", name: "w1", force: true });

  // (b) Squash merge with NO subsequent changes MUST allow clean non-force kill
  const addW2 = await mgr.add({ swarmId: "d1", name: "w2", brief: "squash task", workspace: "worktree" });
  fs.writeFileSync(path.join(addW2.added[0].worktreePath, "squash.txt"), "squash\n", "utf8");
  const sqRes = await mgr.worktreeMerge({ swarmId: "d1", name: "w2", mode: "squash", autoCommit: true });
  assert.equal(sqRes.merged, true);
  const killW2 = await mgr.killWorker({ swarmId: "d1", name: "w2", force: false });
  assert.equal(killW2.killed, true);

  // (c) Clean worker with zero edits killed with force:false MUST delete empty branch so recreating same name succeeds
  await mgr.add({ swarmId: "d1", name: "w3", brief: "no-op", workspace: "worktree" });
  const killW3 = await mgr.killWorker({ swarmId: "d1", name: "w3", force: false });
  assert.equal(killW3.killed, true);
  const branchesAfterKill = runGit(repo, ["branch", "--list", "swarm/d1/w3"]).trim();
  assert.equal(branchesAfterKill, "", "empty unmerged branch must be cleaned on clean kill");
  const recreated = await mgr.add({ swarmId: "d1", name: "w3", brief: "retry same name", workspace: "worktree" });
  assert.equal(recreated.ok, true);
  await mgr.killWorker({ swarmId: "d1", name: "w3", force: true });
});

test("Defect 2: multi-process concurrent board.jsonl and roster.json writes maintain strict monotonic seq and zero lost updates", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-def2-"));
  const repo = path.join(base, "proj");
  fs.mkdirSync(repo, { recursive: true });
  const isoHome = path.join(base, "home");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const boardUrl = pathToFileURL(path.resolve("src/swarm/board-store.mjs")).href;
  const rosterUrl = pathToFileURL(path.resolve("src/swarm/roster-store.mjs")).href;

  // (a) 4 real child processes each append 10 board messages concurrently
  await Promise.all(
    [1, 2, 3, 4].map((workerIdx) =>
      spawnNodeScript(
        `
        import { createBoardStore } from ${JSON.stringify(boardUrl)};
        const board = createBoardStore({ projectRoot: ${JSON.stringify(repo)}, swarmId: "conc" });
        for (let i = 1; i <= 10; i++) {
          board.appendMessage({ agent: "w${workerIdx}", text: "@coordinator msg-${workerIdx}-" + i });
        }
        `,
        { EQUAXIS_HOME: isoHome }
      )
    )
  );

  const board = createBoardStore({ projectRoot: repo, swarmId: "conc" });
  const readRes = board.readBoard({ since: 0, limit: 200 });
  assert.equal(readRes.total, 40, `expected 40 messages, got ${readRes.total}`);
  const seqs = readRes.messages.map((m) => m.seq);
  assert.equal(new Set(seqs).size, 40, `duplicate seq numbers detected: ${JSON.stringify(seqs)}`);
  assert.deepEqual(seqs, Array.from({ length: 40 }, (_, i) => i + 1));

  // (b) 4 real child processes concurrently upsert distinct members & add costs to roster.json
  await Promise.all(
    [1, 2, 3, 4].map((workerIdx) =>
      spawnNodeScript(
        `
        import { createRosterStore, createMemberRecord } from ${JSON.stringify(rosterUrl)};
        const store = createRosterStore({ projectRoot: ${JSON.stringify(repo)}, swarmId: "conc" });
        store.upsertMember(createMemberRecord({ name: "p${workerIdx}", cwd: ${JSON.stringify(repo)}, state: "working" }));
        for (let i = 0; i < 5; i++) {
          store.addMemberCost("p${workerIdx}", 0.1);
        }
        `,
        { EQUAXIS_HOME: isoHome }
      )
    )
  );

  const store = createRosterStore({ projectRoot: repo, swarmId: "conc" });
  store.load();
  const workerNames = store.listWorkers({ includeKilled: true }).map((w) => w.name).sort();
  assert.deepEqual(workerNames, ["p1", "p2", "p3", "p4"], "no worker member may be clobbered by concurrent writes");
  assert.equal(store.getRoster().totalCostUsd, 2, "all 20 concurrent cost increments (2.0 USD) must be preserved");
});

test("Defect 3: Swarm DAG deferred workers activate when upstream finishes mid-batch, and worker_cost_brake/coordinator exit clear pendingStart", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-def3-"));
  const repo = path.join(base, "proj");
  fs.mkdirSync(repo, { recursive: true });
  const isoHome = path.join(base, "home");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  let mgr;
  const sessions = createFakeManagedSessions({
    onEnsure: async (opts) => {
      if (opts.sessionId.includes("pipe-2")) {
        // Delay pipe-2 spawn long enough for pipe-1 to finish completely during batch add()
        await new Promise((r) => setTimeout(r, 80));
      }
    },
    onPrompt: async (opts, rec) => {
      if (opts.sessionId.includes("pipe-1")) {
        // pipe-1 finishes immediately while pipe-2 is still in ensureManagedSession
        setTimeout(async () => {
          await mgr.postMessage({ swarmId: "dag1", agent: "pipe-1", text: "@coordinator [done] pipe-1 ready" });
          if (rec) rec.isRunning = false;
          mgr.handleSessionEvent({ sessionId: opts.sessionId, type: "status", isRunning: false });
        }, 10);
      }
    }
  });
  mgr = createSwarmManager({ projectRoot: repo, sessions });
  t.after(async () => mgr.dispose());

  // (a) Batch add: pipe-1 completes BEFORE pipe-3 (dependsOn: ["pipe-1"]) is persisted as pendingStart
  await mgr.add({
    swarmId: "dag1",
    name: "pipe",
    brief: "staged pipeline",
    tasks: [
      { task: "fast step 1" },
      { task: "slow spawn step 2" },
      { task: "dependent step 3", dependsOn: ["pipe-1"] }
    ]
  });

  // pipe-3 must be activated (pendingStart=false, state=working) rather than orphaned forever!
  const deadline = Date.now() + 1500;
  let pipe3 = mgr.getOverview("dag1").workers.find((w) => w.name === "pipe-3");
  while (pipe3?.pendingStart && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    pipe3 = mgr.getOverview("dag1").workers.find((w) => w.name === "pipe-3");
  }
  assert.equal(pipe3?.pendingStart, undefined, "pipe-3 must not stay orphaned in pendingStart after pipe-1 finished mid-batch");
  assert.equal(pipe3?.state, "working", "pipe-3 must have started working");

  // (b) Worker cost brake cascades stop to pendingStart dependents so wakeOnAllIdle does not deadlock
  const s2 = createFakeManagedSessions();
  const mgr2 = createSwarmManager({ projectRoot: repo, sessions: s2 });
  t.after(async () => mgr2.dispose());
  await mgr2.add({
    swarmId: "dag2",
    name: "cb",
    brief: "cost brake dag",
    tasks: [
      { task: "upstream", maxCostUsd: 0.5 },
      { task: "downstream", dependsOn: ["cb-1"] }
    ]
  });
  const waitIdleP = mgr2.swarmWait({
    swarmId: "dag2",
    agent: "coordinator",
    since: 999,
    block: true,
    wakeOnAllIdle: true,
    timeoutMs: 1500
  });
  mgr2.recordUsage({ swarmId: "dag2", agent: "cb-1", costUsd: 0.6 });
  const waitRes = await waitIdleP;
  assert.equal(waitRes.allIdle, true, "wakeOnAllIdle must resolve instead of deadlocking when upstream hits worker_cost_brake");
  const cb2 = mgr2.getOverview("dag2").workers.find((w) => w.name === "cb-2");
  assert.equal(cb2?.state, "stopped");
  assert.equal(cb2?.pendingStart, undefined);

  // (c) Coordinator exit clears pendingStart on stopped deferred workers
  const s3 = createFakeManagedSessions();
  const mgr3 = createSwarmManager({ projectRoot: repo, sessions: s3 });
  t.after(async () => mgr3.dispose());
  await mgr3.add({
    swarmId: "dag3",
    callerSessionId: "coord-sess-3",
    name: "ce",
    brief: "coord exit",
    tasks: [
      { task: "upstream" },
      { task: "downstream", dependsOn: ["ce-1"] }
    ]
  });
  mgr3.handleSessionExit("coord-sess-3", { code: 0 });
  const ce2 = mgr3.getOverview("dag3").workers.find((w) => w.name === "ce-2");
  assert.equal(ce2?.state, "stopped");
  assert.equal(ce2?.pendingStart, undefined, "coordinator exit must clear pendingStart on stopped workers");
});

test("Defect 4: Subagent fail-closed tool allowlist, role extraExtensions forwarding, ctx.cwd sync, EQUAXIS_AGENT_DIR preservation, ABORT_ERR no-replay, and reconfigure epoch isolation", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-def4-"));
  const ws1 = path.join(base, "ws1");
  const ws2 = path.join(base, "ws2");
  const isoHome = path.join(base, "home");
  const customAgentDir = path.join(base, "custom-agent-dir");
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(customAgentDir, { recursive: true });

  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevAgentDir = process.env.EQUAXIS_AGENT_DIR;
  const prevSecret = process.env.OPENAI_API_KEY;
  process.env.EQUAXIS_HOME = isoHome;
  process.env.EQUAXIS_AGENT_DIR = customAgentDir;
  process.env.OPENAI_API_KEY = "sk-should-be-scrubbed-1234567890";

  t.after(async () => {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevAgentDir === undefined) delete process.env.EQUAXIS_AGENT_DIR;
    else process.env.EQUAXIS_AGENT_DIR = prevAgentDir;
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // (a) Fail-closed tool allowlist: allowedTools:[] -> --no-tools; unmapped custom tool -> --no-builtin-tools
  const capturedCalls = [];
  const fakeSpawn = (cmd, args, options) => {
    const child = {
      pid: 99991,
      stdout: { on() {} },
      stderr: { on() {} },
      handlers: new Map(),
      on(ev, fn) { this.handlers.set(ev, fn); },
      emit(ev, ...a) { this.handlers.get(ev)?.(...a); }
    };
    capturedCalls.push({ cmd, args, options, child });
    return child;
  };
  const mockExec = createPiJsonExecutor({ piEntry: "/pi/cli.js", spawnImpl: fakeSpawn });
  const pEmpty = mockExec({ id: "t-empty", prompt: "readonly", allowedTools: [] });
  await new Promise((r) => setImmediate(r));
  assert.ok(capturedCalls[0].args.includes("--no-tools"), `allowedTools:[] must pass --no-tools, got: ${capturedCalls[0].args.join(" ")}`);
  assert.equal(capturedCalls[0].options.windowsHide, true, "non-sandbox subagent spawn must set windowsHide: true");
  capturedCalls[0].child.emit("close", 0);
  await pEmpty;

  const pCustom = mockExec({ id: "t-custom", prompt: "ext-only", allowedTools: ["custom_ro_tool"] });
  await new Promise((r) => setImmediate(r));
  assert.ok(capturedCalls[1].args.includes("--no-tools"), `unmapped custom allowedTools must fail closed with --no-tools, got: ${capturedCalls[1].args.join(" ")}`);
  capturedCalls[1].child.emit("close", 0);
  await pCustom;

  const pWebOnly = mockExec({ id: "t-web-only", prompt: "web-only", allowedTools: ["web_search"] });
  await new Promise((r) => setImmediate(r));
  const webToolsIdx = capturedCalls[2].args.indexOf("--tools");
  assert.ok(webToolsIdx >= 0 && capturedCalls[2].args[webToolsIdx + 1] === "web_search", `extension-only known tool must pass --tools web_search (no builtin bash/write/edit), got: ${capturedCalls[2].args.join(" ")}`);
  capturedCalls[2].child.emit("close", 0);
  await pWebOnly;

  // (b) WORKTREE_REQUIRED must not be retried, and executor abort error must carry ABORT_ERR
  assert.equal(classifyRetryFailure(Object.assign(new Error("no git"), { code: "WORKTREE_REQUIRED" })).retry, false);
  const ac = new AbortController();
  const pAbort = mockExec({ id: "t-abort", prompt: "cancel me" }, { signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  ac.abort("parent stopped");
  await assert.rejects(() => pAbort, (err) => err?.code === "ABORT_ERR");

  // (c) Real subagent-engine extension: ctx.cwd without session_start + role extraExtensions + EQUAXIS_AGENT_DIR preserved + secret scrubbed
  const probeScript = path.join(ws2, "probe.mjs");
  fs.writeFileSync(
    probeScript,
    `console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), agentDir: process.env.EQUAXIS_AGENT_DIR || null, secret: process.env.OPENAI_API_KEY || null }));\n`,
    "utf8"
  );
  const { trustWorkspace } = await import("../src/workspace-trust.mjs");
  trustWorkspace(ws2, { homeDir: isoHome, source: "test" });
  fs.mkdirSync(path.join(ws2, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(ws2, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      subagents: { piEntry: probeScript, isolation: { enabled: true } }
    }),
    "utf8"
  );

  process.chdir(ws1);
  const { default: subagentEngine } = await import("../.pi/extensions/subagent-engine.ts");
  const tools = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    on() {},
    events: { emit() {} },
    sendMessage() {}
  };
  subagentEngine(mockPi);

  // Notice NO session_start fired — tool called directly with ctx.cwd = ws2!
  const spawned = await tools.get("subagent_spawn").execute(
    "tc-1",
    { prompt: "research docs", role: "researcher" },
    undefined,
    undefined,
    { cwd: ws2, sessionManager: { getSessionId: () => "s-direct" } }
  );
  const waited = await tools.get("subagent_wait").execute("tc-w", { ids: [spawned.details.id], timeoutMs: 10_000 });
  const result = waited.details[0].result;
  assert.equal(fs.realpathSync.native(result.cwd), fs.realpathSync.native(ws2), "subagent_spawn must run in ctx.cwd, not stale process.cwd()");
  assert.equal(result.agentDir, customAgentDir, "EQUAXIS_AGENT_DIR must be preserved in sanitized subagent env");
  assert.equal(result.secret, null, "OPENAI_API_KEY must be scrubbed in isolated subagent env");
  const extFlags = [];
  for (let i = 0; i < result.argv.length; i += 1) {
    if (result.argv[i] === "--extension") extFlags.push(path.basename(result.argv[i + 1] ?? ""));
  }
  assert.ok(extFlags.includes("web-crawler.ts"), `researcher role must mount web-crawler.ts, got: ${extFlags.join(", ")}`);
  assert.ok(extFlags.includes("document-tools.ts"), `researcher role must mount document-tools.ts, got: ${extFlags.join(", ")}`);
  const toolsIdx = result.argv.indexOf("--tools");
  assert.ok(toolsIdx >= 0 && result.argv[toolsIdx + 1].includes("document_inspect"), `researcher --tools must include extension tools, got: ${result.argv[toolsIdx + 1]}`);

  // (d) SubagentRuntime.reconfigure must not fire onTaskComplete for old workspace's aborted running task
  const completedIds = [];
  let releaseOldTask;
  const oldExecutor = (_task, { signal }) => new Promise((_res, rej) => {
    releaseOldTask = () => rej(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }));
    signal.addEventListener("abort", () => setTimeout(() => releaseOldTask(), 20), { once: true });
  });
  const rt = new SubagentRuntime({
    executor: oldExecutor,
    stateStore: { loadSnapshots: () => [], record() {} },
    onTaskComplete: (task) => completedIds.push(task.id)
  });
  const oldSnap = rt.spawn({ id: "old-ws-task", prompt: "slow" });
  await new Promise((r) => setTimeout(r, 10));
  rt.reconfigure({ stateStore: { loadSnapshots: () => [], record() {} } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(completedIds.includes(oldSnap.id), false, "reconfigure must suppress onTaskComplete for old workspace's aborted task");
});

test("Defect 5 (TEAM-06): multi-repo timeout kills full grandchild process tree before worktree cleanup & throwing contractTestCommand fails cleanly without partial patches", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-def5-"));
  // Two repos with the SAME basename "service" in different parents
  const repoA = initTempGitRepo(path.join(base, "org-a", "service"), { "index.mjs": "export const a = 1;\n" });
  const repoB = initTempGitRepo(path.join(base, "org-b", "service"), { "index.mjs": "export const b = 1;\n" });
  const pidFile = path.join(base, "grandchild.pid");
  t.after(() => {
    try {
      if (fs.existsSync(pidFile)) {
        const gpid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (isPidAlive(gpid)) process.kill(gpid, "SIGKILL");
      }
    } catch { /* catch-ok: best-effort test cleanup */ }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Helper script inside repoB that spawns a lingering grandchild process holding a file in CWD
  const hangScript = path.join(base, "spawn-grandchild.mjs");
  fs.writeFileSync(
    hangScript,
    `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore", windowsHide: true });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
    setInterval(() => {}, 1000);
    `,
    "utf8"
  );

  // (a) Timeout must kill full process tree (including grandchild) BEFORE cleanupOnFailure removes worktrees
  const resTimeout = await executeCrossRepoRefactor({
    group: {
      groupId: "dup-basename-timeout",
      repos: [
        { id: "svc_a", repoRoot: repoA, contractTestCommand: [process.execPath, "-e", "process.exit(0)"] },
        { id: "svc_b", repoRoot: repoB, contractTestCommand: [process.execPath, hangScript] }
      ]
    },
    worktreeBaseDir: path.join(base, "wt-timeout"),
    applyEdits: ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, "changed.txt"), "edit\n", "utf8");
    },
    commandTimeoutMs: 1200,
    cleanupOnFailure: true
  });
  assert.equal(resTimeout.ok, false);
  assert.equal(resTimeout.code, "CONTRACT_CHECK_FAILED");
  assert.equal(resTimeout.patches.length, 0);
  // Ensure grandchild actually launched before timeout, then verify full tree was terminated
  assert.equal(fs.existsSync(pidFile), true, "grandchild pid file must have been created before timeout");
  await new Promise((r) => setTimeout(r, 150));
  const gpid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.equal(isPidAlive(gpid), false, `grandchild process ${gpid} must be terminated on contract command timeout`);
  for (const wt of resTimeout.worktrees) {
    assert.equal(fs.existsSync(wt.worktreePath), false, `worktree ${wt.worktreePath} must be cleanly removed after timeout kill`);
  }

  // (b) Throwing function-form contractTestCommand must return CONTRACT_CHECK_FAILED (not unhandled throw) with zero patches
  const resThrow = await executeCrossRepoRefactor({
    group: {
      groupId: "dup-basename-throw",
      repos: [
        { id: "svc_a", repoRoot: repoA, contractTestCommand: async () => ({ ok: true, exitCode: 0 }) },
        { id: "svc_b", repoRoot: repoB, contractTestCommand: async () => { throw new Error("contract boom"); } }
      ]
    },
    worktreeBaseDir: path.join(base, "wt-throw"),
    applyEdits: ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, "changed.txt"), "edit\n", "utf8");
    },
    cleanupOnFailure: true
  });
  assert.equal(resThrow.ok, false);
  assert.equal(resThrow.code, "CONTRACT_CHECK_FAILED");
  assert.equal(resThrow.patches.length, 0);
  assert.equal(resThrow.failedChecks.length, 1);
  assert.match(resThrow.failedChecks[0].error, /contract boom/);
});

test("Defect 6: task-store cascades stale revision across multi-hop DAG & workflow-dag rechecks sibling gates after repair reruns shared upstream", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-def6-"));
  const repo = path.join(base, "proj");
  fs.mkdirSync(repo, { recursive: true });
  const isoHome = path.join(base, "home");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // (a) 3-hop task chain: t1 (completed, verified) -> t2 (completed) -> t3 (in_progress)
  fs.writeFileSync(path.join(repo, "mod.mjs"), "export const x = 1;\n", "utf8");
  const store = createTaskStore({ projectRoot: repo, sessionId: "hop3", syncGoal: false });
  store.writeTodos({
    items: [
      { id: "t1", title: "Step 1", status: "in_progress", files: ["mod.mjs"], verify: "node --test a.test.mjs", criteria: "v1" },
      { id: "t2", title: "Step 2", status: "blocked", blockedBy: ["t1"] },
      { id: "t3", title: "Step 3", status: "blocked", blockedBy: ["t2"] }
    ]
  });
  const callEvent = { toolName: "bash", toolCallId: "tc-pass", input: { command: "node --test a.test.mjs" } };
  const ticket = store.beginTest(callEvent);
  store.finishTest({
    ...callEvent,
    isError: false,
    content: [{ type: "text", text: "ℹ tests 1\nℹ pass 1\nℹ fail 0\n" }],
    details: { equaxisExecution: { exitCode: 0 } }
  }, ticket);
  store.updateTask({ id: "t1", status: "completed" });
  store.updateTask({ id: "t2", status: "completed" });
  store.updateTask({ id: "t3", status: "in_progress" });

  // Revising t1 criteria makes t1 stale and reopens t1 -> MUST cascade pause t3 (2 hops downstream) to blocked!
  const updated = store.updateTask({ id: "t1", criteria: "v2 stricter requirement" });
  const t1 = updated.graph.items.find((i) => i.id === "t1");
  const t3 = updated.graph.items.find((i) => i.id === "t3");
  assert.equal(t1.status, "pending");
  assert.equal(t1.acceptance.result.status, "stale");
  assert.equal(t3.status, "blocked", "2-hop downstream in_progress task t3 must pause to blocked when t1 goes stale");

  // (b) workflow-dag: impl -> [review (onFail -> impl), eval] -> merge
  // When review fails on impl#1 and routes to impl#2, eval MUST ALSO re-run on impl#2 before merge!
  const dag = parseAndValidateWorkflowDag({
    version: 1,
    name: "sibling-recheck",
    maxRepairLoops: 2,
    nodes: [
      { id: "impl", kind: "implement" },
      { id: "review", kind: "review", dependsOn: ["impl"], onFail: { routeTo: "impl", maxRetries: 2 } },
      { id: "eval", kind: "eval", dependsOn: ["impl"] },
      { id: "merge", kind: "merge", dependsOn: ["review", "eval"] }
    ]
  });
  let implVersion = 0;
  let evalTestedVersion = 0;
  const runLog = [];
  const wfRes = await executeSwarmWorkflowDag(dag, {
    runNode: async ({ node }) => {
      if (node.id === "impl") {
        implVersion += 1;
        runLog.push(`impl@v${implVersion}`);
        return { status: "pass", output: { version: implVersion } };
      }
      if (node.id === "eval") {
        evalTestedVersion = implVersion;
        runLog.push(`eval@v${implVersion}`);
        return { status: "pass" };
      }
      if (node.id === "review") {
        runLog.push(`review@v${implVersion}`);
        return implVersion === 1 ? { status: "fail", error: "fix bug" } : { status: "pass" };
      }
      if (node.id === "merge") {
        runLog.push(`merge@v${implVersion}`);
        return { status: "pass" };
      }
      return { status: "pass" };
    }
  });
  assert.equal(wfRes.ok, true);
  assert.equal(implVersion, 2);
  assert.equal(evalTestedVersion, 2, `eval must re-run on impl@v2 before merge (runLog: ${runLog.join(" -> ")})`);
});

test("Review #49-1: guardWorktreeBeforeKill blocks unmerged commits on detached HEAD and deleted branch ref without 'undefined' label", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-r49-1-"));
  const repo = initTempGitRepo(path.join(base, "repo"), { "init.txt": "v1\n" });
  const isoHome = path.join(base, "home");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = isoHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const sessions = createFakeManagedSessions();
  const mgr = createSwarmManager({ projectRoot: repo, sessions });
  t.after(async () => mgr.dispose());

  const addRes = await mgr.add({ swarmId: "det", name: "wdet", brief: "detached work", workspace: "worktree" });
  const wtPath = addRes.added[0].worktreePath;
  const branch = addRes.added[0].worktreeBranch;

  // Worker detaches HEAD and creates an unmerged commit while original branch ref stays at main
  runGit(wtPath, ["checkout", "--detach", "HEAD"]);
  fs.writeFileSync(path.join(wtPath, "detached.txt"), "unmerged detached work\n", "utf8");
  runGit(wtPath, ["add", "detached.txt"]);
  runGit(wtPath, ["commit", "-m", "feat: detached commit"]);

  const detachedGuard = await guardWorktreeBeforeKill({
    projectRoot: repo,
    worktreePath: wtPath,
    branch,
    baseBranch: "main",
    force: false
  });
  assert.equal(detachedGuard.allowed, false, "detached HEAD unmerged commit must block kill even when branch ref has 0 ahead commits");
  assert.equal(detachedGuard.hasUnmergedCommits, true);
  assert.ok(detachedGuard.aheadCommits >= 1);

  // Deleting original branch ref externally while detached HEAD still has unmerged commit must STILL block kill
  runGit(repo, ["branch", "-D", branch]);
  const deletedBranchGuard = await guardWorktreeBeforeKill({
    projectRoot: repo,
    worktreePath: wtPath,
    branch,
    baseBranch: "main",
    force: false
  });
  assert.equal(deletedBranchGuard.allowed, false, "deleted branch ref with detached HEAD commits must still block kill");
  assert.equal(deletedBranchGuard.hasUnmergedCommits, true);

  // Omitted branch with failing rev-list must not label error with "undefined"
  const noBranchBadBase = await guardWorktreeBeforeKill({
    projectRoot: repo,
    worktreePath: wtPath,
    baseBranch: "refs/heads/nonexistent-base-49",
    force: false
  });
  assert.equal(noBranchBadBase.allowed, false);
  assert.equal(noBranchBadBase.reason.includes('"undefined"'), false, `reason must not contain "undefined": ${noBranchBadBase.reason}`);

  await mgr.killWorker({ swarmId: "det", name: "wdet", force: true });
});

test("Review #49-2: Windows drive-letter case variant in ctx.cwd does not abort running subagents", async (t) => {
  if (process.platform !== "win32") return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-r49-2-"));
  const ws = path.join(base, "repo");
  const isoHome = path.join(base, "home");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(isoHome, { recursive: true });

  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = isoHome;
  t.after(async () => {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const { trustWorkspace } = await import("../src/workspace-trust.mjs");
  trustWorkspace(ws, { homeDir: isoHome, source: "test" });
  const slowScript = path.join(ws, "slow-ok.mjs");
  fs.writeFileSync(slowScript, "setTimeout(() => console.log(JSON.stringify({ done: true })), 250);\n", "utf8");
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, subagents: { piEntry: slowScript, isolation: { enabled: true } } }),
    "utf8"
  );

  const upperWs = ws.replace(/^[a-z]:/, (m) => m.toUpperCase());
  const lowerWs = ws.replace(/^[A-Z]:/, (m) => m.toLowerCase());
  assert.notEqual(upperWs, lowerWs);

  const { default: subagentEngine } = await import("../.pi/extensions/subagent-engine.ts");
  const tools = new Map();
  const handlers = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    events: { emit() {} },
    sendMessage() {}
  };
  subagentEngine(mockPi);
  for (const h of handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, { cwd: upperWs, sessionManager: { getSessionId: () => "s-win-case" } });
  }

  const first = await tools.get("subagent_spawn").execute(
    "tc-1",
    { prompt: "first task" },
    undefined,
    undefined,
    { cwd: upperWs, sessionManager: { getSessionId: () => "s-win-case" } }
  );
  // Second spawn uses lowercase drive letter for the EXACT same workspace -> must NOT abort first!
  const second = await tools.get("subagent_spawn").execute(
    "tc-2",
    { prompt: "second task" },
    undefined,
    undefined,
    { cwd: lowerWs, sessionManager: { getSessionId: () => "s-win-case" } }
  );
  const waited = await tools.get("subagent_wait").execute("tc-w", { ids: [first.details.id, second.details.id], timeoutMs: 10_000 });
  assert.equal(waited.details.length, 2, "both subagents must remain tracked in the same workspace");
  assert.equal(waited.details[0].status, "completed", `first subagent must not be aborted by drive-letter casing (got ${waited.details[0].status}: ${waited.details[0].error})`);
  assert.equal(waited.details[1].status, "completed");
});

test("Review #49-3: workflow-dag superseded in-flight sibling timeout during repair does not halt workflow or overwrite result", async () => {
  const dag = parseAndValidateWorkflowDag({
    version: 1,
    name: "superseded-sibling-timeout",
    maxRepairLoops: 2,
    nodes: [
      { id: "impl", kind: "implement" },
      { id: "review", kind: "review", dependsOn: ["impl"], onFail: { routeTo: "impl", maxRetries: 2 } },
      { id: "eval", kind: "eval", dependsOn: ["impl"], timeoutMs: 70 },
      { id: "merge", kind: "merge", dependsOn: ["review", "eval"] }
    ]
  });

  let implVersion = 0;
  let evalAttempt = 0;
  const wfRes = await executeSwarmWorkflowDag(dag, {
    runNode: async ({ node }) => {
      if (node.id === "impl") {
        implVersion += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { status: "pass", output: { version: implVersion } };
      }
      if (node.id === "review") {
        await new Promise((r) => setTimeout(r, 15));
        return implVersion === 1 ? { status: "fail", error: "needs fix" } : { status: "pass", output: { ok: true } };
      }
      if (node.id === "eval") {
        evalAttempt += 1;
        if (evalAttempt === 1) {
          // Hang past timeoutMs (70ms) AFTER review#1 already failed at 15ms and superseded eval#1
          await new Promise((r) => setTimeout(r, 160));
          return { status: "pass", output: { version: 1, stale: true } };
        }
        return { status: "pass", output: { version: implVersion, fresh: true } };
      }
      if (node.id === "merge") {
        return { status: "pass", output: { mergedVersion: implVersion } };
      }
      return { status: "pass" };
    }
  });

  assert.equal(wfRes.ok, true, `superseded eval#1 timeout must not halt workflow (haltedReason=${wfRes.haltedReason})`);
  assert.equal(wfRes.status, "completed");
  assert.equal(wfRes.mergeExecuted, true);
  assert.equal(wfRes.results.eval?.output?.fresh, true, "st.result for eval must reflect fresh v2 result");
  assert.equal(wfRes.results.eval?.output?.version, 2);
});

test("Challenge #78: standby kind=repair node rechecks sibling verification gates before merge", async () => {
  const dag = parseAndValidateWorkflowDag({
    version: 1,
    name: "standby-repair-sibling-gate",
    maxRepairLoops: 2,
    nodes: [
      { id: "impl", kind: "implement" },
      { id: "gate_fast", kind: "review", dependsOn: ["impl"], onFail: { routeTo: "repair", maxRetries: 2 } },
      { id: "gate_slow", kind: "eval", dependsOn: ["impl"] },
      { id: "repair", kind: "repair" },
      { id: "merge", kind: "merge", dependsOn: ["gate_fast", "gate_slow"] }
    ]
  });

  // (a) gate_slow passes on v1 before gate_fast fails; repair mutates codeVersion=2 where gate_slow fails -> merge MUST NOT run!
  let codeVersion = 1;
  const runTrace = [];
  const resBlocked = await executeSwarmWorkflowDag(dag, {
    runNode: async ({ node }) => {
      runTrace.push(`${node.id}@v${codeVersion}`);
      if (node.id === "impl") return { status: "pass", output: { version: codeVersion } };
      if (node.id === "gate_slow") {
        return codeVersion === 1
          ? { status: "pass", output: { version: 1 } }
          : { status: "fail", error: "v2 regression detected by sibling gate" };
      }
      if (node.id === "gate_fast") {
        await new Promise((r) => setTimeout(r, 15));
        return codeVersion === 1
          ? { status: "fail", error: "v1 review issue" }
          : { status: "pass", output: { version: codeVersion } };
      }
      if (node.id === "repair") {
        codeVersion = 2;
        return { status: "pass", output: { fixed: true } };
      }
      if (node.id === "merge") return { status: "pass" };
      return { status: "pass" };
    }
  });
  assert.equal(resBlocked.ok, false, `must halt when sibling gate_slow fails on v2 (trace=${runTrace.join(" -> ")})`);
  assert.equal(resBlocked.mergeExecuted, false, "merge must NOT ship broken v2 when sibling gate fails after repair");
  assert.ok(runTrace.includes("gate_slow@v2"), `gate_slow must re-run on v2 (trace=${runTrace.join(" -> ")})`);

  // (b) When gate_slow is STILL in-flight on v1 during repair, v1 pass must be superseded and gate_slow must re-run on v2 before merge
  let ver2 = 1;
  let slowRuns = 0;
  const trace2 = [];
  const resInFlight = await executeSwarmWorkflowDag(dag, {
    runNode: async ({ node }) => {
      const capturedVer = ver2;
      trace2.push(`${node.id}@v${capturedVer}`);
      if (node.id === "impl") return { status: "pass" };
      if (node.id === "gate_fast") {
        await new Promise((r) => setTimeout(r, 10));
        return capturedVer === 1 ? { status: "fail", error: "fix v1" } : { status: "pass" };
      }
      if (node.id === "gate_slow") {
        slowRuns += 1;
        if (slowRuns === 1) {
          // Finish AFTER repair already moved ver2=2
          await new Promise((r) => setTimeout(r, 60));
          return { status: "pass", output: { staleV1: true } };
        }
        return { status: "pass", output: { verifiedV2: capturedVer === 2 } };
      }
      if (node.id === "repair") {
        await new Promise((r) => setTimeout(r, 10));
        ver2 = 2;
        return { status: "pass" };
      }
      if (node.id === "merge") return { status: "pass" };
      return { status: "pass" };
    }
  });
  assert.equal(resInFlight.ok, true);
  assert.equal(resInFlight.mergeExecuted, true);
  assert.equal(resInFlight.results.gate_slow?.output?.verifiedV2, true, `in-flight v1 gate_slow must be superseded and re-run on v2 (trace=${trace2.join(" -> ")})`);
});

test("Review #90: multi-branch DAG repair rechecks post-producer sibling gates without re-running sibling pre-producer review or producer", async () => {
  const dag = parseAndValidateWorkflowDag({
    version: 1,
    name: "multi-branch-repair-no-sibling-producer-rerun",
    maxRepairLoops: 2,
    nodes: [
      { id: "plan_a", kind: "plan" },
      { id: "review_plan_a", kind: "review", dependsOn: ["plan_a"] },
      { id: "impl_a", kind: "implement", dependsOn: ["review_plan_a"] },
      { id: "gate_a", kind: "gate", dependsOn: ["impl_a"], onFail: { routeTo: "repair", maxRetries: 2 } },
      { id: "plan_b", kind: "plan" },
      { id: "review_plan_b", kind: "review", dependsOn: ["plan_b"] },
      { id: "impl_b", kind: "implement", dependsOn: ["review_plan_b"] },
      { id: "gate_b", kind: "gate", dependsOn: ["impl_b"] },
      { id: "repair", kind: "repair" },
      { id: "merge", kind: "merge", dependsOn: ["gate_a", "gate_b"] }
    ]
  });

  const runCounts = new Map();
  let workspaceCode = "init";
  const res = await executeSwarmWorkflowDag(dag, {
    runNode: async ({ node }) => {
      const count = (runCounts.get(node.id) ?? 0) + 1;
      runCounts.set(node.id, count);
      if (node.id === "impl_a") {
        workspaceCode = "impl_a_v1";
        return { status: "pass" };
      }
      if (node.id === "impl_b") {
        // If impl_b spuriously re-runs after repair, it overwrites the repaired workspace!
        workspaceCode = count === 1 ? workspaceCode : "clobbered_by_impl_b";
        return { status: "pass" };
      }
      if (node.id === "gate_a") {
        await new Promise((r) => setTimeout(r, 15));
        if (workspaceCode === "repaired_v2") return { status: "pass" };
        return { status: "fail", error: `gate_a rejected ${workspaceCode}` };
      }
      if (node.id === "gate_b") {
        if (workspaceCode === "clobbered_by_impl_b") return { status: "fail", error: "repair was clobbered by impl_b" };
        return { status: "pass", output: { seenCode: workspaceCode } };
      }
      if (node.id === "repair") {
        workspaceCode = "repaired_v2";
        return { status: "pass" };
      }
      return { status: "pass" };
    }
  });

  assert.equal(res.ok, true, `workflow should complete cleanly (haltedReason=${res.haltedReason})`);
  assert.equal(res.mergeExecuted, true);
  assert.equal(runCounts.get("review_plan_a"), 1, "branch A pre-producer review must not re-run");
  assert.equal(runCounts.get("impl_a"), 1, "branch A producer must not re-run");
  assert.equal(runCounts.get("review_plan_b"), 1, "branch B pre-producer review must not re-run");
  assert.equal(runCounts.get("impl_b"), 1, "branch B producer must not re-run and clobber repair");
  assert.equal(runCounts.get("gate_a"), 2, "failed gate_a must re-run after repair");
  assert.equal(runCounts.get("gate_b"), 2, "sibling post-producer gate_b must re-check repaired workspace");
  assert.equal(res.results.gate_b?.output?.seenCode, "repaired_v2");
});
