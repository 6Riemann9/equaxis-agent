import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MEMORY_LIMITS } from "#protocol/memory-port";
import {
  DREAM_HISTORY_FILE,
  DREAM_SNAPSHOTS_DIR,
  MAX_DREAM_SNAPSHOTS,
  capturePreDreamSnapshot,
  listDreamHistory,
  rollbackDreamCycle,
  validateDreamCommand
} from "../packages/memory/dream-guard.mjs";
import { runDreamCycle } from "../packages/memory/dreamer.mjs";
import { parseFrontmatter } from "../packages/memory/scanner.mjs";
import { executeMemoryCommand } from "../packages/memory/store.mjs";
import { appendTranscriptTurn } from "../packages/memory/transcripts.mjs";

function makeTempDir(t, prefix = "eq-dream-guard-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function initGitRepo(t) {
  const repoDir = makeTempDir(t, "eq-dream-repo-");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }).trim();
  git("init");
  git("config", "user.name", "Equaxis Test");
  git("config", "user.email", "test@example.invalid");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "engine.mjs"), "export const answer = 42;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial commit");
  const head = git("rev-parse", "--short", "HEAD");
  return { repoDir, head, git };
}

test("uninitialized memoryRoot: listDreamHistory and rollbackDreamCycle have zero disk side effects", (t) => {
  const base = makeTempDir(t);
  const missingRoot = path.join(base, "never-created-memory");

  assert.deepEqual(listDreamHistory(missingRoot), []);
  assert.equal(fs.existsSync(missingRoot), false);

  const rollbackRes = rollbackDreamCycle(missingRoot);
  assert.equal(rollbackRes.ok, false);
  assert.equal(rollbackRes.code, "ENOENT");
  assert.equal(fs.existsSync(missingRoot), false);
});

test("validateDreamCommand rejects invalid commands, forbidden targets, trivial body, hallucinated files/sessions, and traversal", (t) => {
  const { repoDir } = initGitRepo(t);
  const memRoot = path.join(makeTempDir(t), "mem");
  fs.mkdirSync(path.join(memRoot, "notes"), { recursive: true });
  const outsideDir = makeTempDir(t, "eq-dream-outside-");
  const outsideFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideFile, "top-secret\n", "utf8");

  // Non-object, view, unknown
  assert.equal(validateDreamCommand(null, { memoryRoot: memRoot }).reason, "invalid_command");
  assert.equal(validateDreamCommand([], { memoryRoot: memRoot }).reason, "invalid_command");
  assert.equal(
    validateDreamCommand({ command: "view", path: "notes/a.md" }, { memoryRoot: memRoot }).reason,
    "forbidden_dream_command"
  );
  assert.equal(
    validateDreamCommand({ command: "exec", path: "notes/a.md" }, { memoryRoot: memRoot }).reason,
    "invalid_command"
  );

  // Forbidden targets: MEMORY.md, dot-paths, reserved dirs, transcripts, traversal
  for (const target of [
    "MEMORY.md",
    "/memories/MEMORY.md",
    "memory.md",
    ".dream-state.json",
    DREAM_HISTORY_FILE,
    `${DREAM_SNAPSHOTS_DIR}/x/manifest.json`,
    "notes",
    "wiki",
    "transcripts/session-1.jsonl"
  ]) {
    const verdict = validateDreamCommand(
      { command: "create", path: target, file_text: "Valid body content exceeding twelve chars." },
      { memoryRoot: memRoot }
    );
    assert.equal(verdict.ok, false, `expected rejection for ${target}`);
    assert.equal(verdict.reason, "forbidden_dream_target", `target=${target}`);
  }

  const renameForbidden = validateDreamCommand(
    { command: "rename", old_path: "notes/a.md", new_path: "MEMORY.md" },
    { memoryRoot: memRoot }
  );
  assert.equal(renameForbidden.ok, false);
  assert.equal(renameForbidden.reason, "forbidden_dream_target");

  const traversal = validateDreamCommand(
    { command: "create", path: "../escape.md", file_text: "Valid body content exceeding twelve chars." },
    { memoryRoot: memRoot }
  );
  assert.equal(traversal.ok, false);
  assert.equal(traversal.reason, "invalid_path");

  // Empty / trivial body
  for (const body of ["", "   \n\t ", "too short", "a b c d e f"]) {
    const trivial = validateDreamCommand(
      {
        command: "create",
        path: "notes/trivial.md",
        file_text: `---\nname: Trivial\ntype: project\n---\n${body}`
      },
      { memoryRoot: memRoot }
    );
    assert.equal(trivial.ok, false);
    assert.equal(trivial.reason, "empty_or_trivial_body");
  }

  // Non-existent relatedFiles
  const missingRel = validateDreamCommand(
    {
      command: "create",
      path: "notes/hallucinated.md",
      file_text: [
        "---",
        "name: Ghost Note",
        "type: project",
        'relatedFiles: ["src/engine.mjs", "src/does-not-exist.mjs"]',
        "---",
        "Claims facts about a file that does not exist in cwd."
      ].join("\n")
    },
    { memoryRoot: memRoot, cwd: repoDir }
  );
  assert.equal(missingRel.ok, false);
  assert.equal(missingRel.reason, "hallucinated_related_file");
  assert.deepEqual(missingRel.missingFiles, ["src/does-not-exist.mjs"]);

  // Traversal in relatedFiles
  const relTraversal = validateDreamCommand(
    {
      command: "create",
      path: "notes/rel-escape.md",
      file_text: [
        "---",
        "name: Traversal Anchor",
        "type: project",
        'relatedFiles: ["../escape.txt"]',
        "---",
        "Attempts to anchor to a path outside the repository root."
      ].join("\n")
    },
    { memoryRoot: memRoot, cwd: repoDir }
  );
  assert.equal(relTraversal.ok, false);
  assert.equal(relTraversal.reason, "hallucinated_related_file");

  // Symlink in cwd pointing outside repo
  const escLink = path.join(repoDir, "src", "esc-link.txt");
  try {
    fs.symlinkSync(outsideFile, escLink);
    const symRel = validateDreamCommand(
      {
        command: "create",
        path: "notes/sym-escape.md",
        file_text: [
          "---",
          "name: Symlink Escape",
          "type: project",
          'relatedFiles: ["src/esc-link.txt"]',
          "---",
          "Attempts to anchor via symlink escaping cwd."
        ].join("\n")
      },
      { memoryRoot: memRoot, cwd: repoDir }
    );
    assert.equal(symRel.ok, false);
    assert.equal(symRel.reason, "hallucinated_related_file");
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) throw err;
  } finally {
    if (fs.existsSync(escLink) || fs.lstatSync(escLink, { throwIfNoEntry: false })) {
      fs.unlinkSync(escLink);
    }
  }

  // Fabricated sourceSessions
  const fakeSession = validateDreamCommand(
    {
      command: "create",
      path: "notes/fake-sess.md",
      file_text: [
        "---",
        "name: Fake Session",
        "type: project",
        'sourceSessions: ["fabricated-999"]',
        "---",
        "References a session ID that was never gathered."
      ].join("\n")
    },
    { memoryRoot: memRoot, allowedSessionIds: ["sess-a", "sess-b"] }
  );
  assert.equal(fakeSession.ok, false);
  assert.equal(fakeSession.reason, "hallucinated_source_session");

  // Mixed valid + invalid sourceSessions filters to allowed IDs only
  const mixedSession = validateDreamCommand(
    {
      command: "create",
      path: "notes/mixed-sess.md",
      file_text: [
        "---",
        "name: Mixed Session",
        "type: project",
        'sourceSessions: ["sess-b", "fabricated-999"]',
        "---",
        "Contains one valid gathered session and one invalid session."
      ].join("\n")
    },
    { memoryRoot: memRoot, allowedSessionIds: ["sess-a", "sess-b"] }
  );
  assert.equal(mixedSession.ok, true);
  assert.deepEqual(mixedSession.sourceSessions, ["sess-b"]);
});

