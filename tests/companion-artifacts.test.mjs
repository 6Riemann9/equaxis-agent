import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";
import {
  captureBaseline,
  captureResult,
  readManifest,
  revertTask
} from "../src/companion-artifacts.mjs";
import { runCompanionWorker } from "../src/companion-runtime.mjs";
import { CompanionStore } from "../src/companion-store.mjs";
import { startCompanionWebhook } from "../src/companion-webhook.mjs";

const ADMIN = ["fixture", "artifacts", "admin", "cred"].join("-");
const authHeaders = (token = ADMIN) => ({ authorization: `Bearer ${token}` });

let suiteHome;
const tempDirs = [];

before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-companion-artifacts-home-");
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

function tmpRoot(prefix = "companion-art-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(dir, relPath, content) {
  const target = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

test("TEAM-05: captureResult persists post-task fingerprints and revertTask blocks local edits (incl. same-length) unless forced", () => {
  const root = tmpRoot("art-mod-");
  const ws = path.join(root, "ws");
  writeFile(ws, "user-doc.txt", "orig-user-doc\n");
  captureBaseline(root, "t-mod", ws);

  writeFile(ws, "user-doc.txt", "companion-edit-v1\n");
  const manifest = captureResult(root, "t-mod", ws);
  const modEntry = manifest.modified.find((e) => e.path === "user-doc.txt");
  assert.ok(modEntry, "modified entry must exist in manifest");
  assert.equal(modEntry.afterExists, true);
  assert.equal(modEntry.afterKind, "file");
  assert.equal(modEntry.afterHash, sha256File(path.join(ws, "user-doc.txt")));

  // 1) Same-length, same-ms edit by human: size & coarse mtime may match, only content hash catches it
  writeFile(ws, "user-doc.txt", "companion-edit-v2\n");
  const sameLenRefused = revertTask({ rootDir: root, taskId: "t-mod", workspace: ws, force: false });
  assert.equal(sameLenRefused.ok, false);
  assert.equal(sameLenRefused.conflict, true);
  assert.ok(Array.isArray(sameLenRefused.conflicts) && sameLenRefused.conflicts.length === 1);
  assert.equal(sameLenRefused.conflicts[0].path, "user-doc.txt");
  assert.equal(sameLenRefused.conflicts[0].reason, "content_modified");
  assert.equal(fs.readFileSync(path.join(ws, "user-doc.txt"), "utf8"), "companion-edit-v2\n");

  // 2) Different-length uncommitted human work
  const humanContent = "HUMAN-LOCAL-UNCOMMITTED-WORK-DO-NOT-OVERWRITE\n";
  writeFile(ws, "user-doc.txt", humanContent);
  const refused = revertTask({ rootDir: root, taskId: "t-mod", workspace: ws, force: false });
  assert.equal(refused.ok, false);
  assert.equal(refused.conflict, true);
  assert.equal(refused.conflicts[0].path, "user-doc.txt");
  assert.equal(refused.conflicts[0].reason, "content_modified");
  assert.equal(fs.readFileSync(path.join(ws, "user-doc.txt"), "utf8"), humanContent);

  // 3) Explicit force: true overrides local drift and reports forced: true
  const forced = revertTask({ rootDir: root, taskId: "t-mod", workspace: ws, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.forced, true);
  assert.deepEqual(forced.restored, ["user-doc.txt"]);
  assert.equal(fs.readFileSync(path.join(ws, "user-doc.txt"), "utf8"), "orig-user-doc\n");
});

test("TEAM-05: created-then-edited, externally-deleted, deleted-then-recreated, and type-changed files are all refused on force:false", () => {
  // 1) Created by task, then edited locally by human
  const root1 = tmpRoot("art-add-edit-");
  const ws1 = path.join(root1, "ws");
  fs.mkdirSync(ws1, { recursive: true });
  captureBaseline(root1, "t-add-edit", ws1);
  writeFile(ws1, "created.txt", "created-by-task\n");
  captureResult(root1, "t-add-edit", ws1);

  writeFile(ws1, "created.txt", "human-added-more-work\n");
  const r1 = revertTask({ rootDir: root1, taskId: "t-add-edit", workspace: ws1, force: false });
  assert.equal(r1.ok, false);
  assert.equal(r1.conflict, true);
  assert.equal(r1.conflicts[0].path, "created.txt");
  assert.equal(r1.conflicts[0].reason, "content_modified");
  assert.equal(fs.readFileSync(path.join(ws1, "created.txt"), "utf8"), "human-added-more-work\n");

  // 2) Created by task, then deleted externally by human
  fs.rmSync(path.join(ws1, "created.txt"));
  const r2 = revertTask({ rootDir: root1, taskId: "t-add-edit", workspace: ws1, force: false });
  assert.equal(r2.ok, false);
  assert.equal(r2.conflict, true);
  assert.equal(r2.conflicts[0].path, "created.txt");
  assert.equal(r2.conflicts[0].reason, "deleted_externally");

  // 3) Deleted by task, then recreated locally by human (regular file AND directory)
  const root3 = tmpRoot("art-del-recreate-");
  const ws3 = path.join(root3, "ws");
  writeFile(ws3, "gone.txt", "old-content\n");
  captureBaseline(root3, "t-del", ws3);
  fs.rmSync(path.join(ws3, "gone.txt"));
  const delManifest = captureResult(root3, "t-del", ws3);
  assert.equal(delManifest.deleted[0].afterExists, false);
  assert.equal(delManifest.deleted[0].afterKind, "missing");

  writeFile(ws3, "gone.txt", "brand-new-human-file\n");
  const r3 = revertTask({ rootDir: root3, taskId: "t-del", workspace: ws3, force: false });
  assert.equal(r3.ok, false);
  assert.equal(r3.conflict, true);
  assert.equal(r3.conflicts[0].path, "gone.txt");
  assert.equal(r3.conflicts[0].reason, "recreated");
  assert.equal(fs.readFileSync(path.join(ws3, "gone.txt"), "utf8"), "brand-new-human-file\n");

  // Recreated as a directory / dangling junction must also be detected
  fs.rmSync(path.join(ws3, "gone.txt"));
  fs.mkdirSync(path.join(ws3, "gone.txt"), { recursive: true });
  const r3Dir = revertTask({ rootDir: root3, taskId: "t-del", workspace: ws3, force: false });
  assert.equal(r3Dir.ok, false);
  assert.equal(r3Dir.conflict, true);
  assert.equal(r3Dir.conflicts[0].reason, "recreated");

  fs.rmSync(path.join(ws3, "gone.txt"), { recursive: true, force: true });
  fs.symlinkSync(
    path.join(ws3, "nonexistent-target-dir"),
    path.join(ws3, "gone.txt"),
    process.platform === "win32" ? "junction" : "dir"
  );
  const r3Dangling = revertTask({ rootDir: root3, taskId: "t-del", workspace: ws3, force: false });
  assert.equal(r3Dangling.ok, false);
  assert.equal(r3Dangling.conflict, true);
  assert.equal(r3Dangling.conflicts[0].reason, "recreated");

  // 4) Modified file replaced by directory (type_changed) or deleted externally (deleted_externally)
  const root4 = tmpRoot("art-type-");
  const ws4 = path.join(root4, "ws");
  writeFile(ws4, "slot", "orig\n");
  captureBaseline(root4, "t-type", ws4);
  writeFile(ws4, "slot", "task-v2\n");
  captureResult(root4, "t-type", ws4);

  fs.rmSync(path.join(ws4, "slot"));
  const r4Del = revertTask({ rootDir: root4, taskId: "t-type", workspace: ws4, force: false });
  assert.equal(r4Del.ok, false);
  assert.equal(r4Del.conflict, true);
  assert.equal(r4Del.conflicts[0].reason, "deleted_externally");
  assert.equal(fs.existsSync(path.join(ws4, "slot")), false, "must not resurrect externally deleted file");

  fs.mkdirSync(path.join(ws4, "slot"), { recursive: true });
  writeFile(ws4, "slot/keep.txt", "keep\n");
  const r4Dir = revertTask({ rootDir: root4, taskId: "t-type", workspace: ws4, force: false });
  assert.equal(r4Dir.ok, false);
  assert.equal(r4Dir.conflict, true);
  assert.equal(r4Dir.conflicts[0].reason, "type_changed");
  assert.equal(fs.readFileSync(path.join(ws4, "slot", "keep.txt"), "utf8"), "keep\n");

  // 5) Task created a directory symlink/junction; human retargets it -> type_changed conflict refused
  const root5 = tmpRoot("art-sym-retarget-");
  const ws5 = path.join(root5, "ws");
  const targetA = path.join(ws5, "dir-a");
  const targetB = path.join(ws5, "dir-b");
  writeFile(ws5, "dir-a/a.txt", "A\n");
  writeFile(ws5, "dir-b/b.txt", "B\n");
  captureBaseline(root5, "t-sym-retarget", ws5);
  fs.symlinkSync(targetA, path.join(ws5, "active-link"), process.platform === "win32" ? "junction" : "dir");
  const symManifest = captureResult(root5, "t-sym-retarget", ws5);
  const symEntry = symManifest.added.find((e) => e.path === "active-link");
  assert.equal(symEntry?.afterKind, "symlink");
  assert.ok(typeof symEntry?.afterSymlinkTarget === "string" && symEntry.afterSymlinkTarget.length > 0);

  // Retarget active-link from dir-a -> dir-b
  fs.rmSync(path.join(ws5, "active-link"), { recursive: true, force: true });
  fs.symlinkSync(targetB, path.join(ws5, "active-link"), process.platform === "win32" ? "junction" : "dir");
  const r5 = revertTask({ rootDir: root5, taskId: "t-sym-retarget", workspace: ws5, force: false });
  assert.equal(r5.ok, false);
  assert.equal(r5.conflict, true);
  assert.equal(r5.conflicts[0].path, "active-link");
  assert.equal(r5.conflicts[0].reason, "type_changed");
  assert.equal(fs.readFileSync(path.join(targetA, "a.txt"), "utf8"), "A\n");
  assert.equal(fs.readFileSync(path.join(targetB, "b.txt"), "utf8"), "B\n");
});

test("TEAM-05: atomic all-or-nothing preflight leaves clean files untouched when any sibling file drifted (incl. >64KB binary) and allows clean mtime touch", () => {
  const root = tmpRoot("art-atomic-");
  const ws = path.join(root, "ws");
  writeFile(ws, "clean-mod.txt", "orig-clean\n");
  writeFile(ws, "clean-del.txt", "orig-deleted\n");
  writeFile(ws, "drifted.txt", "orig-drifted\n");
  const binOrig = Buffer.alloc(96 * 1024, 0x41);
  writeFile(ws, "blob.bin", binOrig);
  captureBaseline(root, "t-atomic", ws);

  writeFile(ws, "clean-mod.txt", "task-clean\n");
  writeFile(ws, "clean-add.txt", "task-added\n");
  fs.rmSync(path.join(ws, "clean-del.txt"));
  writeFile(ws, "drifted.txt", "task-drifted\n");
  const binTask = Buffer.alloc(96 * 1024, 0x42);
  writeFile(ws, "blob.bin", binTask);
  captureResult(root, "t-atomic", ws);

  // Human mutates ONLY drifted.txt and 1 byte of >64KB blob.bin (same byte length!)
  writeFile(ws, "drifted.txt", "human-drifted-edit\n");
  const binHuman = Buffer.from(binTask);
  binHuman[4096] = 0x7f;
  writeFile(ws, "blob.bin", binHuman);

  const refused = revertTask({ rootDir: root, taskId: "t-atomic", workspace: ws, force: false });
  assert.equal(refused.ok, false);
  assert.equal(refused.conflict, true);
  const conflictPaths = refused.conflicts.map((c) => c.path).sort();
  assert.deepEqual(conflictPaths, ["blob.bin", "drifted.txt"]);

  // ZERO files may be mutated when preflight fails!
  assert.equal(fs.readFileSync(path.join(ws, "clean-mod.txt"), "utf8"), "task-clean\n", "clean modified file must NOT be reverted");
  assert.equal(fs.readFileSync(path.join(ws, "clean-add.txt"), "utf8"), "task-added\n", "clean added file must NOT be removed");
  assert.equal(fs.existsSync(path.join(ws, "clean-del.txt")), false, "clean deleted file must NOT be recreated");
  assert.equal(fs.readFileSync(path.join(ws, "drifted.txt"), "utf8"), "human-drifted-edit\n");
  assert.equal(sha256File(path.join(ws, "blob.bin")), crypto.createHash("sha256").update(binHuman).digest("hex"));

  // Restore drifted files back to exact post-task bytes, then bump mtime without changing bytes -> must succeed cleanly!
  writeFile(ws, "drifted.txt", "task-drifted\n");
  writeFile(ws, "blob.bin", binTask);
  const futureSec = Math.floor(Date.now() / 1000) + 120;
  fs.utimesSync(path.join(ws, "clean-mod.txt"), futureSec, futureSec);

  const okRes = revertTask({ rootDir: root, taskId: "t-atomic", workspace: ws, force: false });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.forced, false);
  assert.equal(fs.readFileSync(path.join(ws, "clean-mod.txt"), "utf8"), "orig-clean\n");
  assert.equal(fs.existsSync(path.join(ws, "clean-add.txt")), false);
  assert.equal(fs.readFileSync(path.join(ws, "clean-del.txt"), "utf8"), "orig-deleted\n");
  assert.equal(fs.readFileSync(path.join(ws, "drifted.txt"), "utf8"), "orig-drifted\n");
});

test("TEAM-05 HTTP: real POST /revert/:taskId returns 409 on local edit, preserves all files atomically, and succeeds with force:true", async () => {
  const root = tmpRoot("art-http-");
  const storeRoot = path.join(root, "companion");
  fs.mkdirSync(storeRoot, { recursive: true });
  const store = CompanionStore.open(storeRoot);
  store.createTeammate({ name: "alpha", persona: "coder", workspace: "ws" });
  const ws = store.teammateDirectory(store.getTeammate("alpha"), root);
  writeFile(ws, "clean.txt", "orig-clean\n");
  writeFile(ws, "user-doc.txt", "orig-user-doc\n");

  const webhook = await startCompanionWebhook({ store, credential: ADMIN, projectRoot: root, host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${webhook.port}`;
  try {
    const subRes = await fetch(`${base}/task/alpha`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ instruction: "Edit clean.txt and user-doc.txt" })
    });
    assert.equal(subRes.status, 202);
    const { taskId } = await subRes.json();

    const workerSummary = await runCompanionWorker({
      store,
      projectRoot: root,
      once: true,
      routines: false,
      executor: async (_task, { workspacePath }) => {
        writeFile(workspacePath, "clean.txt", "companion-clean-v1\n");
        writeFile(workspacePath, "user-doc.txt", "companion-edit-v1\n");
        return "RESULT:\nUpdated both files.";
      }
    });
    assert.equal(workerSummary.completed, 1);

    // Human edits user-doc.txt locally outside Companion
    const userLocal = "HUMAN-LOCAL-UNCOMMITTED-WORK-DO-NOT-OVERWRITE\n";
    writeFile(ws, "user-doc.txt", userLocal);
    const userHash = sha256File(path.join(ws, "user-doc.txt"));
    const cleanHash = sha256File(path.join(ws, "clean.txt"));

    // POST /revert/:taskId with force: false MUST return HTTP 409 and touch ZERO files
    const rev409 = await fetch(`${base}/revert/${taskId}`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ force: false })
    });
    assert.equal(rev409.status, 409);
    const body409 = await rev409.json();
    assert.equal(body409.ok, false);
    assert.equal(body409.conflict, true);
    assert.ok(Array.isArray(body409.conflicts) && body409.conflicts.some((c) => c.path === "user-doc.txt"));
    assert.equal(sha256File(path.join(ws, "user-doc.txt")), userHash, "human edit must survive HTTP 409");
    assert.equal(sha256File(path.join(ws, "clean.txt")), cleanHash, "clean sibling file must stay untouched on HTTP 409");

    // POST /revert/:taskId with force: true MUST return HTTP 200 and restore both files
    const rev200 = await fetch(`${base}/revert/${taskId}`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ force: true })
    });
    assert.equal(rev200.status, 200);
    const body200 = await rev200.json();
    assert.equal(body200.ok, true);
    assert.equal(body200.forced, true);
    assert.equal(fs.readFileSync(path.join(ws, "user-doc.txt"), "utf8"), "orig-user-doc\n");
    assert.equal(fs.readFileSync(path.join(ws, "clean.txt"), "utf8"), "orig-clean\n");
  } finally {
    await webhook.close();
  }
});

test("TEAM-05 compat: legacy manifest lacking afterHash/afterExists/afterKind reverts cleanly when untouched and catches size/recreate drift", () => {
  const root = tmpRoot("art-legacy-");
  const ws = path.join(root, "ws");
  writeFile(ws, "doc.md", "before\n");
  writeFile(ws, "gone.md", "was-here\n");
  captureBaseline(root, "t-legacy", ws);
  writeFile(ws, "doc.md", "after-v1\n");
  writeFile(ws, "new.md", "added\n");
  fs.rmSync(path.join(ws, "gone.md"));
  captureResult(root, "t-legacy", ws);

  // Strip all new post-task fingerprint fields to simulate a pre-fix manifest.json
  const manifestPath = path.join(root, "artifacts", "t-legacy", "manifest.json");
  const legacyManifest = readManifest(root, "t-legacy");
  legacyManifest.added = legacyManifest.added.map(({ path: p, size, diffable }) => ({ path: p, size, diffable }));
  legacyManifest.modified = legacyManifest.modified.map(({ path: p, size, previousSize, diffable }) => ({ path: p, size, previousSize, diffable }));
  legacyManifest.deleted = legacyManifest.deleted.map(({ path: p, size, previousSize }) => ({ path: p, size, previousSize }));
  fs.writeFileSync(manifestPath, JSON.stringify(legacyManifest, null, 2), "utf8");

  // 1) Size drift or recreated deleted file on legacy manifest is still safely caught
  writeFile(ws, "doc.md", "human-longer-local-edit\n");
  writeFile(ws, "gone.md", "recreated-by-human\n");
  const legacyConflict = revertTask({ rootDir: root, taskId: "t-legacy", workspace: ws, force: false });
  assert.equal(legacyConflict.ok, false);
  assert.equal(legacyConflict.conflict, true);
  assert.deepEqual(legacyConflict.conflicts.map((c) => c.path).sort(), ["doc.md", "gone.md"]);

  // 2) Clean legacy workspace (files match recorded post-task size / deletion) reverts cleanly without false breakage
  writeFile(ws, "doc.md", "after-v1\n");
  fs.rmSync(path.join(ws, "gone.md"));
  const legacyOk = revertTask({ rootDir: root, taskId: "t-legacy", workspace: ws, force: false });
  assert.equal(legacyOk.ok, true);
  assert.equal(fs.readFileSync(path.join(ws, "doc.md"), "utf8"), "before\n");
  assert.equal(fs.existsSync(path.join(ws, "new.md")), false);
  assert.equal(fs.readFileSync(path.join(ws, "gone.md"), "utf8"), "was-here\n");
});
