import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  BRANCH_LINEAGE_FILE,
  REWIND_QUARANTINE_DIR,
  createFileMemoryPort,
  createNullMemoryPort,
  executeMemoryCommand,
  parseFrontmatter,
  readBranchLineage,
  resolveMemoryRoot,
  scanMemoryFiles,
  searchMemories,
  syncSessionMemoryFork,
  syncSessionMemoryRewind
} from "#memory";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  ".."
);

function makeTempDir(t, prefix = "equaxis-mem-int-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

function initGitRepo(repoDir) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: repoDir, windowsHide: true, stdio: "pipe", encoding: "utf8" }).trim();
  git("init");
  git("config", "user.name", "Equaxis");
  git("config", "user.email", "test@example.invalid");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "real.ts"), "export const stable = true;\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");
  return git("rev-parse", "--short", "HEAD");
}

function writeWorkspaceConfig(ws, extraMemory = {}) {
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      memory: {
        enabled: true,
        backend: "file",
        storage: "workspace",
        rootDir: ".equaxis/memory",
        autoRecall: true,
        ...extraMemory
      }
    }),
    "utf8"
  );
}

async function loadMemoryExtension(ws) {
  const loaded = await discoverAndLoadExtensions(
    [path.join(REPO_ROOT, ".pi", "extensions", "memory.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const appendedEntries = [];
  if (loaded.runtime) {
    loaded.runtime.appendEntry = (customType, data) => {
      appendedEntries.push({ customType, data });
    };
  }
  const memExt = loaded.extensions.find((ext) => path.basename(ext.path) === "memory.ts");
  assert.ok(memExt, "memory.ts extension must load");
  memExt.appendedEntries = appendedEntries;
  return memExt;
}

function createFakeCtx(ws, { sessionId, leafIdRef, branchRef, notifications, modelRegistry = null, model = null }) {
  return {
    cwd: ws,
    hasUI: true,
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => leafIdRef.value,
      getBranch: () => branchRef.value
    },
    ui: {
      setStatus() {},
      notify(msg, level) {
        notifications.push({ msg: String(msg), level });
      }
    },
    ...(modelRegistry ? { modelRegistry } : {}),
    ...(model ? { model } : {})
  };
}

test("parseFrontmatter parses valid lineage/dream fields, omits invalid/absent ones, and store respects 30-line cap", (t) => {
  const ws = makeTempDir(t, "eq-mem-fm-");
  const memRoot = path.join(ws, ".equaxis", "memory");

  const plain = parseFrontmatter("---\nname: Plain\ntype: project\n---\nHello world.\n");
  for (const key of [
    "sourceSession",
    "sourceEntryId",
    "sourceKind",
    "sourceSessions",
    "dreamCycle",
    "dreamVerified",
    "promoted",
    "pinned"
  ]) {
    assert.equal(key in plain, false, `absent field ${key} must not be attached`);
  }

  const rich = parseFrontmatter(
    [
      "---",
      "name: Rich",
      "type: project",
      "sourceSession: \"sess-main\"",
      "sourceEntryId: entry-42",
      "sourceKind: dream",
      'sourceSessions: ["s1", "s2"]',
      "dreamCycle: 3",
      "dreamVerified: false",
      "promoted: true",
      "pinned: false",
      "---",
      "Body content."
    ].join("\n")
  );
  assert.equal(rich.sourceSession, "sess-main");
  assert.equal(rich.sourceEntryId, "entry-42");
  assert.equal(rich.sourceKind, "dream");
  assert.deepEqual(rich.sourceSessions, ["s1", "s2"]);
  assert.equal(rich.dreamCycle, 3);
  assert.equal(rich.dreamVerified, false);
  assert.equal(rich.promoted, true);
  assert.equal(rich.pinned, false);

  const yamlList = parseFrontmatter(
    ["---", "name: List", "sourceSessions:", "  - alpha", "  - beta", "dreamCycle: 0", "dreamVerified: maybe", "---", "Body"].join("\n")
  );
  assert.deepEqual(yamlList.sourceSessions, ["alpha", "beta"]);
  assert.equal("dreamCycle" in yamlList, false);
  assert.equal("dreamVerified" in yamlList, false);

  const invalidComma = parseFrontmatter(
    ["---", "name: Bad", "sourceSessions: []", "dreamCycle: 2abc", "promoted: yes", "pinned: 1", "---", "Body"].join("\n")
  );
  assert.equal("sourceSessions" in invalidComma, false);
  assert.equal("dreamCycle" in invalidComma, false);
  assert.equal("promoted" in invalidComma, false);
  assert.equal("pinned" in invalidComma, false);

  // Store provenance injection when no frontmatter exists and when frontmatter is near 30-line cap
  const createdNoFm = executeMemoryCommand(
    memRoot,
    { command: "create", path: "notes/no-fm.md", file_text: "# Title\nNo frontmatter note body.\n" },
    {
      provenance: {
        sourceSession: "sess-p1",
        sourceEntryId: "entry-p1",
        sourceKind: "human",
        promoted: false
      }
    }
  );
  assert.equal(createdNoFm.ok, true);
  const noFmParsed = parseFrontmatter(fs.readFileSync(path.join(memRoot, "notes/no-fm.md"), "utf8"));
  assert.equal(noFmParsed.sourceSession, "sess-p1");
  assert.equal(noFmParsed.sourceEntryId, "entry-p1");
  assert.equal(noFmParsed.sourceKind, "human");
  assert.equal(noFmParsed.promoted, false);

  // Frontmatter already 29 lines (lines[0]="---", 27 inner, lines[28]="---") leaves room for only 1 line
  const inner27 = Array.from({ length: 27 }, (_, i) => `customKey${i}: value${i}`);
  const nearCapText = ["---", ...inner27, "---", "", "Tight frontmatter body."].join("\n");
  const createdNearCap = executeMemoryCommand(
    memRoot,
    { command: "create", path: "notes/near-cap.md", file_text: nearCapText },
    { provenance: { sourceSession: "sess-cap", sourceEntryId: "entry-cap", sourceKind: "human" } }
  );
  assert.equal(createdNearCap.ok, true);
  const rawNearCap = fs.readFileSync(path.join(memRoot, "notes/near-cap.md"), "utf8");
  const nearCapClose = rawNearCap.split(/\r?\n/).indexOf("---", 1);
  assert.equal(nearCapClose + 1, 30, "frontmatter must not exceed 30 lines");
  const nearCapParsed = parseFrontmatter(rawNearCap);
  assert.equal(nearCapParsed.sourceSession, "sess-cap");
  assert.equal("sourceEntryId" in nearCapParsed, false, "overflow provenance lines must be trimmed at 30-line cap");

  // hiddenPaths in searchMemories keeps BM25 IDF intact while excluding hidden hit
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/shared-1.md",
    file_text: "---\nname: Shared One\ndescription: Quantum routing topology\ntype: project\n---\nQuantum routing guide one."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/shared-2.md",
    file_text: "---\nname: Shared Two\ndescription: Quantum routing metrics\ntype: project\n---\nQuantum routing guide two."
  });
  const unhiddenHits = searchMemories(memRoot, "quantum routing", { limit: 10 });
  const hiddenHits = searchMemories(memRoot, "quantum routing", {
    limit: 10,
    hiddenPaths: new Set(["notes/shared-1.md"])
  });
  assert.equal(unhiddenHits.length, 2);
  assert.equal(hiddenHits.length, 1);
  assert.equal(hiddenHits[0].path, "notes/shared-2.md");
  const origScore = unhiddenHits.find((h) => h.path === "notes/shared-2.md").score;
  assert.equal(hiddenHits[0].score, origScore, "BM25 IDF score for surviving note must stay identical when hiddenPaths excludes another note");
});