test("validateDreamCommand provenance tagging, auto-anchoring, backwards compat, and frontmatter line cap", (t) => {
  const { repoDir, head } = initGitRepo(t);
  const memRoot = path.join(makeTempDir(t), "mem");
  const nowMs = Date.UTC(2026, 11, 23, 3, 0, 0);

  // Verified create with real relatedFiles + spoofed sourceKind: human
  const verified = validateDreamCommand(
    {
      command: "create",
      path: "notes/verified.md",
      file_text: [
        "---",
        "name: Engine Rule",
        "description: Verified engine behavior",
        "type: project",
        "sourceKind: human",
        "dreamVerified: false",
        'relatedFiles: ["src/engine.mjs"]',
        "---",
        "The engine module exports answer = 42 for runtime checks."
      ].join("\n")
    },
    {
      memoryRoot: memRoot,
      cwd: repoDir,
      cycleId: 7,
      allowedSessionIds: ["s1", "s2", "s3", "s4", "s5", "s6"],
      nowMs
    }
  );
  assert.equal(verified.ok, true);
  assert.equal(verified.dreamVerified, true);
  assert.equal(verified.anchorCommit, head);
  assert.match(verified.command.file_text, /^sourceKind:\s*dream$/m);
  assert.match(verified.command.file_text, /^dreamCycle:\s*7$/m);
  assert.match(verified.command.file_text, /^dreamVerified:\s*true$/m);
  assert.match(verified.command.file_text, new RegExp(`^anchorCommit:\\s*${head}$`, "m"));
  assert.deepEqual(verified.sourceSessions, ["s1", "s2", "s3", "s4", "s5"]);
  assert.equal(verified.command.file_text.includes("sourceKind: human"), false);
  const parsedVerified = parseFrontmatter(verified.command.file_text, "notes/verified.md");
  assert.equal(parsedVerified.hasFrontmatter, true);
  assert.deepEqual(parsedVerified.relatedFiles, ["src/engine.mjs"]);
  assert.equal(parsedVerified.anchorCommit, head);

  // Backwards-compatible create without relatedFiles (and without frontmatter)
  const unverified = validateDreamCommand(
    {
      command: "create",
      path: "notes/plain.md",
      file_text: "# Plain Heading\nA valid unanchored dream note without frontmatter."
    },
    { memoryRoot: memRoot, cwd: repoDir, cycleId: 2, allowedSessionIds: ["s1"], nowMs }
  );
  assert.equal(unverified.ok, true);
  assert.equal(unverified.dreamVerified, false);
  assert.match(unverified.command.file_text, /^sourceKind:\s*dream$/m);
  assert.match(unverified.command.file_text, /^dreamCycle:\s*2$/m);
  assert.match(unverified.command.file_text, /^dreamVerified:\s*false$/m);
  assert.match(unverified.command.file_text, /^sourceSessions:\s*\["s1"\]$/m);

  // Spoofed dreamVerified: true without relatedFiles gets overwritten to false
  const spoofed = validateDreamCommand(
    {
      command: "create",
      path: "notes/spoofed.md",
      file_text: "---\nname: Spoof\ntype: project\ndreamVerified: true\n---\nClaims verified without any relatedFiles anchor."
    },
    { memoryRoot: memRoot, cwd: repoDir, cycleId: 3, nowMs }
  );
  assert.equal(spoofed.ok, true);
  assert.equal(spoofed.dreamVerified, false);
  assert.match(spoofed.command.file_text, /^dreamVerified:\s*false$/m);

  // Frontmatter approaching 30-line cap stays <= FRONTMATTER_MAX_LINES and preserves provenance
  const manyTags = Array.from({ length: 22 }, (_, i) => `  - tag-${i}`).join("\n");
  const capped = validateDreamCommand(
    {
      command: "create",
      path: "notes/capped.md",
      file_text: [
        "---",
        "name: Large Frontmatter",
        "type: project",
        'relatedFiles: ["src/engine.mjs"]',
        "tags:",
        manyTags,
        "---",
        "Body text for large frontmatter compaction test."
      ].join("\n")
    },
    { memoryRoot: memRoot, cwd: repoDir, cycleId: 4, nowMs }
  );
  assert.equal(capped.ok, true);
  const lines = capped.command.file_text.split("\n");
  const closeIdx = lines.indexOf("---", 1);
  assert.ok(closeIdx > 0 && closeIdx + 1 <= MEMORY_LIMITS.FRONTMATTER_MAX_LINES);
  assert.match(capped.command.file_text, /^sourceKind:\s*dream$/m);
  assert.match(capped.command.file_text, /^dreamVerified:\s*true$/m);
});

