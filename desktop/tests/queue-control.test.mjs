import test from "node:test";
import assert from "node:assert/strict";
import { loadRendererLibModule } from "./load-main.mjs";

const q = await loadRendererLibModule("prompt-queue");
const make = (text, extra = {}) => q.createQueuedPromptItem({ sessionId: "s1", text, ...extra });
const session = { id: "s1", cwd: "D:/example", path: "D:/sessions/1.jsonl" };

test("queue moves keep attachments, identity and other sessions intact", () => {
  const first = make("one"), second = make("two", { promptPrefix: "extra" });
  const map = { s1: [first, second], s2: [] };
  const moved = q.moveQueuedPrompt(map, "s1", second.id, -1);
  assert.deepEqual(moved.s1, [second, first]);
  assert.equal(moved.s1[0], second);
  assert.equal(moved.s2, map.s2);
  assert.equal(q.moveQueuedPrompt(moved, "s1", second.id, -1), moved);
  assert.equal(q.moveQueuedPrompt(moved, "s1", "missing", 1), moved);
  assert.deepEqual(q.moveQueuedPrompt(moved, "s1", second.id, 1).s1, map.s1);
});

test("errors, interrupted replies and rejected approvals never authorize automatic follow-ups", () => {
  assert.equal(q.queueHoldForEvent({ type: "error", message: "connection failed" }), "failed");
  assert.equal(q.queueHoldForEvent({ type: "message_end", aborted: true }), "stopped");
  assert.equal(q.queueHoldForEvent({ type: "approval_resolved", decision: "deny" }), "denied");
  assert.equal(q.queueHoldForEvent({ type: "approval_resolved", outcome: "timeout" }), "denied");
  for (const event of [{ type: "agent_end" }, { type: "tool_end", status: "error" },
    { type: "approval_resolved", decision: "approve" }, { type: "status", isRunning: false }]) {
    assert.equal(q.queueHoldForEvent(event), null);
  }
});

test("window recovery restores ordered plain text only for the same project and session file", async () => {
  const lib = await loadRendererLibModule("queue-recovery");
  const items = [make("first"), make("second")];
  assert.equal(lib.queueSnapshot(session, [make("wrong project", { ownerCwd: "D:/other" })]), null);
  assert.equal(q.queueMatchesProject([make("first", { ownerCwd: session.cwd })], session.cwd), true);
  assert.equal(q.queueMatchesProject([make("wrong", { ownerCwd: "D:/other" })], session.cwd), false);
  const saved = lib.queueSnapshot(session, items);
  assert.ok(saved);
  const parsed = lib.parseQueueSnapshots(JSON.stringify([saved]));
  assert.equal(parsed.length, 1);
  assert.deepEqual(lib.restoreQueue(session, parsed[0]), items);
  for (const changes of [{ id: "other" }, { cwd: "other" }, { path: "other" }]) {
    assert.equal(lib.restoreQueue({ ...session, ...changes }, parsed[0]), null);
  }
  for (const extra of [{ promptPrefix: "private" }, { reviewComments: [{}] }, { images: [{}] },
    { displayAttachments: [{}] }, { text: "x".repeat(120000) }]) {
    assert.equal(lib.queueSnapshot(session, [items[0], make("other", extra)]), null);
  }
  assert.deepEqual(lib.parseQueueSnapshots("broken"), []);
  assert.deepEqual(lib.parseQueueSnapshots(JSON.stringify([{ ...saved, items: [null] }])), []);
  assert.deepEqual(lib.parseQueueSnapshots(JSON.stringify([{ ...saved, items: [items[0],items[0]] }])), []);
});

test("materialized JSONL can change its initial timestamp but not session identity or directory", async () => {
  const lib = await loadRendererLibModule("queue-recovery");
  const id = "01a2697c-705f-74e6-a803-c5a243d6bc1b";
  const dir = "D:\\sessions\\";
  const from = { ...session, id, path: dir + "2026-12-12T09-01-32-640Z_" + id + ".jsonl" };
  const to = { ...from, path: dir + "2026-12-12T09-01-33-597Z_" + id + ".jsonl" };
  const items = [make("saved", { sessionId: id })];
  const snapshot = lib.queueSnapshot(from, items);
  assert.deepEqual(lib.restoreQueue(to, snapshot), items);
  for (const path of [to.path.replace("sessions", "sessions2"), to.path + ".tmp",
    to.path.replace(id, "other"), to.path.replace("2026", "fake")]) {
    assert.equal(lib.restoreQueue({ ...to, path }, snapshot), null);
  }
});