test("memory.ts isolates sibling fork notes until /memory promote and hides abandoned session_tree branch notes", async (t) => {
  const iso = withIsolatedHome(null, "eq-mem-lineage-home-");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "eq-mem-lineage-ws-"));
  const prevCwd = process.cwd();
  t.after(async () => {
    try {
      await resetTelemetryHubs();
    } finally {
      process.chdir(prevCwd);
      await iso.restore();
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  writeWorkspaceConfig(ws);
  const memRoot = path.join(ws, ".equaxis", "memory");
  process.chdir(ws);

  const memExt = await loadMemoryExtension(ws);
  const memoryToolEntry = memExt.tools.get("memory");
  const memoryTool = memoryToolEntry?.definition ?? memoryToolEntry;
  const memoryCmd = memExt.commands.get("memory");
  assert.ok(memoryTool && typeof memoryTool.execute === "function" && memoryCmd);

  const beforeStart = (memExt.handlers.get("before_agent_start") ?? [])[0];
  const onContext = (memExt.handlers.get("context") ?? [])[0];
  const onCompact = (memExt.handlers.get("session_compact") ?? [])[0];
  const onSessionStart = (memExt.handlers.get("session_start") ?? [])[0];
  const onSessionTree = (memExt.handlers.get("session_tree") ?? [])[0];
  const onAgentEnd = (memExt.handlers.get("agent_end") ?? [])[0];
  const onShutdown = (memExt.handlers.get("session_shutdown") ?? [])[0];

  // Create root + distractor notes to keep BM25 corpus >= 3 docs
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "MEMORY.md",
    file_text: "# Equaxis Memory Index\n- [Base](notes/base.md)\n"
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/base.md",
    file_text: "---\nname: Base Architecture\ndescription: General project baseline\ntype: project\n---\nBaseline notes for project setup."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/distractor.md",
    file_text: "---\nname: Distractor\ndescription: Unrelated CSS spacing rule\ntype: project\n---\nUse 4px grid for spacing."
  });

  // Record sibling forks: sess-root -> sess-a and sess-root -> sess-b
  const port = createFileMemoryPort({ cwd: ws, storage: "workspace", rootDir: ".equaxis/memory" });
  port.forkSession({ parentSessionId: "sess-root", childSessionId: "sess-a" });
  port.forkSession({ parentSessionId: "sess-root", childSessionId: "sess-b" });

  const notifications = [];
  const leafA = { value: "entry-a1" };
  const branchA = { value: [{ id: "entry-root" }, { id: "entry-a1" }] };
  const ctxA = createFakeCtx(ws, { sessionId: "sess-a", leafIdRef: leafA, branchRef: branchA, notifications });

  await onSessionStart({ type: "session_start" }, ctxA);
  const createRes = await memoryTool.execute(
    "tc-create-a",
    {
      command: "create",
      path: "notes/fork-a-secret.md",
      file_text:
        "---\nname: Fork A Decision\ndescription: ZephyrCache eviction threshold\ntype: project\n---\nZephyrCache uses LRU eviction at 512MB inside fork A."
    },
    undefined,
    undefined,
    ctxA
  );
  assert.equal(createRes.details.ok, true);
  assert.deepEqual(memExt.appendedEntries.at(-1), {
    customType: "equaxis-memory-mutation",
    data: { command: "create", relPath: "notes/fork-a-secret.md", sessionId: "sess-a" }
  });

  const rawForkA = fs.readFileSync(path.join(memRoot, "notes", "fork-a-secret.md"), "utf8");
  const parsedForkA = parseFrontmatter(rawForkA);
  assert.equal(parsedForkA.sourceSession, "sess-a");
  assert.equal(parsedForkA.sourceEntryId, "entry-a1");
  assert.equal(parsedForkA.sourceKind, "human");
  const lineageAfterCreate = readBranchLineage(memRoot);
  assert.equal(lineageAfterCreate.notes["notes/fork-a-secret.md"]?.sourceSession, "sess-a");
  assert.equal(lineageAfterCreate.notes["notes/fork-a-secret.md"]?.sourceEntryId, "entry-a1");

  // Sibling fork sess-b MUST NOT recall fork-a-secret.md via before_agent_start OR mid-turn compact context
  const leafB = { value: "entry-b1" };
  const branchB = { value: [{ id: "entry-root" }, { id: "entry-b1" }] };
  const ctxB = createFakeCtx(ws, { sessionId: "sess-b", leafIdRef: leafB, branchRef: branchB, notifications });
  await onSessionStart({ type: "session_start" }, ctxB);

  const recallB1 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "Tell me about ZephyrCache eviction threshold", systemPrompt: "static" },
    ctxB
  );
  assert.equal("systemPrompt" in (recallB1 ?? {}), false);
  assert.equal(Boolean(recallB1?.message?.content?.includes("ZephyrCache")), false);

  await onCompact({}, ctxB);
  const compactCtxRes = await onContext(
    { type: "context", messages: [{ role: "user", content: [{ type: "text", text: "Continue ZephyrCache" }] }] },
    ctxB
  );
  if (compactCtxRes?.messages) {
    const serialized = JSON.stringify(compactCtxRes.messages);
    assert.equal(serialized.includes("fork-a-secret.md"), false);
    assert.equal(serialized.includes("LRU eviction at 512MB"), false);
  }

  // Ensure mid-turn context reinject did NOT dirty loadedMemoryPaths: next before_agent_start still recalls shared base note
  const recallBaseAfterCompact = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "Tell me about Base Architecture baseline", systemPrompt: "static" },
    ctxB
  );
  assert.match(recallBaseAfterCompact?.message?.content ?? "", /Baseline notes for project setup/);

  // Verify /memory promote without path warns, then promote unlocks recall in sibling fork sess-b
  await memoryCmd.handler("promote", ctxB);
  assert.equal(notifications.at(-1)?.level, "warning");

  await memoryCmd.handler("promote notes/fork-a-secret.md", ctxB);
  assert.equal(notifications.at(-1)?.level, "info");
  assert.match(notifications.at(-1)?.msg ?? "", /Promoted \/memories\/notes\/fork-a-secret\.md/);
  assert.equal(parseFrontmatter(fs.readFileSync(path.join(memRoot, "notes", "fork-a-secret.md"), "utf8")).promoted, true);

  const recallB2 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "Tell me about ZephyrCache eviction threshold", systemPrompt: "static" },
    ctxB
  );
  assert.match(recallB2?.message?.content ?? "", /ZephyrCache uses LRU eviction at 512MB/);

  // Abandoned session_tree branch filtering within the same session
  const leafT = { value: "entry-abandoned" };
  const branchT = { value: [{ id: "entry-root" }, { id: "entry-abandoned" }] };
  const ctxT = createFakeCtx(ws, { sessionId: "sess-tree", leafIdRef: leafT, branchRef: branchT, notifications });
  await onSessionStart({ type: "session_start" }, ctxT);

  const treeNote = await memoryTool.execute(
    "tc-create-tree",
    {
      command: "create",
      path: "notes/abandoned-branch.md",
      file_text:
        "---\nname: Abandoned Plan\ndescription: ChronosQueue retry cap\ntype: project\n---\nChronosQueue retries strictly 9 times on the abandoned branch."
    },
    undefined,
    undefined,
    ctxT
  );
  assert.equal(treeNote.details.ok, true);

  // Active branch sees the note
  const recallTreeActive = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "What is the ChronosQueue retry cap?", systemPrompt: "static" },
    ctxT
  );
  assert.match(recallTreeActive?.message?.content ?? "", /ChronosQueue retries strictly 9 times/);

  // Verify agent_end writes entryId to transcript JSONL
  await onAgentEnd(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "What is the ChronosQueue retry cap?" }] },
        { role: "assistant", content: [{ type: "text", text: "It retries 9 times." }] }
      ]
    },
    ctxT
  );
  const txLines = fs
    .readFileSync(path.join(memRoot, "transcripts", "sess-tree.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(txLines.at(-1)?.entryId, "entry-abandoned");

  // Switch branch via session_tree: drop entry-abandoned -> note must be filtered out
  branchT.value = [{ id: "entry-root" }, { id: "entry-kept" }];
  leafT.value = "entry-kept";
  await onSessionTree({ type: "session_tree" }, ctxT);

  const recallTreeSwitched = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "What is the ChronosQueue retry cap?", systemPrompt: "static" },
    ctxT
  );
  assert.equal(Boolean(recallTreeSwitched?.message?.content?.includes("ChronosQueue")), false);

  await onShutdown({}, ctxT);
});

