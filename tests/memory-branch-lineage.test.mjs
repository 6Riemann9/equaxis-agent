import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";
import {
  BRANCH_LINEAGE_FILE,
  REWIND_QUARANTINE_DIR,
  clearNoteProvenance,
  computeBranchVisibility,
  moveNoteProvenance,
  promoteNoteToProject,
  readBranchLineage,
  recordNoteProvenance,
  recordSessionFork,
  rollbackSessionMemoryTail,
  syncSessionMemoryFork,
  syncSessionMemoryRewind
} from "../packages/memory/branch-lineage.mjs";
import { createFileMemoryPort } from "../packages/memory/index.mjs";
import { resolveMemoryRoot } from "../packages/memory/paths.mjs";
import {
  appendTranscriptTurn,
  forkTranscriptTurns,
  rewindTranscriptTurns
} from "../packages/memory/transcripts.mjs";

function makeTempDir(t, prefix = "equaxis-lineage-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function writeNote(memoryRoot, relPath, content, mtimeMs = null) {
  const absPath = path.join(memoryRoot, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");
  if (Number.isFinite(mtimeMs)) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(absPath, sec, sec);
  }
  return absPath;
}

function readTranscriptLines(filePath) {
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("appendTranscriptTurn records optional entryId/parentSessionId and rewindTranscriptTurns prunes atomically", (t) => {
  const memoryRoot = path.join(makeTempDir(t), "memory");
  const missingRoot = path.join(makeTempDir(t), "never-created");

  // Uninitialized memoryRoot: zero disk side effects
  const missingRes = rewindTranscriptTurns(missingRoot, "sess-1", {
    removedEntryIds: ["e1"],
    afterTimestampMs: 1000
  });
  assert.deepEqual(missingRes, {
    ok: true,
    sessionId: "sess-1",
    pruned: 0,
    kept: 0,
    skipped: true
  });
  assert.equal(fs.existsSync(missingRoot), false);

  const t1 = "2026-12-01T10:00:00.000Z";
  const t2 = "2026-12-01T10:01:00.000Z";
  const t3 = "2026-12-01T10:02:00.000Z";

  const first = appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-1",
    userPrompt: "legacy turn without provenance",
    assistantSummary: "ok",
    timestamp: t1
  });
  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-1",
    userPrompt: "branch turn",
    assistantSummary: "done",
    timestamp: t2,
    entryId: "e-2",
    parentSessionId: "parent/session"
  });
  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-1",
    userPrompt: "tail turn",
    assistantSummary: "tail",
    timestamp: t3,
    entryId: "e-3"
  });

  const initialTurns = readTranscriptLines(first.filePath);
  assert.equal(initialTurns.length, 3);
  assert.equal("entryId" in initialTurns[0], false);
  assert.equal("parentSessionId" in initialTurns[0], false);
  assert.equal(initialTurns[1].entryId, "e-2");
  assert.equal(initialTurns[1].parentSessionId, "parent_session");

  // No-match rewind must not create a write lock file
  const noop = rewindTranscriptTurns(memoryRoot, "sess-1", {
    removedEntryIds: ["nonexistent"],
    afterTimestampMs: Date.parse("2026-12-02T00:00:00.000Z")
  });
  assert.equal(noop.pruned, 0);
  assert.equal(noop.kept, 3);
  assert.equal(fs.existsSync(path.join(memoryRoot, ".memory-write.lock")), false);

  // Prune one entry by entryId and one by timestamp
  fs.appendFileSync(first.filePath, "{corrupt-jsonl-line\n", "utf8");
  const pruned = rewindTranscriptTurns(memoryRoot, "sess-1", {
    removedEntryIds: ["e-2"],
    afterTimestampMs: Date.parse(t2)
  });
  assert.equal(pruned.ok, true);
  assert.equal(pruned.pruned, 2);
  assert.equal(pruned.kept, 1);

  const rawAfter = fs.readFileSync(first.filePath, "utf8").split(/\r?\n/).filter(Boolean);
  assert.equal(rawAfter.length, 2);
  assert.equal(JSON.parse(rawAfter[0]).userPrompt, "legacy turn without provenance");
  assert.equal(rawAfter[1], "{corrupt-jsonl-line");
});

