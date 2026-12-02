import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUDIT_FULL_CONTENT_MAX_BYTES, NativeMemoryCore, dispatchMemoryAction } from "../src/memory-core.mjs";

function makeCore() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-audit-test-"));
  return { core: new NativeMemoryCore({ rootDir }), rootDir };
}

test("mutations append audit entries with actor and previews", async () => {
  const { core, rootDir } = makeCore();
  const { record } = await core.remember({ wing: "w", room: "r", content: "audit me please", source_file: "test-suite" });
  await core.updateMemory({ drawer_id: record.drawer_id, content: "updated content", source_file: "test-suite" });
  core.addFact({ subject: "alpha", predicate: "knows", object: "beta", metadata: { source: "test-suite" } });
  core.deleteMemory(record.drawer_id);

  const log = core.auditLog({ limit: 10 });
  assert.equal(log.total, 4);
  const actions = log.entries.map((entry) => entry.action);
  assert.deepEqual(actions, ["delete", "add_fact", "update", "remember"]); // newest first

  const rememberEntry = log.entries.find((entry) => entry.action === "remember");
  assert.equal(rememberEntry.actor, "test-suite");
  assert.equal(rememberEntry.drawer_id, record.drawer_id);
  assert.match(rememberEntry.preview, /audit me/);

  const updateEntry = log.entries.find((entry) => entry.action === "update");
  assert.match(updateEntry.before.preview, /audit me/);
  assert.match(updateEntry.after.preview, /updated content/);

  const deleteEntry = log.entries.find((entry) => entry.action === "delete");
  assert.match(deleteEntry.before.preview, /updated content/);

  const factEntry = log.entries.find((entry) => entry.action === "add_fact");
  assert.equal(factEntry.subject, "alpha");
  assert.equal(factEntry.predicate, "knows");

  // The file lives inside the memory root and survives a reload.
  assert.ok(fs.existsSync(path.join(rootDir, "audit.jsonl")));
  const reloaded = new NativeMemoryCore({ rootDir });
  assert.equal(reloaded.auditLog({ limit: 10 }).total, 4);
});

test("audit_log paginates and is reachable through the action dispatcher", async () => {
  const { core } = makeCore();
  for (let i = 0; i < 7; i += 1) {
    await core.remember({ wing: "w", room: "r", content: `entry ${i}` });
  }
  const page = await dispatchMemoryAction(core, "audit_log", { limit: 3, offset: 3 });
  assert.equal(page.entries.length, 3);
  assert.equal(page.total, 7);
  const tail = await dispatchMemoryAction(core, "audit_log", { limit: 3, offset: 6 });
  assert.equal(tail.entries.length, 1);
});

test("audit failures never break memory operations", async () => {
  const { core, rootDir } = makeCore();
  // Make the audit path unwritable by pointing it at a directory.
  fs.mkdirSync(path.join(rootDir, "audit.jsonl"), { recursive: true });
  const { record } = await core.remember({ wing: "w", room: "r", content: "still works" });
  assert.ok(record.drawer_id);
  assert.equal(core.drawers.length, 1);
});