test("memory.ts Dream guard rejects hallucinations/protected edits, tags [dream-unverified], and /memory-dream history & rollback restore pre-Dream state", async (t) => {
  const iso = withIsolatedHome(null, "eq-mem-dream-int-home-");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "eq-mem-dream-int-ws-"));
  const prevCwd = process.cwd();
  t.after(async () => {
    try {
      await resetTelemetryHubs();
    } finally {
      process.chdir(prevCwd);
      await iso.restore();
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  const headSha = initGitRepo(ws);
  writeWorkspaceConfig(ws, { dream: { enabled: false, onShutdown: false, minIntervalHours: 1, minNewSessions: 1 } });
  const memRoot = path.join(ws, ".equaxis", "memory");
  process.chdir(ws);

  const preDreamIndex = "# Equaxis Memory Index\n- [Human](notes/human-note.md)\n- [Pinned](notes/pinned-note.md)\n";
  executeMemoryCommand(memRoot, { command: "create", path: "MEMORY.md", file_text: preDreamIndex });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/human-note.md",
    file_text:
      "---\nname: Human Decision\ndescription: Auth policy authored by human\ntype: feedback\nsourceKind: human\n---\nNever skip token verification in auth middleware."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/pinned-note.md",
    file_text:
      "---\nname: Pinned Rule\ndescription: Deployment invariant\ntype: project\npinned: true\n---\nProduction releases require signed manifests."
  });

  // Load extension and seed a real transcript turn via agent_end so dream handler invokes modelRegistry.complete
  const memExt = await loadMemoryExtension(ws);
  const dreamCmd = memExt.commands.get("memory-dream");
  const onSessionStart = (memExt.handlers.get("session_start") ?? [])[0];
  const beforeStart = (memExt.handlers.get("before_agent_start") ?? [])[0];
  const onAgentEnd = (memExt.handlers.get("agent_end") ?? [])[0];
  const onShutdown = (memExt.handlers.get("session_shutdown") ?? [])[0];

  const capturedSystemPrompts = [];
  const modelObj = { provider: "mock", id: "mock-dream" };
  const modelRegistry = {
    find: () => modelObj,
    hasConfiguredAuth: () => true,
    complete: async (_model, req) => {
      capturedSystemPrompts.push(String(req?.systemPrompt ?? ""));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify([
              {
                command: "create",
                path: "notes/hallucinated.md",
                file_text:
                  '---\nname: Fake\ndescription: References missing file\ntype: project\nrelatedFiles: ["src/does-not-exist.ts"]\n---\nThis hallucinated note cites a missing file and must fail.'
              },
              { command: "delete", path: "notes/human-note.md" },
              { command: "delete", path: "notes/pinned-note.md" },
              {
                command: "create",
                path: "notes/dream-unverified-hint.md",
                file_text:
                  "---\nname: Unverified Hint\ndescription: VortexBus timeout behavior\ntype: project\n---\nVortexBus appeared to time out after 1500ms during discussion."
              },
              {
                command: "create",
                path: "notes/dream-verified-fact.md",
                file_text:
                  '---\nname: Verified Fact\ndescription: Stable real module export\ntype: project\nrelatedFiles: ["src/real.ts"]\n---\nThe real module exports stable=true for integration tests.'
              }
            ])
          }
        ]
      };
    }
  };

  const notifications = [];
  const ctx = createFakeCtx(ws, {
    sessionId: "sess-dream-1",
    leafIdRef: { value: "e-d1" },
    branchRef: { value: [{ id: "e-d1" }] },
    notifications,
    modelRegistry,
    model: modelObj
  });

  await onSessionStart({ type: "session_start" }, ctx);
  await beforeStart({ type: "before_agent_start", messageType: "user", prompt: "Discuss VortexBus" }, ctx);
  await onAgentEnd(
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "Discuss VortexBus timeout behavior" }] },
        { role: "assistant", content: [{ type: "text", text: "Let us record what we learned." }] }
      ]
    },
    ctx
  );

  // Trigger /memory-dream
  await dreamCmd.handler("", ctx);
  assert.ok(capturedSystemPrompts.length === 1);
  assert.match(capturedSystemPrompts[0], /relatedFiles/);
  assert.match(capturedSystemPrompts[0], /sourceSessions/);
  assert.match(capturedSystemPrompts[0], /pinned:\s*true/);
  assert.match(capturedSystemPrompts[0], /sourceKind:\s*human/);

  // Hallucinated file rejected; human & pinned notes preserved
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "hallucinated.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "human-note.md")), true);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "pinned-note.md")), true);

  // Valid dream notes tagged properly and exposed via scanMemoryFiles
  const scanned = scanMemoryFiles(memRoot);
  const unverifiedEntry = scanned.find((f) => f.relPath === "notes/dream-unverified-hint.md");
  const verifiedEntry = scanned.find((f) => f.relPath === "notes/dream-verified-fact.md");
  assert.ok(unverifiedEntry);
  assert.equal(unverifiedEntry.sourceKind, "dream");
  assert.equal(unverifiedEntry.dreamVerified, false);
  assert.equal(unverifiedEntry.dreamCycle, 1);
  assert.deepEqual(unverifiedEntry.sourceSessions, ["sess-dream-1"]);
  assert.ok(verifiedEntry);
  assert.equal(verifiedEntry.sourceKind, "dream");
  assert.equal(verifiedEntry.dreamVerified, true);
  assert.equal(verifiedEntry.anchorCommit, headSha);

  // loadInjectedContext annotates [dream-unverified] ONLY on dreamVerified: false
  const port = createFileMemoryPort({ cwd: ws, storage: "workspace", rootDir: ".equaxis/memory" });
  const unverifiedCtx = await port.loadInjectedContext({ prompt: "VortexBus timeout behavior" });
  assert.match(unverifiedCtx.text, /\[dream-unverified\]/);

  const verifiedCtx = await port.loadInjectedContext({ prompt: "stable real module export" });
  assert.match(verifiedCtx.text, /real module exports stable=true/);
  assert.equal(verifiedCtx.text.includes("[dream-unverified]"), false);

  // /memory-dream history reports cycle #1 with applied=2, rejected=3
  notifications.length = 0;
  await dreamCmd.handler("history", ctx);
  assert.equal(notifications.at(-1)?.level, "info");
  assert.match(notifications.at(-1)?.msg ?? "", /\[cycle #1\].*applied=2.*rejected=3/);

  // /memory-dream rollback invalid warns cleanly
  notifications.length = 0;
  await dreamCmd.handler("rollback not-a-number", ctx);
  assert.equal(notifications.at(-1)?.level, "warning");

  // /memory-dream rollback 1 restores MEMORY.md and removes both created Dream notes
  notifications.length = 0;
  await dreamCmd.handler("rollback 1", ctx);
  assert.equal(notifications.at(-1)?.level, "info");
  assert.match(notifications.at(-1)?.msg ?? "", /Rolled back Dream cycle #1/);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "dream-unverified-hint.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "dream-verified-fact.md")), false);
  assert.equal(fs.readFileSync(path.join(memRoot, "MEMORY.md"), "utf8"), preDreamIndex);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "human-note.md")), true);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "pinned-note.md")), true);

  // History now includes rollback entry
  notifications.length = 0;
  await dreamCmd.handler("history", ctx);
  assert.match(notifications.at(-1)?.msg ?? "", /\[rollback\] cycle #1/);

  await onShutdown({}, ctx);
});

