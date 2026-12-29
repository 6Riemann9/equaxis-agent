import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensurePersonalHomeLayout,
  readPersonalProfile,
  updatePersonalProfile,
  createPersonalTodo,
  updatePersonalTodo,
  listPersonalTodos,
  deletePersonalTodo,
  grantStandingAuthority,
  checkStandingGrant,
  revokeStandingGrant,
  listStandingGrants
} from "../src/personal/index.mjs";
import { createFileMemoryPort, isMemoryExpired, parseFrontmatter } from "#memory";
import { classifyToolCall } from "../src/policy.mjs";
import { shouldScanToolOutput } from "#protocol/prompt-injection";
import { createToolCatalog } from "../src/tool-catalog.mjs";

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-pa-m30-3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("Personal profile, cross-session todos, and follow-up lifecycles persist outside Git repos", async (t) => {
  const homeDir = makeTempHome(t);
  const layout = ensurePersonalHomeLayout({ homeDir });
  assert.equal(fs.existsSync(layout.personalHome), true);
  assert.equal(fs.existsSync(layout.workspaceDir), true);
  assert.equal(fs.existsSync(layout.memoryDir), true);

  const initial = readPersonalProfile({ homeDir });
  assert.equal(initial.nodeRole, "primary");
  assert.equal(initial.preferredChannels.im, "feishu");
  assert.equal(initial.preferredChannels.mail, "qq_mail");

  const updated = await updatePersonalProfile(
    { homeDir },
    { displayName: "主人", preferredAddress: "主人", timezone: "Asia/Shanghai", quietHours: { enabled: true } }
  );
  assert.equal(updated.displayName, "主人");
  assert.equal(updated.quietHours.enabled, true);

  // 拒绝把疑似密钥写进个人画像或待办
  await assert.rejects(
    () => updatePersonalProfile({ homeDir }, { displayName: "sk-1234567890abcdefghijklmnop" }),
    /Credentials cannot be stored/i
  );

  const t1 = await createPersonalTodo(
    { homeDir, now: new Date("2026-12-29T01:00:00.000Z") },
    {
      title: "等王总回复合同邮件",
      priority: "high",
      lifecycle: "waiting_for_condition",
      waitCondition: "QQ 邮箱收到王总确认邮件",
      followUpAt: "2026-12-29T06:00:00.000Z",
      tags: ["work", "mail"]
    }
  );
  const t2 = await createPersonalTodo(
    { homeDir, now: new Date("2026-12-29T01:05:00.000Z") },
    { title: "买猫粮", priority: "normal", tags: ["life"] }
  );

  // 跨会话读取稳定存在，不受 sessionId 限制
  const active = listPersonalTodos({ homeDir });
  assert.equal(active.length, 2);
  assert.equal(active[0].id, t1.id);

  // 到期追问列表只命中 followUpAt <= now 的条目
  assert.equal(
    listPersonalTodos({ homeDir }, { dueFollowUpOnly: true, now: new Date("2026-12-29T05:00:00.000Z") }).length,
    0
  );
  const dueFollowUps = listPersonalTodos(
    { homeDir },
    { dueFollowUpOnly: true, now: new Date("2026-12-29T06:00:01.000Z") }
  );
  assert.equal(dueFollowUps.length, 1);
  assert.equal(dueFollowUps[0].id, t1.id);

  const done = await updatePersonalTodo(
    { homeDir, now: new Date("2026-12-29T07:00:00.000Z") },
    { id: t1.id, lifecycle: "done" }
  );
  assert.equal(done.completedAt, "2026-12-29T07:00:00.000Z");
  assert.equal(listPersonalTodos({ homeDir }).length, 1);
  assert.equal(listPersonalTodos({ homeDir }, { includeClosed: true }).length, 2);

  const del = await deletePersonalTodo({ homeDir }, { id: t2.id });
  assert.equal(del.deleted, true);
  assert.equal(listPersonalTodos({ homeDir }, { includeClosed: true }).length, 1);
});

test("Standing Grants store binds concrete task fingerprint and invalidates immediately on task mutation or revoke", async (t) => {
  const homeDir = makeTempHome(t);
  const now = new Date("2026-12-29T01:00:00.000Z");
  const baseSpec = {
    taskId: "sched-feishu-morning",
    scope: "scheduled_task",
    cwd: path.join(homeDir, ".equaxis", "personal", "workspace"),
    prompt: "汇总今日待办与 QQ 邮箱重点邮件",
    allowedTools: ["personal_todo", "inbox_query"],
    dataSources: ["qq_mail:inbox"]
  };

  const grant = await grantStandingAuthority(
    { homeDir, now },
    {
      ...baseSpec,
      maxRunBudgetUsd: 0.25,
      maxTotalBudgetUsd: 3.0,
      expiresAt: "2027-01-29T01:00:00.000Z"
    }
  );
  assert.equal(listStandingGrants({ homeDir }).length, 1);

  assert.equal(
    checkStandingGrant({ homeDir, now }, { taskId: baseSpec.taskId, currentSpec: baseSpec, spentTotalUsd: 0.5 }).active,
    true
  );

  // 任务内容篡改 -> 立即失效
  const mutatedCheck = checkStandingGrant(
    { homeDir, now },
    {
      taskId: baseSpec.taskId,
      currentSpec: { ...baseSpec, prompt: "汇总邮件并自动回复全部发件人" },
      spentTotalUsd: 0.5
    }
  );
  assert.equal(mutatedCheck.active, false);
  assert.equal(mutatedCheck.reason, "fingerprint_mismatch");

  // 一键吊销
  const rev = await revokeStandingGrant({ homeDir, now }, { id: grant.id });
  assert.equal(rev.revoked, 1);
  assert.equal(
    checkStandingGrant({ homeDir, now }, { taskId: baseSpec.taskId, currentSpec: baseSpec, spentTotalUsd: 0.5 }).active,
    false
  );
});