test("audit assigns unique ids and before_full snapshots, and rollback_audit losslessly restores delete & update", async () => {
  const { core } = makeCore();
  const created = await core.remember({
    wing: "project",
    room: "arch",
    hall: "hall_facts",
    content: "original durable architecture note",
    source_file: "docs/arch.md",
    metadata: { author: "alice", tags: ["core"] },
  });
  const drawerId = created.record.drawer_id;

  core.updateMemory({
    drawer_id: drawerId,
    wing: "project",
    room: "temp",
    hall: "hall_advice",
    content: "mutated temporary note",
    source_file: "editor",
  });
  core.deleteMemory(drawerId);

  const initialLog = core.auditLog({ limit: 10 });
  const ids = initialLog.entries.map((entry) => entry.id);
  assert.equal(ids.every((id) => typeof id === "string" && id.startsWith("aud_")), true);
  assert.equal(new Set(ids).size, ids.length, "audit entry ids must be unique");

  const deleteEntry = initialLog.entries.find((entry) => entry.action === "delete");
  const updateEntry = initialLog.entries.find((entry) => entry.action === "update");
  assert.equal(deleteEntry.before_full.content, "mutated temporary note");
  assert.equal(deleteEntry.before_full.room, "temp");
  assert.equal(updateEntry.before_full.content, "original durable architecture note");
  assert.equal(updateEntry.before_full.wing, "project");
  assert.equal(updateEntry.before_full.room, "arch");
  assert.equal(updateEntry.before_full.hall, "hall_facts");
  assert.equal(updateEntry.before_full.source_file, "docs/arch.md");
  assert.deepEqual(updateEntry.before_full.metadata, { author: "alice", tags: ["core"] });

  // Rollback the delete -> restores the drawer as it was before delete
  const afterDeleteRollback = await dispatchMemoryAction(core, "rollback_audit", { audit_id: deleteEntry.id });
  assert.equal(afterDeleteRollback.rolled_back, true);
  assert.equal(afterDeleteRollback.record.drawer_id, drawerId);
  assert.equal(afterDeleteRollback.record.content, "mutated temporary note");
  assert.equal(core.drawers.length, 1);

  // Rollback the update -> reverts back to the original pre-update state losslessly
  const afterUpdateRollback = await dispatchMemoryAction(core, "rollback_audit", { audit_id: updateEntry.id });
  assert.equal(afterUpdateRollback.rolled_back, true);
  assert.equal(afterUpdateRollback.record.content, "original durable architecture note");
  assert.equal(afterUpdateRollback.record.room, "arch");
  assert.equal(afterUpdateRollback.record.hall, "hall_facts");
  assert.equal(afterUpdateRollback.record.source_file, "docs/arch.md");
  assert.deepEqual(afterUpdateRollback.record.metadata, { author: "alice", tags: ["core"] });

  // Audit history is strictly append-only: all 3 original entries remain + 2 new rollback entries
  const finalLog = core.auditLog({ limit: 20 });
  assert.equal(finalLog.total, 5);
  assert.equal(finalLog.entries[0].action, "rollback");
  assert.equal(finalLog.entries[0].target_audit_id, updateEntry.id);
  assert.equal(finalLog.entries[1].action, "rollback");
  assert.equal(finalLog.entries[1].target_audit_id, deleteEntry.id);
  assert.ok(finalLog.entries.some((entry) => entry.id === deleteEntry.id));
  assert.ok(finalLog.entries.some((entry) => entry.id === updateEntry.id));

  // Non-rollbackable or unknown audit ids fail cleanly
  const rememberEntry = finalLog.entries.find((entry) => entry.action === "remember");
  await assert.rejects(core.rollbackAudit({ audit_id: rememberEntry.id }), /cannot be rolled back/);
  await assert.rejects(core.rollbackAudit({ audit_id: "aud_missing" }), /Unknown audit entry/);
});

test("before_full bounds oversized drawer content at 24KB and blocks lossy rollback", async () => {
  const { core } = makeCore();
  const oversized = "中".repeat(12000); // 36,000 UTF-8 bytes > 24KB
  const { record } = await core.remember({ wing: "w", room: "r", content: oversized });
  core.deleteMemory(record.drawer_id);

  const deleteEntry = core.auditLog({ limit: 5 }).entries.find((entry) => entry.action === "delete");
  assert.ok(deleteEntry.before_full);
  assert.ok(Buffer.byteLength(deleteEntry.before_full.content, "utf8") <= AUDIT_FULL_CONTENT_MAX_BYTES);
  assert.equal(deleteEntry.before_full.content_truncated, true);
  assert.ok(!deleteEntry.before_full.content.includes("\ufffd"), "UTF-8 truncation must not split codepoints");

  await assert.rejects(core.rollbackAudit({ audit_id: deleteEntry.id }), /cannot be losslessly rolled back/);
});