test("forkTranscriptTurns copies up to cutoff, rewrites sessionId/parentSessionId, and guards against overwrite/self-fork/empty output", (t) => {
  const memoryRoot = path.join(makeTempDir(t), "memory");
  const t1 = "2026-12-01T08:00:00.000Z";
  const t2 = "2026-12-01T08:05:00.000Z";
  const t3 = "2026-12-01T08:10:00.000Z";

  // Missing source: zero disk side effects
  assert.deepEqual(forkTranscriptTurns(memoryRoot, "missing", "child"), {
    ok: true,
    copied: 0,
    skipped: true
  });
  assert.equal(fs.existsSync(memoryRoot), false);

  appendTranscriptTurn(memoryRoot, {
    sessionId: "root-a",
    userPrompt: "turn 1",
    timestamp: t1,
    entryId: "e1"
  });
  appendTranscriptTurn(memoryRoot, {
    sessionId: "root-a",
    userPrompt: "turn 2",
    timestamp: t2,
    entryId: "e2"
  });
  appendTranscriptTurn(memoryRoot, {
    sessionId: "root-a",
    userPrompt: "turn 3",
    timestamp: t3,
    entryId: "e3"
  });

  // Self-fork skipped
  assert.deepEqual(forkTranscriptTurns(memoryRoot, "root-a", "root-a"), {
    ok: true,
    copied: 0,
    skipped: true
  });

  // Cutoff before all turns must not create a 0-byte file (prevents inflating Dream session count)
  const emptyFork = forkTranscriptTurns(memoryRoot, "root-a", "child-empty", {
    upToTimestampMs: Date.parse("2026-12-01T07:00:00.000Z")
  });
  assert.equal(emptyFork.ok, true);
  assert.equal(emptyFork.copied, 0);
  assert.equal(fs.existsSync(path.join(memoryRoot, "transcripts", "child-empty.jsonl")), false);

  const forked = forkTranscriptTurns(memoryRoot, "root-a", "child-b", {
    upToTimestampMs: Date.parse(t2)
  });
  assert.equal(forked.ok, true);
  assert.equal(forked.copied, 2);
  const childTurns = readTranscriptLines(forked.filePath);
  assert.equal(childTurns.length, 2);
  assert.deepEqual(
    childTurns.map((x) => ({ id: x.entryId, s: x.sessionId, p: x.parentSessionId })),
    [
      { id: "e1", s: "child-b", p: "root-a" },
      { id: "e2", s: "child-b", p: "root-a" }
    ]
  );

  // Existing target is never overwritten
  const secondAttempt = forkTranscriptTurns(memoryRoot, "root-a", "child-b");
  assert.deepEqual(secondAttempt, { ok: true, copied: 0, skipped: true });
  assert.equal(readTranscriptLines(forked.filePath).length, 2);

  // Dangling symlink target is rejected without touching outside path
  const outsideTarget = path.join(makeTempDir(t), "outside.jsonl");
  const symlinkDst = path.join(memoryRoot, "transcripts", "child-sym.jsonl");
  try {
    fs.symlinkSync(outsideTarget, symlinkDst);
    const symAttempt = forkTranscriptTurns(memoryRoot, "root-a", "child-sym");
    assert.deepEqual(symAttempt, { ok: true, copied: 0, skipped: true });
    assert.equal(fs.existsSync(outsideTarget), false);
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }
});