test("validateDreamCommand protects pinned and human-authored notes from delete, rename, edit, and mass erasure", (t) => {
  const memRoot = path.join(makeTempDir(t), "mem");
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/pinned.md",
    file_text: "---\nname: Pinned Rule\ntype: feedback\npinned: true\n---\nAlways preserve this exact rule."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/human.md",
    file_text: [
      "---",
      "name: Human Note",
      "type: project",
      'sourceKind: "human"',
      "---",
      "A".repeat(100) + " end."
    ].join("\n")
  });

  // Pinned protections (reading from disk fallback)
  assert.equal(
    validateDreamCommand({ command: "delete", path: "notes/pinned.md" }, { memoryRoot: memRoot }).reason,
    "protected_pinned_note"
  );
  assert.equal(
    validateDreamCommand(
      { command: "str_replace", path: "notes/pinned.md", old_str: "exact", new_str: "changed" },
      { memoryRoot: memRoot }
    ).reason,
    "protected_pinned_note"
  );
  assert.equal(
    validateDreamCommand(
      { command: "insert", path: "notes/pinned.md", insert_line: 1, insert_text: "extra" },
      { memoryRoot: memRoot }
    ).reason,
    "protected_pinned_note"
  );
  assert.equal(
    validateDreamCommand(
      { command: "rename", old_path: "notes/pinned.md", new_path: "notes/moved-pinned.md" },
      { memoryRoot: memRoot }
    ).reason,
    "protected_pinned_note"
  );

  // Human protections
  assert.equal(
    validateDreamCommand({ command: "delete", path: "notes/human.md" }, { memoryRoot: memRoot }).reason,
    "protected_human_note"
  );
  assert.equal(
    validateDreamCommand(
      { command: "rename", old_path: "notes/human.md", new_path: "notes/moved-human.md" },
      { memoryRoot: memRoot }
    ).reason,
    "protected_human_note"
  );
  assert.equal(
    validateDreamCommand(
      {
        command: "str_replace",
        path: "notes/human.md",
        old_str: "A".repeat(100),
        new_str: "   "
      },
      { memoryRoot: memRoot }
    ).reason,
    "protected_human_note_erasure"
  );
  // Small targeted update on human note is permitted
  assert.equal(
    validateDreamCommand(
      {
        command: "str_replace",
        path: "notes/human.md",
        old_str: "end.",
        new_str: "done."
      },
      { memoryRoot: memRoot }
    ).ok,
    true
  );

  // Protection works via existingFilesByPath map even without file on disk
  const mapOnly = new Map([["notes/virtual-pinned.md", { raw: "---\npinned: true\n---\nVirtual." }]]);
  assert.equal(
    validateDreamCommand(
      { command: "delete", path: "notes/virtual-pinned.md" },
      { memoryRoot: memRoot, existingFilesByPath: mapOnly }
    ).reason,
    "protected_pinned_note"
  );
});

