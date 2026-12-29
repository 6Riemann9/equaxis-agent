import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolvePersonalHomeDir,
  resolvePersonalWorkspaceDir,
  resolvePersonalDataPath,
  isPersonalWorkspace,
  ensureGitInfoExcludeRules
} from "#protocol/equaxis-paths";
import {
  parseOneShotAtMs,
  parseRelativeDelayMs,
  isOneShotSchedule,
  normalizeOneShotSchedule,
  isValidScheduleExpression,
  validateScheduleExpression,
  isScheduleDue,
  computeNextRunAt
} from "#protocol/schedule-spec";
import {
  PA_NODE_ROLES,
  PA_MEMORY_VISIBILITY_MODES,
  PA_DELIVERY_MODES,
  PERSONAL_TODO_LIFECYCLES,
  REMINDER_STATUSES,
  MEMORY_ASSERTION_KINDS,
  SCHEDULE_LANES,
  createDefaultPersonalProfile,
  normalizePersonalProfile,
  computeStandingGrantFingerprint,
  validateStandingGrantSpec,
  evaluateStandingGrantStatus
} from "#protocol/personal-space";

test("Personal Home path helpers resolve inside ~/.equaxis/personal and reject traversal", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-personal-paths-"));
  try {
    const personalHome = resolvePersonalHomeDir(tmpHome);
    const personalWs = resolvePersonalWorkspaceDir(tmpHome);
    assert.equal(personalHome, path.join(tmpHome, ".equaxis", "personal"));
    assert.equal(personalWs, path.join(tmpHome, ".equaxis", "personal", "workspace"));

    const todosFile = resolvePersonalDataPath("todos.json", { homeDir: tmpHome });
    assert.equal(todosFile, path.join(personalHome, "todos.json"));

    assert.throws(() => resolvePersonalDataPath("../agent/auth.json", { homeDir: tmpHome }), /traversal|escapes/i);
    assert.throws(() => resolvePersonalDataPath("..\\..\\outside.txt", { homeDir: tmpHome }), /traversal|escapes/i);

    assert.equal(isPersonalWorkspace(personalHome, { homeDir: tmpHome }), true);
    assert.equal(isPersonalWorkspace(personalWs, { homeDir: tmpHome }), true);
    assert.equal(isPersonalWorkspace(path.join(personalWs, "notes", "a.md"), { homeDir: tmpHome }), true);
    assert.equal(isPersonalWorkspace(path.join(tmpHome, ".equaxis", "projects", "foo"), { homeDir: tmpHome }), false);
    if (process.platform === "win32") {
      assert.equal(isPersonalWorkspace(personalWs.toUpperCase(), { homeDir: tmpHome, platform: "win32" }), true);
    }

    fs.mkdirSync(personalWs, { recursive: true });
    const gitExcludeRes = ensureGitInfoExcludeRules(personalWs, { homeDir: tmpHome });
    assert.equal(gitExcludeRes.updated, false);
    assert.equal(gitExcludeRes.reason, "internal-equaxis-storage");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("schedule-spec supports one-shot at/in expressions while rejecting invalid calendar dates and drift", () => {
  // 合法带时区绝对时间
  const ms = parseOneShotAtMs("at 2026-12-29T15:00:00+08:00");
  assert.equal(ms, Date.parse("2026-12-29T07:00:00.000Z"));
  assert.equal(isOneShotSchedule("at 2026-12-29T15:00:00+08:00"), true);

  // 拒绝无时区、溢出日期（2 月 30 日）、非法时区偏移
  assert.equal(parseOneShotAtMs("at 2026-12-29T15:00:00"), null);
  assert.equal(parseOneShotAtMs("at 2026-02-30T10:00:00Z"), null);
  assert.equal(parseOneShotAtMs("at 2026-12-29T15:00:00+15:00"), null);
  assert.equal(parseOneShotAtMs("at 2026-12-29T25:00:00Z"), null);
  // 闰年 2028-02-29 合法，平年 2026-02-29 非法
  assert.notEqual(parseOneShotAtMs("at 2028-02-29T08:00:00Z"), null);
  assert.equal(parseOneShotAtMs("at 2026-02-29T08:00:00Z"), null);

  // 相对延迟解析与边界限制
  assert.equal(parseRelativeDelayMs("in 10m"), 600_000);
  assert.equal(parseRelativeDelayMs("in 2h"), 7_200_000);
  assert.equal(parseRelativeDelayMs("in 3d"), 3 * 86_400_000);
  assert.equal(parseRelativeDelayMs("in 0m"), null);
  assert.equal(parseRelativeDelayMs("in 400d"), null);

  const baseNow = new Date("2026-12-29T02:00:00.000Z");
  const normalized = normalizeOneShotSchedule("in 15m", baseNow);
  assert.equal(normalized, "at 2026-12-29T02:15:00.000Z");
  assert.equal(isValidScheduleExpression(normalized), true);
  assert.equal(validateScheduleExpression("in 15m", { allowOneShot: false }).ok, false);
  assert.equal(validateScheduleExpression("0 9 * * 1-5", { allowOneShot: false }).ok, true);

  // 一次性到期检查：未归一化 in 表达式绝不直接判到期，防止漂移；已运行过绝不重复触发
  assert.equal(isScheduleDue("in 15m", new Date("2026-12-29T03:00:00.000Z")), false);
  assert.equal(isScheduleDue(normalized, new Date("2026-12-29T02:14:59.000Z")), false);
  assert.equal(isScheduleDue(normalized, new Date("2026-12-29T02:15:00.000Z")), true);
  assert.equal(
    isScheduleDue(normalized, new Date("2026-12-29T02:20:00.000Z"), "2026-12-29T02:15:01.000Z"),
    false
  );
  assert.equal(computeNextRunAt(normalized, baseNow), "2026-12-29T02:15:00.000Z");
  assert.equal(computeNextRunAt(normalized, baseNow, "2026-12-29T02:15:01.000Z"), null);
});

test("personal-space protocol normalizes malformed profiles and enforces executor privacy defaults", () => {
  assert.deepEqual(PA_NODE_ROLES, ["primary", "executor"]);
  assert.deepEqual(PA_MEMORY_VISIBILITY_MODES, ["none", "preferences_only", "full"]);
  assert.deepEqual(PA_DELIVERY_MODES, ["interrupt_now", "digest_later", "silent_log"]);
  assert.deepEqual(PERSONAL_TODO_LIFECYCLES, [
    "open",
    "waiting_for_user",
    "waiting_for_condition",
    "done",
    "cancelled"
  ]);
  assert.deepEqual(REMINDER_STATUSES, ["pending", "fired", "snoozed", "acked", "cancelled"]);
  assert.deepEqual(MEMORY_ASSERTION_KINDS, ["user_explicit", "model_inferred"]);
  assert.deepEqual(SCHEDULE_LANES, ["reminder", "watcher", "agent_task"]);

  const def = createDefaultPersonalProfile();
  assert.equal(def.nodeRole, "primary");
  assert.equal(def.memoryVisibility, "full");
  assert.equal(def.preferredChannels.im, "feishu");
  assert.equal(def.preferredChannels.mail, "qq_mail");

  // 执行节点默认不暴露私人记忆，畸形时段安全回退
  const execProfile = normalizePersonalProfile({
    nodeRole: "executor",
    memoryVisibility: "invalid_mode",
    quietHours: { enabled: true, start: "99:99", end: "bad" },
    digestSchedule: { morning: "08:00", evening: "25:00" }
  });
  assert.equal(execProfile.nodeRole, "executor");
  assert.equal(execProfile.memoryVisibility, "none");
  assert.equal(execProfile.quietHours.start, "23:00");
  assert.equal(execProfile.quietHours.end, "07:30");
  assert.equal(execProfile.digestSchedule.morning, "08:00");
  assert.equal(execProfile.digestSchedule.evening, "21:30");
});

test("Standing Grant fingerprint invalidates on prompt/tool/source mutation, expiry, budget or revocation", () => {
  const baseSpec = {
    taskId: "sched-morning-digest",
    scope: "scheduled_task",
    cwd: "C:\\Users\\demo\\.equaxis\\personal\\workspace",
    prompt: "生成今日晨报摘要",
    allowedTools: ["personal_todo", "inbox_query"],
    dataSources: ["qq_mail:inbox"]
  };
  const fp = computeStandingGrantFingerprint(baseSpec);
  // 工具顺序变化不影响指纹
  assert.equal(
    computeStandingGrantFingerprint({ ...baseSpec, allowedTools: ["inbox_query", "personal_todo"] }),
    fp
  );
  // 任意实质修改均导致指纹变化
  assert.notEqual(computeStandingGrantFingerprint({ ...baseSpec, prompt: "生成晨报并转发全部邮件" }), fp);
  assert.notEqual(
    computeStandingGrantFingerprint({ ...baseSpec, allowedTools: ["personal_todo", "inbox_query", "bash"] }),
    fp
  );
  assert.notEqual(
    computeStandingGrantFingerprint({ ...baseSpec, dataSources: ["qq_mail:inbox", "local:/etc"] }),
    fp
  );

  // 拒绝通配符 *
  const badWildcard = validateStandingGrantSpec({
    taskId: baseSpec.taskId,
    allowedTools: ["*"],
    maxRunBudgetUsd: 0.2,
    maxTotalBudgetUsd: 5,
    expiresAt: "2027-01-31T00:00:00.000Z",
    fingerprint: fp
  });
  assert.equal(badWildcard.ok, false);

  const valid = validateStandingGrantSpec({
    taskId: baseSpec.taskId,
    scope: "scheduled_task",
    allowedTools: baseSpec.allowedTools,
    dataSources: baseSpec.dataSources,
    maxRunBudgetUsd: 0.2,
    maxTotalBudgetUsd: 2.0,
    expiresAt: "2027-01-31T00:00:00.000Z",
    fingerprint: fp
  });
  assert.equal(valid.ok, true);

  const now = new Date("2026-12-29T08:00:00.000Z");
  assert.deepEqual(
    evaluateStandingGrantStatus(valid.value, { expectedFingerprint: fp, spentTotalUsd: 0.4, now }),
    { active: true, reason: "active" }
  );
  assert.deepEqual(
    evaluateStandingGrantStatus(valid.value, { expectedFingerprint: "0".repeat(64), spentTotalUsd: 0.4, now }),
    { active: false, reason: "fingerprint_mismatch" }
  );
  assert.deepEqual(
    evaluateStandingGrantStatus(valid.value, { expectedFingerprint: fp, spentTotalUsd: 2.0, now }),
    { active: false, reason: "budget_exhausted" }
  );
  assert.deepEqual(
    evaluateStandingGrantStatus(valid.value, {
      expectedFingerprint: fp,
      spentTotalUsd: 0.1,
      now: new Date("2027-02-01T00:00:00.000Z")
    }),
    { active: false, reason: "expired" }
  );
  assert.deepEqual(
    evaluateStandingGrantStatus({ ...valid.value, revokedAt: "2026-12-29T07:00:00.000Z" }, {
      expectedFingerprint: fp,
      spentTotalUsd: 0,
      now
    }),
    { active: false, reason: "revoked" }
  );
});