test("readBranchLineage, recordNoteProvenance, and recordSessionFork handle uninitialized roots, corruption, and traversal safely", (t) => {
  const missingRoot = path.join(makeTempDir(t), "not-initialized");
  assert.deepEqual(readBranchLineage(missingRoot), {
    schemaVersion: 1,
    sessions: {},
    notes: {}
  });
  assert.deepEqual(
    recordSessionFork(missingRoot, { parentSessionId: "p", childSessionId: "c" }),
    { ok: true, skipped: true, transcriptsCopied: 0 }
  );
  assert.equal(fs.existsSync(missingRoot), false);

  const memoryRoot = path.join(makeTempDir(t), "memory");
  fs.mkdirSync(memoryRoot, { recursive: true });
  const lineagePath = path.join(memoryRoot, BRANCH_LINEAGE_FILE);
  fs.writeFileSync(lineagePath, "{broken-json", "utf8");
  assert.deepEqual(readBranchLineage(memoryRoot), {
    schemaVersion: 1,
    sessions: {},
    notes: {}
  });

  // Prototype-pollution keys ignored
  fs.writeFileSync(
    lineagePath,
    '{"schemaVersion":1,"sessions":{"__proto__":{"parentSessionId":"evil"}},"notes":{"constructor":{"sourceSession":"evil"}}}',
    "utf8"
  );
  const sanitized = readBranchLineage(memoryRoot);
  assert.deepEqual(sanitized.sessions, {});
  assert.deepEqual(sanitized.notes, {});

  assert.throws(() =>
    recordNoteProvenance(memoryRoot, "../escape.md", { sourceSession: "sess-a" })
  );
  assert.throws(() =>
    recordNoteProvenance(memoryRoot, ".branch-lineage.json", { sourceSession: "sess-a" })
  );

  const rec = recordNoteProvenance(memoryRoot, "/memories/notes/foo.md", {
    sourceSession: "sess-a",
    sourceEntryId: "entry-a1",
    createdAtMs: 1700000000000
  });
  assert.equal(rec.ok, true);
  assert.equal(rec.relPath, "notes/foo.md");

  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-a",
    userPrompt: "origin",
    timestamp: "2026-12-01T09:00:00.000Z",
    entryId: "entry-a1"
  });
  const forkRes = recordSessionFork(memoryRoot, {
    parentSessionId: "sess-a",
    childSessionId: "sess-b",
    forkPointTimestampMs: Date.parse("2026-12-01T09:05:00.000Z"),
    forkPointEntryId: "entry-a1"
  });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.skipped, false);
  assert.equal(forkRes.transcriptsCopied, 1);

  const loaded = readBranchLineage(memoryRoot);
  assert.equal(loaded.sessions["sess-b"].parentSessionId, "sess-a");
  assert.equal(loaded.sessions["sess-b"].forkPointEntryId, "entry-a1");
  assert.equal(loaded.notes["notes/foo.md"].sourceSession, "sess-a");
});