test("UX-03 (#244): updateQueuedPromptInMap 与 rebuildQueuedPromptPrefix 清理/重建命令指令并保留附件", async () => {
  const lib = await loadRendererLibModule("queue-recovery");
  const attachPrefix = '<equaxis_quote>\nquoted\n</equaxis_quote>\n\n<attached_file name="a.ts" path="a.ts" reference="local_path" />';
  const oldCmdPrefix = '<equaxis_command_instruction>\nlearn template\n\nOLD_ACTION\n</equaxis_command_instruction>';

  const plainLearn = make("/learn OLD_ACTION", {
    ownerCwd: session.cwd,
    promptPrefix: oldCmdPrefix
  });
  const attachedLearn = make("/learn OLD_ACTION", {
    ownerCwd: session.cwd,
    promptPrefix: `${oldCmdPrefix}\n\n${attachPrefix}`,
    images: [{ type: "image", data: "QUJD", mimeType: "image/png" }]
  });

  // 1. 纯命令项清空为空白应被拒绝，防止产生带旧指令的空项
  const clearedMap = q.updateQueuedPromptInMap({ s1: [plainLearn] }, "s1", plainLearn.id, "   ", "zh");
  assert.equal(clearedMap.s1[0].text, "/learn OLD_ACTION");
  assert.equal(q.hasQueuedPromptExtras(plainLearn), false);
  assert.equal(q.hasQueuedPromptExtras(attachedLearn), true);

  // 2. 删除命令 -> 清除旧命令块，保留附件与图片，无附件项恢复为可落盘快照
  const deletedCmdPlain = q.updateQueuedPromptInMap({ s1: [plainLearn] }, "s1", plainLearn.id, "NEW_QUESTION", "zh");
  assert.equal(deletedCmdPlain.s1[0].text, "NEW_QUESTION");
  assert.equal(deletedCmdPlain.s1[0].promptPrefix, undefined);
  assert.equal("promptPrefix" in deletedCmdPlain.s1[0], false);
  assert.ok(lib.queueSnapshot(session, deletedCmdPlain.s1), "去掉命令前缀后的纯文本队列项应允许持久化");

  const deletedCmdAtt = q.updateQueuedPromptInMap({ s1: [attachedLearn] }, "s1", attachedLearn.id, "NEW_QUESTION", "zh");
  assert.equal(deletedCmdAtt.s1[0].text, "NEW_QUESTION");
  assert.equal(deletedCmdAtt.s1[0].promptPrefix, attachPrefix);
  assert.equal(deletedCmdAtt.s1[0].images?.length, 1);

  // 3. 改换无前缀命令 /plan -> 旧 /learn 被清除且保留附件
  const swappedPlan = q.updateQueuedPromptInMap({ s1: [attachedLearn] }, "s1", attachedLearn.id, "/plan CHECK_IT", "zh");
  assert.equal(swappedPlan.s1[0].promptPrefix, attachPrefix);

  // 4. 改换参数或换为 /grill-me -> 命令指令同步重建并剔除 OLD_ACTION
  const updatedLearn = q.updateQueuedPromptInMap({ s1: [attachedLearn] }, "s1", attachedLearn.id, "/learn NEW_ACTION", "zh");
  assert.ok(updatedLearn.s1[0].promptPrefix.includes("NEW_ACTION"));
  assert.equal(updatedLearn.s1[0].promptPrefix.includes("OLD_ACTION"), false);
  assert.ok(updatedLearn.s1[0].promptPrefix.includes(attachPrefix));

  const swappedGrill = q.updateQueuedPromptInMap({ s1: [plainLearn] }, "s1", plainLearn.id, "/grill-me ARCH_TOPIC", "zh");
  assert.ok(swappedGrill.s1[0].promptPrefix.includes("ARCH_TOPIC"));
  assert.equal(swappedGrill.s1[0].promptPrefix.includes("OLD_ACTION"), false);
  assert.equal(lib.queueSnapshot(session, swappedGrill.s1), null, "含新命令指令的项不应存入纯文本恢复文件");
});