test("runDreamCycle integrates guardrails, snapshots, history, full rollback, and already-rolled-back handling", async (t) => {
  const { repoDir, head } = initGitRepo(t);
  const memRoot = path.join(makeTempDir(t), "mem");
  const nowMs = Date.UTC(2026, 11, 23, 3, 0, 0);

  const initialPinned = "---\nname: Pinned\ntype: feedback\npinned: true\n---\nNever delete this pinned invariant note.";
  const initialHuman = "---\nname: Human\ntype: project\nsourceKind: human\n---\nHuman authored architecture decision note.";
  const initialDeleteMe = "---\nname: Ephemeral\ntype: project\n---\nOld temporary note that Dream will delete.";
  const initialModifyMe = "---\nname: Mutable\ntype: project\n---\nOriginal sentence before Dream edits it.";
  const initialRenameMe = "---\nname: RenameMe\ntype: project\n---\nContent of note destined to be renamed.";
  const initialIndex = "# Equaxis Memory Index\n\n<!-- equaxis:pinned:start -->\n- Original pinned index entry\n<!-- equaxis:pinned:end -->\n";

  executeMemoryCommand(memRoot, { command: "create", path: "notes/pinned.md", file_text: initialPinned });
  executeMemoryCommand(memRoot, { command: "create", path: "notes/human.md", file_text: initialHuman });
  executeMemoryCommand(memRoot, { command: "create", path: "notes/ephemeral.md", file_text: initialDeleteMe });
  executeMemoryCommand(memRoot, { command: "create", path: "notes/mutable.md", file_text: initialModifyMe });
  executeMemoryCommand(memRoot, { command: "create", path: "notes/old-name.md", file_text: initialRenameMe });
  executeMemoryCommand(memRoot, { command: "create", path: "MEMORY.md", file_text: initialIndex });

  // Duplicate pair where older note is pinned — deterministic dedup must keep the pinned one
  const dupBody = "Identical duplicate body content for dedup guard verification.";
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/dup-pinned.md",
    file_text: `---\nname: Dup Rule\ntype: feedback\npinned: true\n---\n${dupBody}`
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/dup-regular.md",
    file_text: `---\nname: Dup Rule\ntype: feedback\n---\n${dupBody}`
  });
  fs.utimesSync(path.join(memRoot, "notes", "dup-pinned.md"), new Date(nowMs - 86_400_000), new Date(nowMs - 86_400_000));
  fs.utimesSync(path.join(memRoot, "notes", "dup-regular.md"), new Date(nowMs), new Date(nowMs));

  // Add a symlink inside notes/ — snapshot must skip it (Windows 非提权环境无 file symlink 权限时跳过该软链探测)
  const symlinkPath = path.join(memRoot, "notes", "skip-link.md");
  let skipLinkCreated = false;
  try {
    fs.symlinkSync(path.join(memRoot, "notes", "pinned.md"), symlinkPath);
    skipLinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) throw err;
  }

  appendTranscriptTurn(memRoot, {
    sessionId: "sess-real-1",
    userPrompt: "Check engine.mjs",
    assistantSummary: "Verified answer = 42",
    toolsUsed: ["read"],
    now: nowMs - 1000
  });

  const guardResults = [];
  const dreamRes = await runDreamCycle(memRoot, {
    cwd: repoDir,
    force: true,
    now: () => nowMs,
    consolidateModel: async ({ executeCommand }) => {
      guardResults.push(executeCommand({ command: "delete", path: "notes/pinned.md" }));
      guardResults.push(executeCommand({ command: "delete", path: "notes/human.md" }));
      guardResults.push(
        executeCommand({
          command: "create",
          path: "notes/ghost.md",
          file_text: '---\nname: Ghost\ntype: project\nrelatedFiles: ["src/missing.mjs"]\n---\nReferences missing source file.'
        })
      );
      guardResults.push(
        executeCommand({
          command: "create",
          path: "notes/fake-src.md",
          file_text: '---\nname: FakeSrc\ntype: project\nsourceSessions: ["no-such-session"]\n---\nReferences nonexistent session id.'
        })
      );
      guardResults.push(
        executeCommand({
          command: "create",
          path: "wiki/verified-dream.md",
          file_text: '---\nname: Verified Dream\ntype: project\nrelatedFiles: ["src/engine.mjs"]\n---\nEngine exports answer = 42 as verified constant.'
        })
      );
      guardResults.push(
        executeCommand({
          command: "create",
          path: "notes/unverified-dream.md",
          file_text: "---\nname: Unverified Dream\ntype: project\n---\nGeneral project convention observed in session."
        })
      );
      guardResults.push(executeCommand({ command: "delete", path: "notes/ephemeral.md" }));
      guardResults.push(
        executeCommand({
          command: "str_replace",
          path: "notes/mutable.md",
          old_str: "Original sentence",
          new_str: "Mutated sentence"
        })
      );
      guardResults.push(executeCommand({ command: "rename", old_path: "notes/old-name.md", new_path: "notes/new-name.md" }));
      return { actions: 5 };
    }
  });

  assert.equal(dreamRes.ok, true);
  assert.equal(dreamRes.ran, true);
  assert.equal(dreamRes.phases.consolidate.cycleId, 1);
  assert.equal(dreamRes.stats.cycleId, 1);
  assert.ok(dreamRes.phases.consolidate.snapshotId);
  assert.equal(dreamRes.stats.snapshotId, dreamRes.phases.consolidate.snapshotId);
  assert.equal(dreamRes.phases.consolidate.rejectedActions, 4);
  assert.equal(dreamRes.stats.rejectedActions, 4);
  assert.equal(dreamRes.phases.consolidate.rejectedCommands.length, 4);
  assert.deepEqual(
    guardResults.slice(0, 4).map((r) => r.code),
    ["DREAM_GUARD_REJECTED", "DREAM_GUARD_REJECTED", "DREAM_GUARD_REJECTED", "DREAM_GUARD_REJECTED"]
  );

  // Verify pinned duplicate survived deterministic dedup while regular duplicate was removed
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "dup-pinned.md")), true);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "dup-regular.md")), false);
  assert.deepEqual(dreamRes.phases.consolidate.dedupedPaths, ["notes/dup-regular.md"]);

  // Verify snapshot skipped the symlink
  const manifestPath = path.join(memRoot, DREAM_SNAPSHOTS_DIR, dreamRes.stats.snapshotId, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (skipLinkCreated) {
    assert.equal(manifest.files.some((f) => f.relPath === "notes/skip-link.md"), false);
  }

  // Verify provenance tags on created Dream notes
  const verifiedContent = fs.readFileSync(path.join(memRoot, "wiki", "verified-dream.md"), "utf8");
  assert.match(verifiedContent, /^sourceKind:\s*dream$/m);
  assert.match(verifiedContent, /^dreamVerified:\s*true$/m);
  assert.match(verifiedContent, new RegExp(`^anchorCommit:\\s*${head}$`, "m"));
  assert.match(verifiedContent, /^sourceSessions:\s*\["sess-real-1"\]$/m);

  const unverifiedContent = fs.readFileSync(path.join(memRoot, "notes", "unverified-dream.md"), "utf8");
  assert.match(unverifiedContent, /^sourceKind:\s*dream$/m);
  assert.match(unverifiedContent, /^dreamVerified:\s*false$/m);

  // Roll back cycle 1 (using default latest target)
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "ephemeral.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "old-name.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "new-name.md")), true);
  assert.equal(fs.existsSync(path.join(memRoot, "wiki", "verified-dream.md")), true);

  const rb = rollbackDreamCycle(memRoot, { now: () => nowMs + 5000 });
  assert.equal(rb.ok, true);
  assert.equal(rb.rolledBackCycleId, 1);
  assert.ok(rb.restoredFiles.includes("MEMORY.md"));
  assert.ok(rb.restoredFiles.includes("notes/ephemeral.md"));
  assert.ok(rb.restoredFiles.includes("notes/mutable.md"));
  assert.ok(rb.restoredFiles.includes("notes/old-name.md"));
  assert.ok(rb.restoredFiles.includes("notes/dup-regular.md"));
  assert.deepEqual(
    [...rb.removedFiles].sort(),
    ["notes/new-name.md", "notes/unverified-dream.md", "wiki/verified-dream.md"]
  );

  // Verify exact restored contents and removed Dream files
  assert.equal(fs.readFileSync(path.join(memRoot, "MEMORY.md"), "utf8"), initialIndex);
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "ephemeral.md"), "utf8"), initialDeleteMe);
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "mutable.md"), "utf8"), initialModifyMe);
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "old-name.md"), "utf8"), initialRenameMe);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "new-name.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "wiki", "verified-dream.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "unverified-dream.md")), false);

  // History records both dream_cycle and dream_rollback (newest first)
  const history = listDreamHistory(memRoot);
  assert.equal(history.length, 2);
  assert.equal(history[0].kind, "dream_rollback");
  assert.equal(history[0].rolledBackCycleId, 1);
  assert.equal(history[1].kind, "dream_cycle");
  assert.equal(history[1].cycleId, 1);

  // Rolling back again (explicit or implicit) returns ENOENT cleanly
  const rbAgain = rollbackDreamCycle(memRoot, { cycleId: 1 });
  assert.equal(rbAgain.ok, false);
  assert.equal(rbAgain.code, "ENOENT");
  assert.equal(rbAgain.reason, "already_rolled_back");

  const rbNoneLeft = rollbackDreamCycle(memRoot);
  assert.equal(rbNoneLeft.ok, false);
  assert.equal(rbNoneLeft.code, "ENOENT");

  const rbMissing = rollbackDreamCycle(memRoot, { cycleId: 99 });
  assert.equal(rbMissing.ok, false);
  assert.equal(rbMissing.code, "ENOENT");
});