test("computeBranchVisibility isolates sibling/descendant/abandoned/quarantined notes while preserving legacy, unrelated, ancestor, promoted, and dream notes", (t) => {
  const missingRoot = path.join(makeTempDir(t), "missing-vis");
  const emptyVis = computeBranchVisibility(missingRoot, { sessionId: "sess-a" });
  assert.equal(emptyVis.hiddenNotePaths.size, 0);
  assert.equal(fs.existsSync(missingRoot), false);

  const memoryRoot = path.join(makeTempDir(t), "memory");
  fs.mkdirSync(memoryRoot, { recursive: true });

  // Fork family: root -> branch-b -> grandchild-c; root -> branch-d
  // Unrelated family: other-x -> other-y
  recordSessionFork(memoryRoot, { parentSessionId: "root", childSessionId: "branch-b" });
  recordSessionFork(memoryRoot, { parentSessionId: "branch-b", childSessionId: "grandchild-c" });
  recordSessionFork(memoryRoot, { parentSessionId: "root", childSessionId: "branch-d" });
  recordSessionFork(memoryRoot, { parentSessionId: "other-x", childSessionId: "other-y" });

  recordNoteProvenance(memoryRoot, "notes/root-note.md", { sourceSession: "root", sourceEntryId: "r1" });
  recordNoteProvenance(memoryRoot, "notes/b-live.md", { sourceSession: "branch-b", sourceEntryId: "b1" });
  recordNoteProvenance(memoryRoot, "notes/b-abandoned.md", { sourceSession: "branch-b", sourceEntryId: "b2" });
  recordNoteProvenance(memoryRoot, "notes/c-descendant.md", { sourceSession: "grandchild-c", sourceEntryId: "c1" });
  recordNoteProvenance(memoryRoot, "notes/d-sibling.md", { sourceSession: "branch-d", sourceEntryId: "d1" });
  recordNoteProvenance(memoryRoot, "notes/d-promoted.md", { sourceSession: "branch-d", sourceEntryId: "d2", promoted: true });
  recordNoteProvenance(memoryRoot, "notes/other-note.md", { sourceSession: "other-y", sourceEntryId: "y1" });

  // Mark one note as quarantined directly via lineage JSON
  const rawLineage = readBranchLineage(memoryRoot);
  rawLineage.notes["notes/root-quarantined.md"] = {
    sourceSession: "root",
    sourceEntryId: "r9",
    createdAtMs: 1,
    promoted: false,
    quarantinedByRewind: true,
    quarantinedAt: "2026-12-01T12:00:00.000Z"
  };
  fs.writeFileSync(path.join(memoryRoot, BRANCH_LINEAGE_FILE), JSON.stringify(rawLineage), "utf8");

  const files = [
    { relPath: "notes/legacy.md", raw: "---\nname: legacy\n---\nold note" },
    {
      relPath: "notes/d-dream.md",
      raw: "---\nname: dream\nsourceSession: branch-d\nsourceKind: dream\n---\nconsolidated"
    },
    {
      relPath: "notes/d-fm-only.md",
      raw: "---\nname: fm\nsourceSession: branch-d\n---\nsibling via frontmatter"
    },
    {
      relPath: "notes/d-fm-promoted.md",
      raw: "---\nname: fm-prom\nsourceSession: branch-d\npromoted: true\n---\nshared"
    }
  ];

  const vis = computeBranchVisibility(memoryRoot, {
    sessionId: "branch-b",
    branchEntryIds: ["b1"],
    files
  });

  assert.deepEqual([...vis.allowedSessions].sort(), ["branch-b", "root"]);
  assert.deepEqual([...vis.siblingSessions].sort(), ["branch-d", "grandchild-c"]);
  assert.deepEqual(
    [...vis.hiddenNotePaths].sort(),
    [
      "notes/b-abandoned.md",
      "notes/c-descendant.md",
      "notes/d-fm-only.md",
      "notes/d-sibling.md",
      "notes/root-quarantined.md"
    ]
  );

  // Explicit ancestorSessionIds merges cleanly
  const explicitVis = computeBranchVisibility(memoryRoot, {
    sessionId: "grandchild-c",
    ancestorSessionIds: ["branch-d"],
    files
  });
  assert.equal(explicitVis.allowedSessions.has("branch-d"), true);
  assert.equal(explicitVis.hiddenNotePaths.has("notes/d-sibling.md"), false);

  // Cycle guard terminates without infinite loop
  const cycleRoot = path.join(makeTempDir(t), "cycle");
  fs.mkdirSync(cycleRoot, { recursive: true });
  fs.writeFileSync(
    path.join(cycleRoot, BRANCH_LINEAGE_FILE),
    JSON.stringify({
      schemaVersion: 1,
      sessions: {
        "cyc-a": { parentSessionId: "cyc-b", forkPointTimestampMs: null, forkPointEntryId: null, createdAt: "" },
        "cyc-b": { parentSessionId: "cyc-a", forkPointTimestampMs: null, forkPointEntryId: null, createdAt: "" }
      },
      notes: {}
    }),
    "utf8"
  );
  const cycVis = computeBranchVisibility(cycleRoot, { sessionId: "cyc-a" });
  assert.deepEqual([...cycVis.allowedSessions].sort(), ["cyc-a", "cyc-b"]);
  assert.equal(cycVis.siblingSessions.size, 0);
});

