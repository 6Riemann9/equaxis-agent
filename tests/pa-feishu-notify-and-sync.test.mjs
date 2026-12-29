import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  applyEncryptedOfflineOps,
  buildEncryptedPersonalSnapshot,
  buildFeishuCardPayload,
  buildPersonalSyncPayload,
  decryptPersonalEnvelope,
  encryptPersonalPayload,
  ensurePersonalHomeLayout,
  generatePersonalSyncKey,
  listInboxItems,
  listPersonalTodos,
  listReminders,
  sanitizeEquaxisDeepLink,
  sendFeishuWebhookNotification,
  signFeishuWebhook
} from "../src/personal/index.mjs";
import { notifyUser } from "../src/user-notifier.mjs";
import { resolveEquaxisHomeDir, resolvePersonalWorkspaceDir } from "#protocol/equaxis-paths";

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-pa-m31-2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("Feishu webhook notifier signs cards per official spec, blocks non-equaxis deep links and SSRF", async (t) => {
  assert.equal(sanitizeEquaxisDeepLink("equaxis://open?approval=apr-1"), "equaxis://open?approval=apr-1");
  assert.equal(sanitizeEquaxisDeepLink("https://evil.example/phish"), null);
  assert.equal(sanitizeEquaxisDeepLink("javascript:alert(1)"), null);

  const secret = "feishu-bot-secret-xyz";
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push(body);
      const expectedSig = signFeishuWebhook(secret, body.timestamp);
      if (body.sign !== expectedSig) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 19021, msg: "sign match fail" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, msg: "success" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const webhookUrl = `http://127.0.0.1:${port}/open-apis/bot/v2/hook/test`;

  // 默认不允许回环地址（SSRF 防护）
  const blockedSsrf = await sendFeishuWebhookNotification(
    { webhookUrl, secret, allowLoopback: false },
    { title: "SSRF test", body: "blocked" }
  );
  assert.equal(blockedSsrf.ok, false);

  // 通过 notifyUser 真实发送带 equaxis:// 深链的飞书审批提醒卡片
  const homeDir = makeTempHome(t);
  const equaxisHome = resolveEquaxisHomeDir(homeDir);
  const personalWs = resolvePersonalWorkspaceDir(homeDir);
  fs.mkdirSync(equaxisHome, { recursive: true });
  fs.mkdirSync(personalWs, { recursive: true });
  fs.writeFileSync(
    path.join(equaxisHome, "desktop-settings.json"),
    JSON.stringify({
      notifications: {
        enabled: true,
        channels: { feishuWebhookUrl: webhookUrl, feishuWebhookSecret: secret }
      }
    }),
    "utf8"
  );

  const res = await notifyUser(
    { projectRoot: personalWs, home: equaxisHome, allowLoopback: true },
    {
      title: "高危审批待确认",
      body: "主节点请求发送 QQ 邮件给王总，请打开 App 确认。",
      urgency: "critical",
      category: "approval",
      deepLink: "equaxis://open?approval=apr-99"
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.route, "feishu");
  assert.equal(received.length, 1);
  assert.equal(received[0].msg_type, "interactive");
  assert.equal(received[0].card.header.template, "red");
  assert.match(JSON.stringify(received[0].card.elements), /equaxis:\/\/open\?approval=apr-99/);

  // 非法深链绝不出现在卡片里
  const cardEvil = buildFeishuCardPayload({
    title: "测试",
    body: "内容",
    deepLink: "https://phishing.invalid/steal"
  });
  assert.equal(JSON.stringify(cardEvil).includes("phishing.invalid"), false);
});

test("PersonalSync AES-256-GCM excludes private memory files, detects tamper, and applies offline ops idempotently", async (t) => {
  const homeDir = makeTempHome(t);
  const layout = ensurePersonalHomeLayout({ homeDir });
  // 写入一份私人记忆原文，验证加密同步快照绝不打包个人记忆原文！
  const privateSecretNote = "PRIVATE_DIARY_MUST_NEVER_SYNC_TO_RELAY_987654";
  fs.mkdirSync(path.join(layout.memoryDir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(layout.memoryDir, "notes", "diary.md"), privateSecretNote, "utf8");

  const { keyB64, keyId } = generatePersonalSyncKey();
  const now = new Date("2026-12-29T04:00:00.000Z");

  const env1 = await buildEncryptedPersonalSnapshot({ homeDir, keyB64, keyId, now });
  assert.equal(env1.rev, 1);
  assert.equal(JSON.stringify(env1).includes(privateSecretNote), false);

  const plain1 = decryptPersonalEnvelope(env1, { keyB64 });
  assert.equal(JSON.stringify(plain1).includes(privateSecretNote), false);
  assert.equal("memories" in plain1, false);
  assert.equal("memory" in plain1, false);

  // 篡改 rev（AAD 绑定）或换错密钥必须立刻拒绝
  assert.throws(() => decryptPersonalEnvelope({ ...env1, rev: 99 }, { keyB64 }), /Unsupported state|unable to authenticate/i);
  const wrongKey = generatePersonalSyncKey().keyB64;
  assert.throws(() => decryptPersonalEnvelope(env1, { keyB64: wrongKey }), /Unsupported state|unable to authenticate/i);

  // 手机离线生成 3 条合法低风险操作 + 1 条违规高危审批
  const ops = [
    {
      opId: "mob-op-1",
      opType: "todo_create",
      envelope: encryptPersonalPayload({ title: "地铁上记的：周五续费域名", priority: "high" }, { keyB64, keyId, rev: 1, now }),
      createdAt: now.toISOString()
    },
    {
      opId: "mob-op-2",
      opType: "reminder_create",
      envelope: encryptPersonalPayload({ title: "下车买牛奶", schedule: "in 30m" }, { keyB64, keyId, rev: 1, now }),
      createdAt: now.toISOString()
    },
    {
      opId: "mob-op-3",
      opType: "personal_note",
      envelope: encryptPersonalPayload({ title: "分享文章", body: "https://example.com/article" }, { keyB64, keyId, rev: 1, now }),
      createdAt: now.toISOString()
    },
    {
      opId: "mob-op-bad",
      opType: "resolve_approval",
      envelope: encryptPersonalPayload({ approvalId: "apr-1", decision: "approve" }, { keyB64, keyId, rev: 1, now }),
      createdAt: now.toISOString()
    }
  ];

  const firstRun = await applyEncryptedOfflineOps({ homeDir, keyB64, now }, ops);
  assert.deepEqual(firstRun.appliedOpIds, ["mob-op-1", "mob-op-2", "mob-op-3"]);
  assert.deepEqual(firstRun.skippedOpIds, []);
  assert.equal(firstRun.rejected.length, 1);
  assert.equal(firstRun.rejected[0].error, "forbidden_high_risk_offline_op");

  // 重复回放同一批操作 -> 100% 幂等跳过，绝不双建待办或提醒
  const replayRun = await applyEncryptedOfflineOps({ homeDir, keyB64, now }, ops);
  assert.deepEqual(replayRun.appliedOpIds, []);
  assert.deepEqual(replayRun.skippedOpIds, ["mob-op-1", "mob-op-2", "mob-op-3"]);

  assert.equal(listPersonalTodos({ homeDir }).length, 1);
  assert.equal(listReminders({ homeDir }).length, 1);
  assert.equal(listInboxItems({ homeDir }).length, 1);

  // 回推 rev=2 快照，确认包含手机离线新增的全部低风险条目且仍不含私人记忆原文
  const env2 = await buildEncryptedPersonalSnapshot({ homeDir, keyB64, keyId, now });
  assert.equal(env2.rev, 2);
  const plain2 = decryptPersonalEnvelope(env2, { keyB64 });
  assert.equal(plain2.todos.length, 1);
  assert.equal(plain2.reminders.length, 1);
  assert.equal(plain2.inbox.length, 1);
  assert.equal(JSON.stringify(plain2).includes(privateSecretNote), false);
});