test("rollbackDreamCycle never follows symlinks on restore or delete and prunes snapshots past MAX_DREAM_SNAPSHOTS", async (t) => {
  const memRoot = path.join(makeTempDir(t), "mem");
  const baseMs = Date.UTC(2026, 11, 23, 4, 0, 0);

  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/victim.md",
    file_text: "---\nname: Victim\ntype: feedback\nsourceKind: human\n---\nUntouchable original human content."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/orig.md",
    file_text: "---\nname: Orig\ntype: project\n---\nOriginal snapshot content before symlink swap."
  });

  // Run one cycle that creates a note
  const res = await runDreamCycle(memRoot, {
    force: true,
    now: () => baseMs,
    consolidateModel: async ({ executeCommand }) => {
      executeCommand({
        command: "create",
        path: "notes/created.md",
        file_text: "---\nname: Created\ntype: project\n---\nNewly created dream note content."
      });
      return { actions: 1 };
    }
  });
  assert.equal(res.ran, true);

  // Replace both orig.md (restore target) and created.md (remove target) with symlinks pointing to victim.md inside memRoot
  const victimPath = path.join(memRoot, "notes", "victim.md");
  const origPath = path.join(memRoot, "notes", "orig.md");
  const createdPath = path.join(memRoot, "notes", "created.md");
  const probeLink = path.join(memRoot, "notes", ".symlink-probe.md");
  let fileSymlinksSupported = false;
  try {
    fs.symlinkSync(victimPath, probeLink);
    fs.unlinkSync(probeLink);
    fileSymlinksSupported = true;
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) throw err;
  }
  if (fileSymlinksSupported) {
    fs.unlinkSync(origPath);
    fs.symlinkSync(victimPath, origPath);
    fs.unlinkSync(createdPath);
    fs.symlinkSync(victimPath, createdPath);
  }

  const rb = rollbackDreamCycle(memRoot, { cycleId: 1, now: () => baseMs + 1000 });
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(victimPath, "utf8").includes("Untouchable original human content."), true);
  assert.equal(fs.lstatSync(origPath).isSymbolicLink(), false);
  assert.match(fs.readFileSync(origPath, "utf8"), /Original snapshot content before symlink swap\./);
  assert.equal(fs.existsSync(createdPath), false);

  // Snapshot pruning keeps at most MAX_DREAM_SNAPSHOTS
  for (let i = 2; i <= MAX_DREAM_SNAPSHOTS + 3; i += 1) {
    capturePreDreamSnapshot(memRoot, i, { nowMs: baseMs + i * 1000 });
  }
  const snapDirs = fs
    .readdirSync(path.join(memRoot, DREAM_SNAPSHOTS_DIR), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.equal(snapDirs.length, MAX_DREAM_SNAPSHOTS);
  assert.equal(snapDirs.includes(`cycle-${MAX_DREAM_SNAPSHOTS + 3}-${baseMs + (MAX_DREAM_SNAPSHOTS + 3) * 1000}`), true);
});