test("promoteNoteToProject updates lineage and YAML frontmatter idempotently while respecting symlinks and maxFileBytes", (t) => {
  const missingRoot = path.join(makeTempDir(t), "missing-prom");
  assert.equal(promoteNoteToProject(missingRoot, "notes/a.md").code, "ENOENT");
  assert.equal(fs.existsSync(missingRoot), false);

  const memoryRoot = path.join(makeTempDir(t), "memory");
  const noteWithFm = writeNote(
    memoryRoot,
    "notes/with-fm.md",
    "---\nname: \"FM\"\ntype: project\npromoted: false\n---\n\nbody\n"
  );
  const notePlain = writeNote(memoryRoot, "notes/plain.md", "# Plain Heading\n\nsimple body\n");
  const noteTight = writeNote(memoryRoot, "notes/tight.md", "---\nname: \"T\"\n---\n\n123456\n");

  const r1 = promoteNoteToProject(memoryRoot, "notes/with-fm.md");
  assert.equal(r1.ok, true);
  assert.equal(r1.promoted, true);
  const updatedWithFm = fs.readFileSync(noteWithFm, "utf8");
  assert.match(updatedWithFm, /^promoted: true$/m);
  assert.equal((updatedWithFm.match(/^promoted:/gm) ?? []).length, 1);

  // Idempotent second call
  const r1b = promoteNoteToProject(memoryRoot, "notes/with-fm.md");
  assert.equal(r1b.ok, true);
  assert.equal((fs.readFileSync(noteWithFm, "utf8").match(/^promoted:/gm) ?? []).length, 1);

  // Synthesize frontmatter when missing
  const r2 = promoteNoteToProject(memoryRoot, "notes/plain.md");
  assert.equal(r2.ok, true);
  const updatedPlain = fs.readFileSync(notePlain, "utf8");
  assert.match(updatedPlain, /^---\n/);
  assert.match(updatedPlain, /^promoted: true$/m);
  assert.match(updatedPlain, /# Plain Heading/);

  // Respects maxFileBytes (still marks promoted in lineage)
  const r3 = promoteNoteToProject(memoryRoot, "notes/tight.md", { maxFileBytes: 10 });
  assert.equal(r3.ok, true);
  assert.equal(r3.frontmatterUpdated, false);
  assert.equal(readBranchLineage(memoryRoot).notes["notes/tight.md"].promoted, true);
  assert.doesNotMatch(fs.readFileSync(noteTight, "utf8"), /promoted:/);

  // Rejects protected paths and symlinks
  assert.equal(promoteNoteToProject(memoryRoot, ".branch-lineage.json").code, "FORBIDDEN");
  const symPath = path.join(memoryRoot, "notes", "sym.md");
  try {
    fs.symlinkSync(noteWithFm, symPath);
    assert.equal(promoteNoteToProject(memoryRoot, "notes/sym.md").code, "FORBIDDEN");
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }
});

test("rollbackSessionMemoryTail quarantines tail notes, preserves promoted/dream/other notes, unlinks symlinks safely, and calls rebuildIndex", (t) => {
  const missingRoot = path.join(makeTempDir(t), "missing-rb");
  assert.deepEqual(
    rollbackSessionMemoryTail(missingRoot, { sessionId: "s1", cutoffTimestampMs: 1000 }),
    {
      ok: true,
      skipped: true,
      transcriptsPruned: 0,
      notesRolledBack: [],
      quarantineDir: null
    }
  );
  assert.equal(fs.existsSync(missingRoot), false);

  const memoryRoot = path.join(makeTempDir(t), "memory");
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const cutoffMs = baseMs + 2000;

  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-r",
    userPrompt: "keep",
    timestamp: new Date(baseMs + 1000).toISOString(),
    entryId: "e-keep"
  });
  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-r",
    userPrompt: "drop",
    timestamp: new Date(baseMs + 3000).toISOString(),
    entryId: "e-drop"
  });

  const keepPath = writeNote(memoryRoot, "notes/keep.md", "---\nname: keep\n---\nkeep", baseMs + 1000);
  recordNoteProvenance(memoryRoot, "notes/keep.md", {
    sourceSession: "sess-r",
    sourceEntryId: "e-keep",
    createdAtMs: baseMs + 1000
  });

  const dropByTimePath = writeNote(memoryRoot, "notes/drop-time.md", "---\nname: dt\n---\ntail content", baseMs + 3000);
  recordNoteProvenance(memoryRoot, "notes/drop-time.md", {
    sourceSession: "sess-r",
    sourceEntryId: "e-other",
    createdAtMs: baseMs + 3000
  });

  const dropByEntryPath = writeNote(
    memoryRoot,
    "notes/drop-entry.md",
    "---\nname: de\nsourceSession: sess-r\nsourceEntryId: e-drop\n---\nentry tail",
    baseMs + 500
  );

  const promotedPath = writeNote(memoryRoot, "notes/promoted.md", "---\nname: p\npromoted: true\n---\nsafe", baseMs + 4000);
  recordNoteProvenance(memoryRoot, "notes/promoted.md", {
    sourceSession: "sess-r",
    sourceEntryId: "e-drop",
    createdAtMs: baseMs + 4000,
    promoted: true
  });

  const dreamPath = writeNote(
    memoryRoot,
    "notes/dream.md",
    "---\nname: d\nsourceSession: sess-r\nsourceEntryId: e-drop\nsourceKind: dream\n---\ndream",
    baseMs + 4000
  );

  const otherPath = writeNote(memoryRoot, "notes/other.md", "---\nname: o\n---\nother", baseMs + 4000);
  recordNoteProvenance(memoryRoot, "notes/other.md", {
    sourceSession: "sess-other",
    sourceEntryId: "e-drop",
    createdAtMs: baseMs + 4000
  });

  // Internal symlink should be unlinked without touching target
  const targetInside = writeNote(memoryRoot, "notes/sym-target.md", "---\nname: t\n---\ntarget", baseMs + 500);
  const symNote = path.join(memoryRoot, "notes", "tail-link.md");
  let symCreated = false;
  try {
    fs.symlinkSync(targetInside, symNote);
    recordNoteProvenance(memoryRoot, "notes/tail-link.md", {
      sourceSession: "sess-r",
      sourceEntryId: "e-drop",
      createdAtMs: baseMs + 4000
    });
    symCreated = true;
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }

  let rebuiltRoot = null;
  const rb = rollbackSessionMemoryTail(memoryRoot, {
    sessionId: "sess-r",
    cutoffTimestampMs: cutoffMs,
    removedEntryIds: ["e-drop"],
    now: () => baseMs + 9000,
    rebuildIndex: (root) => {
      rebuiltRoot = root;
    }
  });

  assert.equal(rb.ok, true);
  assert.equal(rb.skipped, false);
  assert.equal(rb.transcriptsPruned, 1);
  assert.equal(rebuiltRoot, path.resolve(memoryRoot));
  assert.ok(rb.quarantineDir?.startsWith(path.join(memoryRoot, REWIND_QUARANTINE_DIR)));

  assert.equal(fs.existsSync(keepPath), true);
  assert.equal(fs.existsSync(promotedPath), true);
  assert.equal(fs.existsSync(dreamPath), true);
  assert.equal(fs.existsSync(otherPath), true);
  assert.equal(fs.existsSync(dropByTimePath), false);
  assert.equal(fs.existsSync(dropByEntryPath), false);

  assert.equal(
    fs.readFileSync(path.join(rb.quarantineDir, "notes", "drop-time.md"), "utf8"),
    "---\nname: dt\n---\ntail content"
  );
  assert.equal(
    fs.readFileSync(path.join(rb.quarantineDir, "notes", "drop-entry.md"), "utf8"),
    "---\nname: de\nsourceSession: sess-r\nsourceEntryId: e-drop\n---\nentry tail"
  );

  if (symCreated) {
    assert.equal(fs.lstatSync(symNote, { throwIfNoEntry: false }), undefined);
    assert.equal(fs.existsSync(targetInside), true);
    assert.equal(fs.existsSync(path.join(rb.quarantineDir, "notes", "tail-link.md")), false);
  }

  const lineageAfter = readBranchLineage(memoryRoot);
  assert.equal(lineageAfter.notes["notes/drop-time.md"].quarantinedByRewind, true);
  assert.equal(lineageAfter.notes["notes/drop-entry.md"].quarantinedByRewind, true);
  assert.equal(lineageAfter.notes["notes/promoted.md"].quarantinedByRewind, undefined);
});

