import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendInboxItem, grantStandingAuthority } from "../../src/personal/index.mjs";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("DesktopRuntime Personal Home RPCs manage profile, todos, reminders, inbox, grants and authorize non-Git personal workspace", async (t) => {
  const tmpHome = createTempDir(t, "eqx-desktop-personal-home-");
  const defaultCwd = createTempDir(t, "eqx-desktop-personal-cwd-");
  const eqDir = path.join(tmpHome, ".equaxis");
  fs.mkdirSync(eqDir, { recursive: true });

  const runtime = new DesktopRuntime({
    repoRoot,
    defaultCwd,
    paHomeDir: tmpHome,
    piAgentHomeDir: path.join(eqDir, "agent"),
    settingsFile: path.join(eqDir, "desktop-settings.json"),
    uiStateFile: path.join(eqDir, "desktop-ui-state.json"),
    projectsFile: path.join(eqDir, "desktop-projects.json"),
    schedulesFile: path.join(eqDir, "desktop-schedules.json"),
    scheduleRunsFile: path.join(eqDir, "desktop-schedule-runs.json"),
    autoStartPaFleet: false,
    autoStartScheduleRunner: false,
    autoStartCompanionWorker: false
  });
  t.after(async () => {
    await runtime.dispose();
  });

  // 1) paPersonalSnapshot 初始化 Personal Home 并自动授权个人工作区
  const snap0 = await runtime.invokeRpc("paPersonalSnapshot", {});
  assert.equal(snap0.profile.nodeRole, "primary");
  assert.equal(snap0.profile.preferredChannels.im, "feishu");
  assert.equal(snap0.profile.preferredChannels.mail, "qq_mail");
  assert.equal(fs.existsSync(snap0.layout.workspaceDir), true);

  // 非 Git 个人工作区可以直接通过桌面工作区授权门禁并切换进入
  const switched = await runtime.switchWorkspace({ cwd: snap0.layout.workspaceDir });
  assert.equal(switched.ok, true);

  // 2) 更新个人档案
  const profRes = await runtime.invokeRpc("paPersonalProfileUpdate", {
    displayName: "主人",
    preferredAddress: "主人",
    timezone: "Asia/Shanghai"
  });
  assert.equal(profRes.profile.displayName, "主人");

  // 3) 跨会话个人待办 CRUD
  const createdTodo = await runtime.invokeRpc("paPersonalTodoAction", {
    action: "create",
    title: "审阅飞书机器人绑定文档",
    priority: "high"
  });
  assert.equal(createdTodo.ok, true);
  assert.equal(createdTodo.todo.title, "审阅飞书机器人绑定文档");

  await runtime.invokeRpc("paPersonalTodoAction", {
    action: "update",
    id: createdTodo.todo.id,
    lifecycle: "waiting_for_user",
    waitCondition: "等待确认飞书应用 AppID"
  });

  // 4) 独立提醒 CRUD + Snooze
  const createdRem = await runtime.invokeRpc("paPersonalReminderAction", {
    action: "create",
    title: "喝水休息",
    schedule: "in 20m"
  });
  assert.equal(createdRem.ok, true);
  const snoozedRem = await runtime.invokeRpc("paPersonalReminderAction", {
    action: "snooze",
    id: createdRem.reminder.id,
    delay: "in 15m"
  });
  assert.equal(snoozedRem.reminder.status, "snoozed");

  // 5) PA 收件箱标记已读 + Standing Grant 一键吊销
  await appendInboxItem({ homeDir: tmpHome }, { kind: "digest", title: "今日晨报", body: "3 条高优待办" });
  const grant = await grantStandingAuthority(
    { homeDir: tmpHome },
    {
      taskId: "sched-morning-feishu",
      scope: "scheduled_task",
      cwd: snap0.layout.workspaceDir,
      prompt: "整理今日晨报",
      allowedTools: ["personal_todo", "inbox_query"],
      dataSources: ["qq_mail:inbox"],
      maxRunBudgetUsd: 0.2,
      maxTotalBudgetUsd: 2.0,
      expiresAt: "2027-12-31T00:00:00.000Z"
    }
  );

  const snap1 = await runtime.invokeRpc("paPersonalSnapshot", {});
  assert.equal(snap1.todos.length, 1);
  assert.equal(snap1.todos[0].lifecycle, "waiting_for_user");
  assert.equal(snap1.reminders.length, 1);
  assert.equal(snap1.inbox.length, 1);
  assert.equal(snap1.inbox[0].read, false);
  assert.equal(snap1.standingGrants.length, 1);

  const inboxRes = await runtime.invokeRpc("paPersonalInboxAction", { action: "mark_read", all: true });
  assert.equal(inboxRes.updated, 1);

  const revokeRes = await runtime.invokeRpc("paPersonalGrantRevoke", { id: grant.id, reason: "test_revoke" });
  assert.equal(revokeRes.revoked, 1);

  const snap2 = await runtime.invokeRpc("paPersonalSnapshot", {});
  assert.equal(snap2.inbox[0].read, true);
  assert.equal(snap2.standingGrants.length, 0);
});