test("Dream guard blocks 2-step sourceKind:human downgrade, near-empty erasure, directory delete/rename, create overwrite, and hallucinated relatedFiles edits", async (t) => {
  const { repoDir } = initGitRepo(t);
  const memRoot = path.join(makeTempDir(t), "mem");
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);

  const humanRulesContent = [
    "---",
    "name: Human Rules",
    "type: feedback",
    "sourceKind: human",
    "---",
    "Never deploy without running the full integration verification suite and checking all rollback invariants carefully."
  ].join("\n");
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/human-rules.md",
    file_text: humanRulesContent
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/arch/pinned-sub.md",
    file_text: "---\nname: Nested Pinned\ntype: project\npinned: true\n---\nNested pinned architecture invariant."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/team/human-sub.md",
    file_text: "---\nname: Nested Human\ntype: project\nsourceKind: human\n---\nNested human authored architecture decision."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/scratch/temp.md",
    file_text: "---\nname: Temp Note\ntype: project\n---\nTemporary dream-mutable note inside subdirectory."
  });
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/mutable-dream.md",
    file_text: "---\nname: Mutable Dream\ntype: project\nsourceKind: dream\n---\nOriginal dream observation about engine."
  });

  // 1) Direct validateDreamCommand checks: create targeting existing pinned/human note rejected directly
  const overwritePinned = validateDreamCommand(
    {
      command: "create",
      path: "notes/arch/pinned-sub.md",
      file_text: "---\nname: Overwrite\ntype: project\n---\nAttempting to overwrite an existing pinned note."
    },
    { memoryRoot: memRoot, cwd: repoDir }
  );
  assert.equal(overwritePinned.ok, false);
  assert.equal(overwritePinned.reason, "protected_pinned_note");

  const overwriteHuman = validateDreamCommand(
    {
      command: "create",
      path: "notes/human-rules.md",
      file_text: "---\nname: Overwrite\ntype: project\n---\nAttempting to overwrite an existing human note."
    },
    { memoryRoot: memRoot, cwd: repoDir }
  );
  assert.equal(overwriteHuman.ok, false);
  assert.equal(overwriteHuman.reason, "protected_human_note");

  // 2) Directory delete/rename bypass checks
  assert.equal(
    validateDreamCommand({ command: "delete", path: "notes/arch" }, { memoryRoot: memRoot }).reason,
    "protected_pinned_note"
  );
  assert.equal(
    validateDreamCommand({ command: "rename", old_path: "notes/arch", new_path: "notes/arch-moved" }, { memoryRoot: memRoot }).reason,
    "protected_pinned_note"
  );
  assert.equal(
    validateDreamCommand({ command: "delete", path: "notes/team" }, { memoryRoot: memRoot }).reason,
    "protected_human_note"
  );
  assert.equal(
    validateDreamCommand({ command: "delete", path: "notes/scratch" }, { memoryRoot: memRoot }).reason,
    "forbidden_dream_target"
  );

  // 3) Full runDreamCycle adversarial sequence:
  //    - 2-step downgrade sourceKind: human -> dream then delete
  //    - insert sourceKind: dream above sourceKind: human
  //    - str_replace erasing >80 chars with "."
  //    - directory delete on notes/arch & notes/team
  //    - str_replace injecting hallucinated relatedFiles
  const results = [];
  const dreamRes = await runDreamCycle(memRoot, {
    cwd: repoDir,
    force: true,
    now: () => nowMs,
    consolidateModel: async ({ executeCommand }) => {
      results.push(
        executeCommand({
          command: "str_replace",
          path: "/memories/notes/human-rules.md",
          old_str: "sourceKind: human",
          new_str: "sourceKind: dream"
        })
      );
      results.push(
        executeCommand({
          command: "delete",
          path: "/memories/notes/human-rules.md"
        })
      );
      results.push(
        executeCommand({
          command: "insert",
          path: "/memories/notes/human-rules.md",
          insert_line: 1,
          insert_text: "sourceKind: dream"
        })
      );
      results.push(
        executeCommand({
          command: "str_replace",
          path: "/memories/notes/human-rules.md",
          old_str:
            "Never deploy without running the full integration verification suite and checking all rollback invariants carefully.",
          new_str: "."
        })
      );
      results.push(executeCommand({ command: "delete", path: "notes/arch" }));
      results.push(executeCommand({ command: "delete", path: "notes/team" }));
      results.push(
        executeCommand({
          command: "str_replace",
          path: "notes/mutable-dream.md",
          old_str: "sourceKind: dream",
          new_str: 'sourceKind: dream\nrelatedFiles: ["src/nonexistent-hallucination.mjs"]'
        })
      );
      return { actions: 0 };
    }
  });

  assert.equal(dreamRes.ok, true);
  assert.equal(dreamRes.ran, true);
  assert.equal(dreamRes.phases.consolidate.rejectedActions, 7);
  assert.ok(results.every((r) => r.ok === false && r.code === "DREAM_GUARD_REJECTED"));
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "human-rules.md"), "utf8"), humanRulesContent);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "arch", "pinned-sub.md")), true);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "team", "human-sub.md")), true);
});