test("syncSessionMemoryFork and syncSessionMemoryRewind respect uninitialized roots and run end-to-end when initialized", (t) => {
  const iso = withIsolatedHome(t, "equaxis-sync-home-");
  const cwd = path.join(makeTempDir(t), "workspace");
  fs.mkdirSync(cwd, { recursive: true });

  const resolvedRoot = resolveMemoryRoot({
    cwd,
    storage: "project-global",
    rootDir: ".equaxis/memory",
    homeDir: iso.homeDir,
    env: iso.env
  });

  // Uninitialized memoryRoot: zero disk side effects
  assert.deepEqual(
    syncSessionMemoryFork({
      cwd,
      homeDir: iso.homeDir,
      env: iso.env,
      parentSessionId: "s-parent",
      childSessionId: "s-child"
    }),
    { ok: true, skipped: true, transcriptsCopied: 0 }
  );
  assert.deepEqual(
    syncSessionMemoryRewind({
      cwd,
      homeDir: iso.homeDir,
      env: iso.env,
      sessionId: "s-parent",
      cutoffTimestampMs: Date.now()
    }),
    {
      ok: true,
      skipped: true,
      transcriptsPruned: 0,
      notesRolledBack: [],
      quarantineDir: null
    }
  );
  assert.equal(fs.existsSync(resolvedRoot), false);

  const baseMs = Date.parse("2026-12-02T00:00:00.000Z");
  appendTranscriptTurn(resolvedRoot, {
    sessionId: "s-parent",
    userPrompt: "before fork",
    timestamp: new Date(baseMs + 1000).toISOString(),
    entryId: "e1"
  });
  appendTranscriptTurn(resolvedRoot, {
    sessionId: "s-parent",
    userPrompt: "after fork",
    timestamp: new Date(baseMs + 3000).toISOString(),
    entryId: "e2"
  });

  const forkRes = syncSessionMemoryFork({
    cwd,
    homeDir: iso.homeDir,
    env: iso.env,
    parentSessionId: "s-parent",
    childSessionId: "s-child",
    forkPointTimestampMs: baseMs + 2000,
    forkPointEntryId: "e1"
  });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.transcriptsCopied, 1);

  const rewindRes = syncSessionMemoryRewind({
    cwd,
    homeDir: iso.homeDir,
    env: iso.env,
    sessionId: "s-parent",
    cutoffTimestampMs: baseMs + 2000,
    removedEntryIds: ["e2"]
  });
  assert.equal(rewindRes.ok, true);
  assert.equal(rewindRes.transcriptsPruned, 1);
});