test("memory.ts calls pi.appendEntry on create, and syncSessionMemoryRewind/Fork rebuild MEMORY.md with zero side effects on uninitialized projects", async (t) => {
  const iso = withIsolatedHome(null, "eq-mem-sync-home-");
  const uninitWs = fs.mkdtempSync(path.join(os.tmpdir(), "eq-mem-uninit-"));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "eq-mem-sync-ws-"));
  t.after(async () => {
    try {
      await resetTelemetryHubs();
    } finally {
      await iso.restore();
      fs.rmSync(uninitWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  // 1) Zero disk side effects on uninitialized memoryRoot
  const uninitMemRoot = resolveMemoryRoot({ cwd: uninitWs, homeDir: iso.home });
  assert.equal(fs.existsSync(uninitMemRoot), false);
  const uninitPort = createFileMemoryPort({ cwd: uninitWs, homeDir: iso.home });
  assert.equal(uninitPort.status().initialized, false);
  assert.deepEqual(await uninitPort.search("anything"), []);
  assert.deepEqual(await uninitPort.recall("anything"), []);
  assert.equal((await uninitPort.loadInjectedContext({ prompt: "anything" })).empty, true);
  assert.deepEqual(uninitPort.dreamHistory(), []);
  assert.equal(uninitPort.rewindSession({ sessionId: "s1", removedEntryIds: ["e1"] }).skipped, true);
  assert.equal(uninitPort.forkSession({ parentSessionId: "s1", childSessionId: "s2" }).skipped, true);
  assert.equal(syncSessionMemoryRewind({ cwd: uninitWs, homeDir: iso.home, sessionId: "s1", removedEntryIds: ["e1"] }).skipped, true);
  assert.equal(syncSessionMemoryFork({ cwd: uninitWs, homeDir: iso.home, parentSessionId: "s1", childSessionId: "s2" }).skipped, true);
  assert.equal(fs.existsSync(uninitMemRoot), false, "read-only and uninitialized sync APIs must not create memoryRoot");

  // Null memory port implements new methods safely
  const nullPort = createNullMemoryPort();
  assert.equal(nullPort.rollbackDream().ok, false);
  assert.deepEqual(nullPort.dreamHistory(), []);
  assert.equal(nullPort.promoteNote("notes/a.md").ok, false);
  assert.equal(nullPort.rewindSession({ sessionId: "s1" }).skipped, true);
  assert.equal(nullPort.forkSession({ parentSessionId: "s1", childSessionId: "s2" }).skipped, true);

  // 2) Verify pi.appendEntry("equaxis-memory-mutation", ...) fires when invoking memory.ts directly
  const { default: equaxisMemory } = await import("../.pi/extensions/memory.ts");
  const handlers = new Map();
  const tools = new Map();
  const appended = [];
  const fakePi = {
    on: (name, fn) => handlers.set(name, fn),
    registerTool: (def) => tools.set(def.name, def),
    registerCommand: () => {},
    appendEntry: (customType, data) => appended.push({ customType, data }),
    getActiveTools: () => []
  };
  writeWorkspaceConfig(ws, { storage: "project-global" });
  const wsMemRoot = resolveMemoryRoot({ cwd: ws, homeDir: iso.home });
  const notifications = [];
  const ctx = createFakeCtx(ws, {
    sessionId: "sess-parent",
    leafIdRef: { value: "e-keep" },
    branchRef: { value: [{ id: "e-keep" }] },
    notifications
  });
  equaxisMemory(fakePi);
  await handlers.get("session_start")({ type: "session_start" }, ctx);

  await tools.get("memory").execute(
    "tc-keep",
    {
      command: "create",
      path: "notes/kept-note.md",
      file_text: "---\nname: Kept Note\ndescription: Survives rewind\ntype: project\n---\nKept before rewind point."
    },
    undefined,
    undefined,
    ctx
  );
  assert.deepEqual(appended.at(-1), {
    customType: "equaxis-memory-mutation",
    data: { command: "create", relPath: "notes/kept-note.md", sessionId: "sess-parent" }
  });

  // Record kept turn and tail turn
  await handlers.get("before_agent_start")({ type: "before_agent_start", messageType: "user", prompt: "kept turn" }, ctx);
  await handlers.get("agent_end")(
    { messages: [{ role: "user", content: [{ type: "text", text: "kept turn" }] }, { role: "assistant", content: [{ type: "text", text: "ok kept" }] }] },
    ctx
  );

  // Fork before tail note/turn via exported syncSessionMemoryFork
  const forkRes = syncSessionMemoryFork({
    cwd: ws,
    homeDir: iso.home,
    parentSessionId: "sess-parent",
    childSessionId: "sess-child",
    forkPointEntryId: "e-keep"
  });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.skipped, false);
  assert.equal(forkRes.transcriptsCopied, 1);
  assert.equal(fs.existsSync(path.join(wsMemRoot, BRANCH_LINEAGE_FILE)), true);
  const childTx = JSON.parse(fs.readFileSync(path.join(wsMemRoot, "transcripts", "sess-child.jsonl"), "utf8").trim());
  assert.equal(childTx.sessionId, "sess-child");
  assert.equal(childTx.parentSessionId, "sess-parent");

  // Create tail note + tail turn in sess-parent
  ctx.sessionManager.getLeafId = () => "e-tail";
  ctx.sessionManager.getBranch = () => [{ id: "e-keep" }, { id: "e-tail" }];
  await tools.get("memory").execute(
    "tc-tail",
    {
      command: "create",
      path: "notes/tail-note.md",
      file_text: "---\nname: Tail Note\ndescription: Dropped by rewind\ntype: project\n---\nTail note to quarantine on rewind."
    },
    undefined,
    undefined,
    ctx
  );
  await handlers.get("before_agent_start")({ type: "before_agent_start", messageType: "user", prompt: "tail turn" }, ctx);
  await handlers.get("agent_end")(
    { messages: [{ role: "user", content: [{ type: "text", text: "tail turn" }] }, { role: "assistant", content: [{ type: "text", text: "ok tail" }] }] },
    ctx
  );

  // Seed MEMORY.md containing both notes before rewind
  executeMemoryCommand(
    wsMemRoot,
    {
      command: "create",
      path: "MEMORY.md",
      file_text: "# Equaxis Memory Index\n- [Kept](notes/kept-note.md)\n- [Tail](notes/tail-note.md)\n"
    },
    { overwrite: true }
  );

  // Exported syncSessionMemoryRewind must prune transcript, quarantine tail note, and rebuild MEMORY.md by default
  const rewindRes = syncSessionMemoryRewind({
    cwd: ws,
    homeDir: iso.home,
    sessionId: "sess-parent",
    removedEntryIds: ["e-tail"]
  });
  assert.equal(rewindRes.ok, true);
  assert.equal(rewindRes.transcriptsPruned, 1);
  assert.deepEqual(rewindRes.notesRolledBack, ["notes/tail-note.md"]);
  assert.ok(rewindRes.quarantineDir?.includes(REWIND_QUARANTINE_DIR));
  assert.equal(fs.existsSync(path.join(wsMemRoot, "notes", "tail-note.md")), false);
  assert.equal(fs.existsSync(path.join(wsMemRoot, "notes", "kept-note.md")), true);
  assert.equal(fs.existsSync(path.join(rewindRes.quarantineDir, "notes", "tail-note.md")), true);

  const rebuiltIndex = fs.readFileSync(path.join(wsMemRoot, "MEMORY.md"), "utf8");
  assert.match(rebuiltIndex, /notes\/kept-note\.md/);
  assert.equal(rebuiltIndex.includes("notes/tail-note.md"), false, "rebuilt MEMORY.md must drop rolled-back tail note");

  const remainingTx = fs
    .readFileSync(path.join(wsMemRoot, "transcripts", "sess-parent.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(remainingTx.length, 1);
  assert.equal(remainingTx[0].entryId, "e-keep");

  await handlers.get("session_shutdown")({}, ctx);
});