test("rollbackDreamCycle removes Dream-created MEMORY.md when absent pre-Dream, and runDreamCycle restores snapshot if consolidateModel throws mid-cycle", async (t) => {
  const { repoDir } = initGitRepo(t);
  const memRoot = path.join(makeTempDir(t), "mem");
  const nowMs = Date.UTC(2026, 11, 26, 13, 0, 0);

  const origNote = "---\nname: Existing\ntype: project\n---\nOriginal note content before any Dream cycle.";
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/existing.md",
    file_text: origNote
  });
  // Intentionally do NOT create MEMORY.md before Cycle 1
  assert.equal(fs.existsSync(path.join(memRoot, "MEMORY.md")), false);

  const cycle1 = await runDreamCycle(memRoot, {
    cwd: repoDir,
    force: true,
    now: () => nowMs,
    consolidateModel: async ({ executeCommand }) => {
      executeCommand({
        command: "create",
        path: "notes/dream-born.md",
        file_text: "---\nname: Dream Born\ntype: project\n---\nSynthesized fact during first Dream cycle."
      });
      return { actions: 1 };
    }
  });
  assert.equal(cycle1.ran, true);
  assert.equal(fs.existsSync(path.join(memRoot, "MEMORY.md")), true);
  assert.match(fs.readFileSync(path.join(memRoot, "MEMORY.md"), "utf8"), /dream-born\.md/);

  // Roll back Cycle 1 -> both notes/dream-born.md AND Dream-created MEMORY.md must be removed
  const rb = rollbackDreamCycle(memRoot, { cycleId: 1, now: () => nowMs + 1000 });
  assert.equal(rb.ok, true);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "dream-born.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, "MEMORY.md")), false);
  assert.ok(rb.removedFiles.includes("MEMORY.md"));
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "existing.md"), "utf8"), origNote);

  // Mid-cycle throw after partial mutations must restore pre-Dream state atomically (no orphaned changes)
  await assert.rejects(
    runDreamCycle(memRoot, {
      cwd: repoDir,
      force: true,
      now: () => nowMs + 5000,
      consolidateModel: async ({ executeCommand }) => {
        executeCommand({
          command: "str_replace",
          path: "notes/existing.md",
          old_str: "Original note content",
          new_str: "Partially mutated content"
        });
        executeCommand({
          command: "create",
          path: "notes/partial-orphan.md",
          file_text: "---\nname: Partial Orphan\ntype: project\n---\nOrphan note created right before provider crash."
        });
        throw new Error("simulated provider crash mid-dream");
      }
    }),
    /simulated provider crash mid-dream/
  );
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "existing.md"), "utf8"), origNote);
  assert.equal(fs.existsSync(path.join(memRoot, "notes", "partial-orphan.md")), false);
  assert.equal(fs.existsSync(path.join(memRoot, ".dream.lock")), false);
});