test("recreating a rewind-quarantined path clears stale quarantine, and rename/delete keep .branch-lineage.json in sync", async (t) => {
  const memRoot = path.join(makeTempDir(t, "eq-lineage-sync-"), "mem");
  let nowMs = Date.UTC(2026, 11, 26, 14, 0, 0);
  const port = createFileMemoryPort({ rootDir: memRoot, now: () => nowMs });

  // 1) Session creates note, then rewinds -> note is quarantined
  const created = port.executeToolCommand(
    {
      command: "create",
      path: "notes/api-contract.md",
      file_text: "---\nname: API Contract\ntype: project\n---\nOld v1 contract details before rewind."
    },
    { provenance: { sourceSession: "sess-1", sourceEntryId: "e-tail" } }
  );
  assert.equal(created.ok, true);

  nowMs += 1000;
  const rewound = port.rewindSession({ sessionId: "sess-1", removedEntryIds: ["e-tail"] });
  assert.equal(rewound.ok, true);
  assert.deepEqual(rewound.notesRolledBack, ["notes/api-contract.md"]);
  assert.equal(readBranchLineage(memRoot).notes["notes/api-contract.md"]?.quarantinedByRewind, true);

  // Recreating notes/api-contract.md via remember() must clear stale quarantinedByRewind so it is recallable!
  nowMs += 1000;
  const remembered = await port.remember({
    path: "notes/api-contract.md",
    name: "API Contract v2",
    type: "project",
    content: "Freshly recreated zephyr_reborn_contract specification."
  });
  assert.equal(remembered.ok, true);
  const visAfterRecreate = computeBranchVisibility(memRoot, { sessionId: "sess-2" });
  assert.equal(
    visAfterRecreate.hiddenNotePaths.has("notes/api-contract.md"),
    false,
    "recreated note path must not stay permanently hidden by stale rewind quarantine"
  );
  const ctxAfterRecreate = await port.loadInjectedContext({
    prompt: "zephyr_reborn_contract",
    sessionId: "sess-2"
  });
  assert.match(ctxAfterRecreate.text, /zephyr_reborn_contract/);

  // 2) Fork sibling note with full 30-line frontmatter (provenance lives in .branch-lineage.json) renamed -> stays isolated in sibling fork!
  port.forkSession({ parentSessionId: "root-s", childSessionId: "fork-a" });
  port.forkSession({ parentSessionId: "root-s", childSessionId: "fork-b" });
  const fullFmLines = [
    "---",
    "name: Fork Secret",
    "type: project",
    ...Array.from({ length: 26 }, (_, i) => `k${i}: v${i}`),
    "---",
    "Secret branch A marker nebula_fork_rename."
  ].join("\n");
  const forkCreated = port.executeToolCommand(
    { command: "create", path: "notes/fork-secret.md", file_text: fullFmLines },
    { provenance: { sourceSession: "fork-a", sourceEntryId: "e-fa1" } }
  );
  assert.equal(forkCreated.ok, true);
  const renamed = port.executeToolCommand({
    command: "rename",
    old_path: "notes/fork-secret.md",
    new_path: "notes/fork-secret-renamed.md"
  });
  assert.equal(renamed.ok, true);
  const lineageAfterRename = readBranchLineage(memRoot);
  assert.equal(lineageAfterRename.notes["notes/fork-secret.md"], undefined);
  assert.equal(lineageAfterRename.notes["notes/fork-secret-renamed.md"]?.sourceSession, "fork-a");

  const visForkB = computeBranchVisibility(memRoot, { sessionId: "fork-b" });
  assert.equal(
    visForkB.hiddenNotePaths.has("notes/fork-secret-renamed.md"),
    true,
    "renamed fork-a note must stay isolated from sibling fork-b"
  );

  // 3) Deleting the renamed note removes its lineage entry cleanly
  const deleted = port.executeToolCommand({ command: "delete", path: "notes/fork-secret-renamed.md" });
  assert.equal(deleted.ok, true);
  assert.equal(readBranchLineage(memRoot).notes["notes/fork-secret-renamed.md"], undefined);

  // 4) Case-insensitive platforms (win32/darwin) provenance clear/move/record must not leave stale case-variant entries
  if (process.platform === "win32" || process.platform === "darwin") {
    recordNoteProvenance(memRoot, "notes/Auth.md", { sourceSession: "sess-win", sourceEntryId: "e-win1" });
    const cleared = clearNoteProvenance(memRoot, "notes/auth.md");
    assert.equal(
      cleared.skipped,
      false,
      "clearNoteProvenance must match case-insensitively on win32/darwin"
    );
    assert.equal(
      Object.keys(readBranchLineage(memRoot).notes).some((k) => k.toLowerCase() === "notes/auth.md"),
      false,
      "stale notes/Auth.md key must be removed on win32/darwin"
    );

    recordNoteProvenance(memRoot, "notes/SubDir/CaseNote.md", { sourceSession: "sess-win", sourceEntryId: "e-win2" });
    const moved = moveNoteProvenance(memRoot, "notes/subdir/casenote.md", "notes/subdir/renamed.md");
    assert.equal(
      moved.skipped,
      false,
      "moveNoteProvenance must match case-insensitively on win32/darwin"
    );
    const afterMove = readBranchLineage(memRoot).notes;
    assert.equal(
      Object.keys(afterMove).some((k) => k.toLowerCase() === "notes/subdir/casenote.md"),
      false
    );
    assert.equal(afterMove["notes/subdir/renamed.md"]?.sourceSession, "sess-win");

    // Promoted note recorded with uppercase key must NOT be rolled back when disk casing is lowercase
    const casePromotedPath = writeNote(
      memRoot,
      "notes/case-promoted.md",
      "---\nname: Case Promoted\ntype: project\nsourceSession: sess-win-rb\nsourceEntryId: e-rb\n---\nImportant promoted content.",
      nowMs
    );
    recordNoteProvenance(memRoot, "notes/Case-Promoted.md", {
      sourceSession: "sess-win-rb",
      sourceEntryId: "e-rb",
      createdAtMs: nowMs,
      promoted: true
    });
    const rbWin = rollbackSessionMemoryTail(memRoot, {
      sessionId: "sess-win-rb",
      removedEntryIds: ["e-rb"],
      now: () => nowMs + 500
    });
    assert.equal(rbWin.ok, true);
    assert.equal(fs.existsSync(casePromotedPath), true, "promoted note with case-variant lineage key must survive rewind");
    assert.deepEqual(rbWin.notesRolledBack, []);
  }
});
