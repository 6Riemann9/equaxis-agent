import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { runScheduledDigestTick } from "../src/personal/digest-runner.mjs";
import { createPersonalTodo } from "../src/personal/todo-store.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function hubFetch(baseUrl, token, method, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(token ? { "x-equaxis-token": token } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const json = await res.json();
  return { status: res.status, json };
}

test("M35-1 Hub Control Plane end-to-end: IM auto-start, pairing, prompt reply, approval card CAS, scheduled digest, and memoryVisibility", async (t) => {
  const tmpHome = makeTempDir(t, "eqx-m35-hub-home-");
  const stateDir = makeTempDir(t, "eqx-m35-hub-state-");

  // 预置 3 条真实个人记忆文件（私密条目 / 用户偏好 / 已过期条目）
  const memDir = path.join(tmpHome, ".equaxis", "personal", "memory");
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(
    path.join(memDir, "private-health.md"),
    "---\nid: mem-priv-1\ncategory: health\nscope: private\nprivate: true\ntitle: 体检记录\n---\n仅主节点可见的私密记录\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(memDir, "pref-style.md"),
    "---\nid: mem-pref-1\ncategory: preference\nassertionKind: user_explicit\ntitle: 回复偏好\n---\n默认用简体中文，简洁直接\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(memDir, "expired-note.md"),
    "---\nid: mem-exp-1\ncategory: preference\nassertionKind: user_explicit\nexpiresAt: 2020-01-01T00:00:00.000Z\ntitle: 过期偏好\n---\n已过期条目不应返回\n",
    "utf8"
  );

  await createPersonalTodo({ homeDir: tmpHome }, { title: "审阅 M35 贯通测试报告", priority: "high" });

  // 仿真可控后端工厂（在真实 Hub 控制面会话注册表中运行）
  const sentMessages = [];
  const cardUpdates = [];
  const resolvedApprovals = [];
  const promptCalls = [];
  let activeAdapterHooks = null;
  let backendEmit = null;
  const sessionBackendFactory = (ctx) => {
    const listeners = new Set();
    const emit = (ev) => {
      for (const fn of listeners) fn(ev);
    };
    backendEmit = emit;
    return {
      backendType: "stub-e2e",
      pid: process.pid,
      onEvent(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onExit() {
        return () => {};
      },
      async start() {},
      async prompt(input) {
        promptCalls.push({ sessionId: ctx.sessionId, permissionMode: ctx.permissionMode, ...input });
        emit({
          type: "message_end",
          sessionId: ctx.sessionId,
          message: { role: "assistant", content: [{ type: "text", text: `已收到并处理：${input.message}` }] }
        });
        emit({ type: "agent_end", sessionId: ctx.sessionId });
        return { ok: true };
      },
      async abort() {
        return { ok: true };
      },
      async setMode(mode) {
        ctx.permissionMode = mode;
        return { ok: true };
      },
      async setModel() {
        return { ok: true };
      },
      async setThinkingLevel() {
        return { ok: true };
      },
      async compact() {
        return { ok: true };
      },
      async resolveApproval(approvalId, decision) {
        resolvedApprovals.push({ approvalId, decision });
        return { ok: true };
      },
      async stop() {}
    };
  };

  const feishuAdapterFactory = (opts) => {
    activeAdapterHooks = opts;
    return {
      id: "feishu",
      async start() {
        opts.onStatusChange?.({ channel: "feishu", status: "connected" });
      },
      async stop() {
        opts.onStatusChange?.({ channel: "feishu", status: "stopped" });
      },
      async sendMessage(msg) {
        sentMessages.push(msg);
        return { ok: true, messageId: `om_msg_${sentMessages.length}` };
      },
      async updateCard(messageId, patch) {
        cardUpdates.push({ messageId, patch });
        return { ok: true };
      }
    };
  };

  const hub = createHubDaemonManager({
    stateDir,
    port: 0,
    personalHomeDir: tmpHome,
    enablePersonalLoops: true,
    sessionBackendFactory,
    channelAdapterFactories: { feishu: feishuAdapterFactory }
  });

  const started = await hub.startForeground({ handleSignals: false });
  t.after(async () => {
    await hub.stop();
  });

  const baseUrl = started.url;
  const token = fs.readFileSync(path.join(stateDir, "hub.token"), "utf8").trim();

  // 1) 未带 Token 访问 /personal/* 必须 401
  const unauth = await hubFetch(baseUrl, "", "GET", "/personal/channels/status");
  assert.equal(unauth.status, 401);

  // 2) 配置并热启动飞书渠道（凭据加密入 Vault，channels.json 与状态接口不回显明文）
  const cfgRes = await hubFetch(baseUrl, token, "POST", "/personal/channels/config", {
    channel: "feishu",
    enabled: true,
    config: { appId: "cli_test_app_123" },
    secrets: { appSecret: "super-secret-feishu-value-xyz" }
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.json.ok, true);
  assert.deepEqual(cfgRes.json.savedSecrets, ["appSecret"]);
  const feishuStatus = cfgRes.json.status.channels.find((c) => c.id === "feishu");
  assert.equal(feishuStatus.enabled, true);
  assert.equal(feishuStatus.status, "connected");
  assert.equal(feishuStatus.secretStatus.appSecret, true);
  assert.equal(JSON.stringify(cfgRes.json).includes("super-secret-feishu-value-xyz"), false);
  const channelsJsonRaw = fs.readFileSync(path.join(tmpHome, ".equaxis", "personal", "channels.json"), "utf8");
  assert.equal(channelsJsonRaw.includes("super-secret-feishu-value-xyz"), false);
  assert.ok(activeAdapterHooks, "feishu adapter should be started by Hub");

  // 3) 陌生人发消息应静默丢弃；生成 6 位配对码后绑定成功并能触发非 zen 会话回传答复
  const dropRes = await activeAdapterHooks.onInboundMessage({
    channel: "feishu",
    senderId: "ou_stranger",
    chatId: "oc_stranger",
    messageId: "om_0",
    text: "你好"
  });
  assert.equal(dropRes.action, "dropped_unauthorized");
  assert.equal(sentMessages.length, 0);

  const pairRes = await hubFetch(baseUrl, token, "POST", "/personal/channels/pair", { channel: "feishu" });
  assert.equal(pairRes.status, 200);
  const code = pairRes.json.challenge.code;
  assert.match(code, /^\d{6}$/);

  const bindRes = await activeAdapterHooks.onInboundMessage({
    channel: "feishu",
    senderId: "ou_owner_01",
    chatId: "oc_owner_dm",
    messageId: "om_1",
    text: `/pair ${code}`
  });
  assert.equal(bindRes.ok, true);
  assert.equal(bindRes.action, "paired");

  const promptRes = await activeAdapterHooks.onInboundMessage({
    channel: "feishu",
    senderId: "ou_owner_01",
    chatId: "oc_owner_dm",
    messageId: "om_2",
    text: "帮我查一下今天待办",
    permissionMode: "zen"
  });
  assert.equal(promptRes.ok, true);
  // 等待异步 reply deliver 完成
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(promptCalls.length, 1);
  assert.notEqual(promptCalls[0].permissionMode, "zen");
  assert.ok(sentMessages.some((m) => String(m.text).includes("已收到并处理：帮我查一下今天待办")));

  // 4) Hub 会话发出 approval_requested -> 自动签发 19B Opaque Token 卡片推送至已配对飞书 -> 点击回调 CAS 核销
  const sentBeforeApproval = sentMessages.length;
  backendEmit({
    type: "approval_requested",
    sessionId: promptCalls[0].sessionId,
    approval: {
      id: "apr-m35-001",
      toolName: "mail_send",
      summary: "确认发送测试邮件给 alice@example.com",
      risk: "high"
    }
  });
  await new Promise((r) => setTimeout(r, 40));
  const approvalCard = sentMessages.slice(sentBeforeApproval).find((m) => Array.isArray(m.buttons) && m.buttons.length === 2);
  assert.ok(approvalCard, "approval card must be broadcast to paired IM channel");
  const approveToken = approvalCard.buttons[0].actionToken;
  assert.ok(Buffer.byteLength(approveToken, "utf8") <= 32);

  const firstClick = await activeAdapterHooks.onApprovalCallback({
    channel: "feishu",
    actorId: "ou_owner_01",
    chatId: "oc_owner_dm",
    messageId: "om_card_1",
    token: approveToken
  });
  assert.equal(firstClick.ok, true);
  assert.equal(firstClick.decision, "approve");
  assert.equal(resolvedApprovals.length, 1);
  assert.equal(resolvedApprovals[0].approvalId, "apr-m35-001");
  assert.equal(resolvedApprovals[0].decision, "approve");
  assert.equal(cardUpdates.some((u) => u.patch.status === "resolved"), true);

  // 重复点击同一审批令牌必须被 CAS 拦截
  const secondClick = await activeAdapterHooks.onApprovalCallback({
    channel: "feishu",
    actorId: "ou_owner_01",
    chatId: "oc_owner_dm",
    messageId: "om_card_1",
    token: approveToken
  });
  assert.equal(secondClick.ok, false);
  assert.equal(secondClick.reason, "already_consumed");

  // 5) 定时早晚简报巡检：在时区窗口内仅触发一次，并支持 /personal/digest/run 推 IM
  const morningUtc = new Date("2026-12-29T08:32:00.000Z"); // default profile tz is local/UTC; test explicit UTC
  const tick1 = await runScheduledDigestTick({
    homeDir: tmpHome,
    now: morningUtc,
    deliver: false,
    windowMinutes: 1440 // 覆盖所有时区下命中 morning 窗口
  });
  assert.equal(tick1.ok, true);
  assert.ok(tick1.generated.length >= 1);
  const tick2 = await runScheduledDigestTick({
    homeDir: tmpHome,
    now: morningUtc,
    deliver: false,
    windowMinutes: 1440
  });
  assert.equal(tick2.generated.length, 0, "same-day digest must be deduplicated");

  const digestRun = await hubFetch(baseUrl, token, "POST", "/personal/digest/run", {
    kind: "evening",
    deliver: true
  });
  assert.equal(digestRun.status, 200);
  assert.equal(digestRun.json.ok, true);
  assert.equal(digestRun.json.imBroadcast.delivered, 1);

  // 6) 跨设备记忆可见度过滤：默认 executor(none)=0、preferences_only=1(不含私密/过期)、primary(full)=2(不含过期)
  const memNone = await hubFetch(baseUrl, token, "GET", "/personal/memory?nodeRole=executor");
  assert.equal(memNone.status, 200);
  assert.equal(memNone.json.memoryVisibility, "none");
  assert.equal(memNone.json.entries.length, 0);

  const memPref = await hubFetch(baseUrl, token, "GET", "/personal/memory?nodeRole=executor&memoryVisibility=preferences_only");
  assert.equal(memPref.status, 200);
  assert.deepEqual(memPref.json.entries.map((e) => e.id), ["mem-pref-1"]);

  const memFull = await hubFetch(baseUrl, token, "GET", "/personal/memory?nodeRole=primary");
  assert.equal(memFull.status, 200);
  assert.deepEqual(memFull.json.entries.map((e) => e.id).sort(), ["mem-pref-1", "mem-priv-1"]);
});