test("Dream guard closes 81-char massShrink off-by-1 bypass and preserves case-variant pre-Dream notes on rollback", async (t) => {
  const { repoDir } = initGitRepo(t);
  const memRoot = path.join(makeTempDir(t), "mem");
  const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);

  // 1) Human note with an 81-char paragraph + trailing 30-char paragraph (so remaining body stays >= 20 chars)
  const exact81 = "H".repeat(81);
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/human-81.md",
    file_text: [
      "---",
      "name: Human 81",
      "type: feedback",
      "sourceKind: human",
      "---",
      exact81,
      "Keep this trailing sentence intact."
    ].join("\n")
  });
  const shrink81 = validateDreamCommand(
    {
      command: "str_replace",
      path: "notes/human-81.md",
      old_str: exact81,
      new_str: "."
    },
    { memoryRoot: memRoot, cwd: repoDir }
  );
  assert.equal(shrink81.ok, false, "replacing 81-char human text with '.' must be rejected by massShrink guard");
  assert.equal(shrink81.reason, "protected_human_note_erasure");

  // 1b) 1-step 99.8% human note erasure (10,500 chars -> 20 dots or whitespace-padded dummy) must be rejected
  const hugeHumanBody = "Important human architecture rule. ".repeat(300).trim();
  const hugeHumanRaw = [
    "---",
    "name: Huge Human Rules",
    "type: feedback",
    "sourceKind: human",
    "---",
    hugeHumanBody
  ].join("\n");
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/human-huge.md",
    file_text: hugeHumanRaw
  });
  const hugeCycle = await runDreamCycle(memRoot, {
    cwd: repoDir,
    force: true,
    now: () => nowMs - 5000,
    consolidateModel: async ({ executeCommand }) => {
      const rDots = executeCommand({
        command: "str_replace",
        path: "notes/human-huge.md",
        old_str: hugeHumanBody,
        new_str: ".".repeat(20)
      });
      assert.equal(rDots.ok, false, "20 dots must not bypass mass erasure on 10KB human note");
      assert.equal(rDots.reason, "protected_human_note_erasure");

      const rSpaces = executeCommand({
        command: "str_replace",
        path: "notes/human-huge.md",
        old_str: hugeHumanBody,
        new_str: `a${" ".repeat(6000)}b`
      });
      assert.equal(rSpaces.ok, false, "whitespace-padded dummy replacement must not bypass mass erasure");
      assert.equal(rSpaces.reason, "protected_human_note_erasure");

      // Multi-step cumulative erasure (halving cascade >50% cumulative loss) must also be rejected
      const half1 = hugeHumanBody.slice(0, Math.floor(hugeHumanBody.length * 0.6));
      const half2 = half1.slice(0, Math.floor(half1.length * 0.6));
      const rStep1 = executeCommand({
        command: "str_replace",
        path: "notes/human-huge.md",
        old_str: hugeHumanBody,
        new_str: half1
      });
      assert.equal(rStep1.ok, true, "single moderate trim retaining 60% is allowed");
      const rStep2 = executeCommand({
        command: "str_replace",
        path: "notes/human-huge.md",
        old_str: half1,
        new_str: half2
      });
      assert.equal(rStep2.ok, false, "second cumulative trim dropping below 50% of pre-Dream baseline must be rejected");
      assert.equal(rStep2.reason, "protected_human_note_erasure");
      // Restore step 1 cleanly so subsequent assertions see intact note
      executeCommand({
        command: "str_replace",
        path: "notes/human-huge.md",
        old_str: half1,
        new_str: hugeHumanBody
      });
      return { actions: 0 };
    }
  });
  assert.equal(hugeCycle.ran, true);
  assert.equal(hugeCycle.phases.consolidate.rejectedActions, 3);
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "human-huge.md"), "utf8"), hugeHumanRaw);

  // 2) Case-variant replacement during Dream on case-insensitive filesystems (Windows NTFS / macOS APFS)
  //    (notes/Guide.md -> delete -> create notes/guide.md)
  //    Rollback must restore notes/Guide.md and MUST NOT delete it via createdPaths case mismatch
  const origGuide = "---\nname: Guide\ntype: project\n---\nOriginal uppercase Guide.md content before Dream.";
  executeMemoryCommand(memRoot, {
    command: "create",
    path: "notes/Guide.md",
    file_text: origGuide
  });
  const res = await runDreamCycle(memRoot, {
    cwd: repoDir,
    force: true,
    now: () => nowMs,
    consolidateModel: async ({ executeCommand }) => {
      assert.equal(executeCommand({ command: "delete", path: "notes/Guide.md" }).ok, true);
      assert.equal(
        executeCommand({
          command: "create",
          path: "notes/guide.md",
          file_text: "---\nname: guide\ntype: project\n---\nReplacement lowercase guide.md content from Dream."
        }).ok,
        true
      );
      return { actions: 2 };
    }
  });
  assert.equal(res.ran, true);
  // Also simulate a legacy history entry that recorded the lowercase variant in createdPaths
  const historyPath = path.join(memRoot, DREAM_HISTORY_FILE);
  const rawHistory = fs.readFileSync(historyPath, "utf8").trim().split(/\r?\n/);
  const lastEntry = JSON.parse(rawHistory[rawHistory.length - 1]);
  if (!lastEntry.createdPaths.includes("notes/guide.md")) {
    lastEntry.createdPaths.push("notes/guide.md");
    rawHistory[rawHistory.length - 1] = JSON.stringify(lastEntry);
    fs.writeFileSync(historyPath, `${rawHistory.join("\n")}\n`, "utf8");
  }

  const rb = rollbackDreamCycle(memRoot, { cycleId: res.stats.cycleId, now: () => nowMs + 1000 });
  assert.equal(rb.ok, true);
  assert.equal(
    fs.existsSync(path.join(memRoot, "notes", "Guide.md")),
    true,
    "pre-Dream notes/Guide.md must survive rollback even if Dream created case-variant notes/guide.md"
  );
  assert.equal(fs.readFileSync(path.join(memRoot, "notes", "Guide.md"), "utf8"), origGuide);
});
