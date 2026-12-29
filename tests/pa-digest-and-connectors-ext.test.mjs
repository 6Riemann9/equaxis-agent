import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RISK } from "#protocol/permission";
import { shouldScanToolOutput } from "#protocol/prompt-injection";
import { createPersonalTodo } from "../src/personal/todo-store.mjs";
import { createReminder } from "../src/personal/reminder-store.mjs";
import { grantStandingAuthority } from "../src/personal/standing-grants.mjs";
import { generatePersonalDigest } from "../src/personal/digest-runner.mjs";
import { classifyToolCall } from "../src/policy.mjs";
import { createToolCatalog } from "../src/tool-catalog.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m32-digest-"));
}

test("Morning & Evening digests aggregate todos/reminders/mail, dedup per day, and enforce Standing Grant drift", async () => {
  const homeDir = makeTempHome();
  try {
    await createPersonalTodo({ homeDir }, { title: "核对 QQ 邮箱季度账单" });
    await createReminder({ homeDir }, { title: "下午三点周会", schedule: "in 30m" });

    // 1. Morning digest without Standing Grant gate (interactive user call)
    const morning1 = await generatePersonalDigest({
      homeDir,
      kind: "morning",
      mailHighlights: [
        { subject: "合同审批", from: "legal@company.com", injectionScan: { suspicious: false } },
        { subject: "Suspicious", from: "evil@test", injectionScan: { suspicious: true } }
      ]
    });
    assert.equal(morning1.ok, true);
    assert.equal(morning1.deduplicated, false);
    assert.match(morning1.markdown, /核对 QQ 邮箱季度账单/);
    assert.match(morning1.markdown, /下午三点周会/);
    assert.match(morning1.markdown, /含疑似注入文本已隔离/);

    // Same-day repeat deduplicates in Inbox
    const morning2 = await generatePersonalDigest({ homeDir, kind: "morning" });
    assert.equal(morning2.ok, true);
    assert.equal(morning2.deduplicated, true);

    // 2. Autonomous digest with Standing Grant: missing -> blocked, granted -> allowed, drifted -> blocked
    const taskSpec = {
      scope: "scheduled_task",
      cwd: homeDir,
      prompt: "每日晚间复盘",
      allowedTools: ["personal_digest"],
      dataSources: ["todos", "reminders", "inbox"]
    };
    const missingGrant = await generatePersonalDigest({
      homeDir,
      kind: "evening",
      grantTaskId: "sched_evening_digest",
      grantSpec: taskSpec
    });
    assert.equal(missingGrant.ok, false);
    assert.equal(missingGrant.blockedByGrant, true);

    await grantStandingAuthority(
      { homeDir },
      {
        taskId: "sched_evening_digest",
        ...taskSpec,
        maxRunBudgetUsd: 0.2,
        maxTotalBudgetUsd: 2.0,
        expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString()
      }
    );

    const grantedRun = await generatePersonalDigest({
      homeDir,
      kind: "evening",
      grantTaskId: "sched_evening_digest",
      grantSpec: taskSpec
    });
    assert.equal(grantedRun.ok, true);
    assert.match(grantedRun.markdown, /晚间复盘/);

    const driftedRun = await generatePersonalDigest({
      homeDir,
      kind: "evening",
      grantTaskId: "sched_evening_digest",
      grantSpec: { ...taskSpec, allowedTools: ["personal_digest", "bash"] }
    });
    assert.equal(driftedRun.ok, false);
    assert.equal(driftedRun.blockedByGrant, true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("M32 personal-connectors tools enforce mail send approval, external injection scanning, and lazy catalog discovery", () => {
  assert.equal(classifyToolCall("mail_connector", { action: "list" }).risk, RISK.LOW);
  assert.equal(classifyToolCall("mail_connector", { action: "draft" }).risk, RISK.MEDIUM);
  const sendClass = classifyToolCall("mail_connector", { action: "send" });
  assert.equal(sendClass.risk, RISK.HIGH);
  assert.equal(sendClass.approval, true);

  assert.equal(classifyToolCall("notes_vault", { action: "search" }).risk, RISK.LOW);
  assert.equal(classifyToolCall("notes_vault", { action: "write" }).risk, RISK.MEDIUM);
  assert.equal(classifyToolCall("watcher_manage", { action: "list" }).risk, RISK.LOW);
  assert.equal(classifyToolCall("personal_digest", {}).risk, RISK.LOW);

  // External mail & watcher tools MUST remain scanned for indirect prompt injection
  assert.equal(shouldScanToolOutput("mail_connector"), true);
  assert.equal(shouldScanToolOutput("watcher_manage"), true);

  const catalog = createToolCatalog();
  const mailHits = catalog.search("qq邮箱 发邮件");
  assert.ok(mailHits.some((t) => t.name === "mail_connector"));
  const notesHits = catalog.search("obsidian 笔记");
  assert.ok(notesHits.some((t) => t.name === "notes_vault"));
  const watcherHits = catalog.search("rss 监控");
  assert.ok(watcherHits.some((t) => t.name === "watcher_manage"));
});