test("Memory provenance keeps existing sourceSession/sourceKind and adds assertionKind + expiry filtering", async (t) => {
  const homeDir = makeTempHome(t);
  const memRoot = path.join(homeDir, ".equaxis", "personal", "memory");
  let fakeNowMs = Date.parse("2026-12-29T00:00:00.000Z");
  const port = createFileMemoryPort({
    cwd: homeDir,
    rootDir: memRoot,
    now: () => fakeNowMs
  });

  // 1) 通过 executeToolCommand 写入完整既有 provenance + 新扩展字段
  const createRes = port.executeToolCommand(
    {
      command: "create",
      path: "/memories/notes/pref-reply.md",
      file_text: "用户明确要求回复简洁，避免空洞套话。"
    },
    {
      provenance: {
        sourceSession: "sess-pa-01",
        sourceEntryId: "entry-42",
        sourceKind: "direct",
        promoted: true,
        assertionKind: "user_explicit",
        expiresAt: "2027-06-01T00:00:00.000Z",
        pinned: true
      }
    }
  );
  assert.equal(createRes.ok, true);
  const rawCreated = fs.readFileSync(path.join(memRoot, "notes", "pref-reply.md"), "utf8");
  const parsed = parseFrontmatter(rawCreated, "notes/pref-reply.md");
  assert.equal(parsed.sourceSession, "sess-pa-01");
  assert.equal(parsed.sourceEntryId, "entry-42");
  assert.equal(parsed.sourceKind, "direct");
  assert.equal(parsed.promoted, true);
  assert.equal(parsed.assertionKind, "user_explicit");
  assert.equal(parsed.pinned, true);
  assert.equal(parsed.expiresAt, "2027-06-01T00:00:00.000Z");
  // pinned 笔记即使过了 expiresAt 也不自动过期
  assert.equal(isMemoryExpired(parsed, Date.parse("2028-01-01T00:00:00.000Z")), false);

  // 2) 通过 remember 写入带过期时间的 model_inferred 临时猜测记忆
  const tempRes = await port.remember({
    name: "Temporary Travel Window",
    type: "user",
    content: "本周三可能出差上海，需要确认高铁票。",
    assertionKind: "model_inferred",
    expiresAt: "2026-12-30T00:00:00.000Z"
  });
  assert.equal(tempRes.ok, true);

  const beforeExp = await port.loadInjectedContext({ prompt: "出差高铁票", includeIndex: false });
  assert.equal(beforeExp.relevant.some((item) => item.name === "Temporary Travel Window"), true);

  // 推进时间超过 expiresAt 后，自动不再注入该过期推断记忆
  fakeNowMs = Date.parse("2026-12-31T00:00:00.000Z");
  const afterExp = await port.loadInjectedContext({ prompt: "出差高铁票", includeIndex: false });
  assert.equal(afterExp.relevant.some((item) => item.name === "Temporary Travel Window"), false);
});

test("PA tools are registered in policy, prompt-injection boundaries, and tool catalog", () => {
  const readTodo = classifyToolCall("personal_todo", { action: "list" }, {}, process.cwd());
  assert.equal(readTodo.risk, "low");
  const writeTodo = classifyToolCall("personal_todo", { action: "create", title: "x" }, {}, process.cwd());
  assert.equal(writeTodo.risk, "medium");
  assert.equal(classifyToolCall("reminder_manage", { action: "list" }, {}, process.cwd()).risk, "low");
  assert.equal(classifyToolCall("reminder_manage", { action: "create", title: "喝水" }, {}, process.cwd()).risk, "medium");
  assert.equal(classifyToolCall("inbox_query", { action: "list" }, {}, process.cwd()).risk, "low");

  // 关键 OWASP 边界：inbox_query 未来含外部摘要，必须保持接受 Indirect Prompt Injection 扫描！
  assert.equal(shouldScanToolOutput("inbox_query"), true);
  assert.equal(shouldScanToolOutput("personal_todo"), false);
  assert.equal(shouldScanToolOutput("reminder_manage"), false);

  const catalog = createToolCatalog();
  const reminderHits = catalog.search("帮我设一个喝水提醒闹钟");
  assert.equal(reminderHits.some((item) => item.name === "reminder_manage"), true);
  const inboxHits = catalog.search("查看今日早报收件箱");
  assert.equal(inboxHits.some((item) => item.name === "inbox_query"), true);
});
