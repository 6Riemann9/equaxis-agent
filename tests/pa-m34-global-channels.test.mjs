import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { CHANNEL_ADAPTER_IDS } from "#protocol/channel-gateway";
import { setPersonalVaultSecret } from "../src/personal/credential-vault.mjs";
import {
  createChannelBridge,
  createChannelPairChallenge
} from "../src/hub-daemon/channel-bridge.mjs";
import {
  SUPPORTED_CHANNEL_CATALOG,
  createLineMessagingAdapter,
  createQqBotAdapter,
  createSlackSocketAdapter,
  createWeChatBridgeAdapter,
  createWeComAdapter,
  createWhatsAppCloudAdapter,
  encryptWeComPayload,
  signWeChatBridgePayload,
  signWeComCallback
} from "../src/channels/index.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m34-im-"));
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for M34 channel loopback condition");
}

test("Channel catalog covers all 10 domestic & global IM adapters", () => {
  assert.equal(CHANNEL_ADAPTER_IDS.length, 10);
  assert.equal(SUPPORTED_CHANNEL_CATALOG.length, 10);
  for (const id of CHANNEL_ADAPTER_IDS) {
    assert.ok(SUPPORTED_CHANNEL_CATALOG.some((c) => c.id === id));
  }
});

test("WeCom AES-256-CBC + WeChat HMAC Bridge + WhatsApp Cloud + LINE Messaging verify signatures and execute CAS approvals", async () => {
  const homeDir = makeTempHome();
  const aesKey43 = crypto.randomBytes(32).toString("base64").replace(/=+$/, "");
  setPersonalVaultSecret("wecom.corpSecret", "wc_sec", { homeDir });
  setPersonalVaultSecret("wecom.callbackToken", "wc_tok", { homeDir });
  setPersonalVaultSecret("wecom.encodingAesKey", aesKey43, { homeDir });
  setPersonalVaultSecret("wechat.bridgeSecret", "wx_bridge_sec", { homeDir });
  setPersonalVaultSecret("whatsapp.accessToken", "wa_tok", { homeDir });
  setPersonalVaultSecret("whatsapp.appSecret", "wa_sec", { homeDir });
  setPersonalVaultSecret("line.channelAccessToken", "ln_tok", { homeDir });
  setPersonalVaultSecret("line.channelSecret", "ln_sec", { homeDir });

  const sentCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      sentCalls.push({ url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url?.includes("/cgi-bin/gettoken")) {
        res.end(JSON.stringify({ errcode: 0, access_token: "wc_access_1", expires_in: 7200 }));
      } else if (req.url?.includes("/cgi-bin/message/")) {
        res.end(JSON.stringify({ errcode: 0, msgid: "wc_msg_1" }));
      } else if (req.url?.includes("/messages")) {
        res.end(JSON.stringify({ messages: [{ id: "wa_msg_1" }] }));
      } else {
        res.end(JSON.stringify({ ok: true, messageId: "m_1" }));
      }
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const resolved = [];
  const prompts = [];
  let bridge;

  const wecom = createWeComAdapter({
    corpId: "ww_corp_1",
    agentId: 1000001,
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  const wechat = createWeChatBridgeAdapter({
    bridgeUrl: baseUrl,
    homeDir,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  const whatsapp = createWhatsAppCloudAdapter({
    phoneNumberId: "100200300",
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  const line = createLineMessagingAdapter({
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });

  bridge = createChannelBridge({
    adapters: [wecom, wechat, whatsapp, line],
    homeDir,
    onDispatchPrompt: async (req) => {
      prompts.push(req);
      return { text: `ACK:${req.channel}:${req.text}` };
    },
    onResolveApproval: async (ev) => resolved.push(ev)
  });

  try {
    // 1. WeCom AES-256-CBC callback + template card CAS approval
    const wcCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_wc_1", sessionId: "s_wc", toolName: "mail_send", summary: "发邮件" },
      channel: "wecom",
      chatId: "zhangsan",
      allowedActorId: "zhangsan"
    });
    const xmlEvent = `<xml><ToUserName><![CDATA[ww_corp_1]]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[${wcCard.approveToken}]]></EventKey><TaskId><![CDATA[task_wc_1]]></TaskId></xml>`;
    const encrypted = encryptWeComPayload(xmlEvent, { encodingAesKey: aesKey43, corpId: "ww_corp_1" });
    const sig = signWeComCallback("wc_tok", "1700000000", "nonce1", encrypted);
    const badSig = await wecom.handleWebhookCallback({
      query: { msg_signature: "0".repeat(40), timestamp: "1700000000", nonce: "nonce1" },
      rawBody: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`
    });
    assert.equal(badSig.status, 403);
    const okWc = await wecom.handleWebhookCallback({
      query: { msg_signature: sig, timestamp: "1700000000", nonce: "nonce1" },
      rawBody: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`
    });
    assert.equal(okWc.ok, true);
    assert.ok(resolved.some((r) => r.channel === "wecom" && r.approvalId === "apr_wc_1"));

    // 2. WeChat compliant bridge: HMAC + 6-digit pairing + prompt
    const wxPair = createChannelPairChallenge({ channel: "wechat", homeDir });
    const wxPairBody = JSON.stringify({ senderId: "wxid_owner", text: `/pair ${wxPair.code}`, messageId: "wx1" });
    const wxRes1 = await wechat.handleBridgeWebhook({
      rawBody: wxPairBody,
      signature: `sha256=${signWeChatBridgePayload("wx_bridge_sec", wxPairBody)}`
    });
    assert.equal(wxRes1.ok, true);
    const wxMsgBody = JSON.stringify({ senderId: "wxid_owner", text: "帮我查美团附近川菜", messageId: "wx2" });
    await wechat.handleBridgeWebhook({
      rawBody: wxMsgBody,
      signature: `sha256=${signWeChatBridgePayload("wx_bridge_sec", wxMsgBody)}`
    });
    assert.ok(prompts.some((p) => p.channel === "wechat" && p.text.includes("美团")));

    // 3. WhatsApp Cloud interactive button CAS approval
    const waCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_wa_1", sessionId: "s_wa", toolName: "bash", summary: "deploy" },
      channel: "whatsapp",
      chatId: "8613800138000",
      allowedActorId: "8613800138000"
    });
    const waBody = JSON.stringify({
      entry: [{ changes: [{ value: { messages: [{ id: "wamid.1", from: "8613800138000", type: "interactive", interactive: { button_reply: { id: waCard.denyToken } } }] } }] }]
    });
    const waSig = `sha256=${crypto.createHmac("sha256", "wa_sec").update(waBody, "utf8").digest("hex")}`;
    const waRes = await whatsapp.handleWebhook({ rawBody: waBody, signature256: waSig });
    assert.equal(waRes.ok, true);
    assert.ok(resolved.some((r) => r.channel === "whatsapp" && r.decision === "deny"));

    // 4. LINE Messaging postback CAS approval
    const lnCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_ln_1", sessionId: "s_ln", toolName: "mail_send", summary: "reply" },
      channel: "line",
      chatId: "U_line_user",
      allowedActorId: "U_line_user"
    });
    const lnBody = JSON.stringify({
      events: [{ type: "postback", webhookEventId: "ev_ln_1", source: { type: "user", userId: "U_line_user" }, postback: { data: lnCard.approveToken } }]
    });
    const lnSig = crypto.createHmac("sha256", "ln_sec").update(lnBody, "utf8").digest("base64");
    const lnRes = await line.handleWebhook({ rawBody: lnBody, lineSignature: lnSig });
    assert.equal(lnRes.ok, true);
    assert.ok(resolved.some((r) => r.channel === "line" && r.decision === "approve"));
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("QQ Official Bot WS & Slack Socket Mode WS loopback route messages and Block Kit/Interaction CAS approvals", async () => {
  const homeDir = makeTempHome();
  setPersonalVaultSecret("qqbot.clientSecret", "qq_sec_1", { homeDir });
  setPersonalVaultSecret("slack.appToken", "xapp-test-1", { homeDir });
  setPersonalVaultSecret("slack.botToken", "xoxb-test-1", { homeDir });

  let qqWs = null;
  let slackWs = null;
  let qqIdentified = false;
  const slackAcks = [];
  const apiHits = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      apiHits.push({ url: req.url, body });
      const port = server.address().port;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/app/getAppAccessToken") {
        res.end(JSON.stringify({ access_token: "qq_tok_1", expires_in: 7200 }));
      } else if (req.url === "/gateway") {
        res.end(JSON.stringify({ url: `ws://127.0.0.1:${port}/qq-ws` }));
      } else if (req.url === "/apps.connections.open") {
        res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/slack-ws` }));
      } else {
        res.end(JSON.stringify({ ok: true, id: "m_ok", ts: "1700000.001" }));
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url === "/qq-ws") {
        qqWs = ws;
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
        ws.on("message", (raw) => {
          const p = JSON.parse(raw.toString("utf8"));
          if (p.op === 2 && String(p.d?.token).includes("qq_tok_1")) {
            qqIdentified = true;
            ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: {} }));
          }
        });
      } else if (req.url === "/slack-ws") {
        slackWs = ws;
        ws.send(JSON.stringify({ type: "hello" }));
        ws.on("message", (raw) => slackAcks.push(JSON.parse(raw.toString("utf8"))));
      }
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const resolved = [];
  let bridge;

  const qq = createQqBotAdapter({
    appId: "1020001",
    homeDir,
    authBaseUrl: baseUrl,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  const slack = createSlackSocketAdapter({
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  bridge = createChannelBridge({
    adapters: [qq, slack],
    homeDir,
    onResolveApproval: async (ev) => resolved.push(ev)
  });

  try {
    await qq.start();
    await slack.start();
    await waitFor(() => Boolean(qqWs) && Boolean(slackWs) && qqIdentified);

    // QQ Official Bot interactive approval callback
    const qqCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_qq_1", sessionId: "s_qq", toolName: "mail_send", summary: "发邮件" },
      channel: "qqbot",
      chatId: "c2c:qq_user_1",
      allowedActorId: "qq_user_1"
    });
    qqWs.send(
      JSON.stringify({
        op: 0,
        s: 2,
        t: "INTERACTION_CREATE",
        d: { id: "qq_int_1", user_openid: "qq_user_1", data: { resolved: { button_data: qqCard.approveToken } } }
      })
    );
    await waitFor(
      () =>
        resolved.some((r) => r.channel === "qqbot" && r.approvalId === "apr_qq_1") &&
        apiHits.some((h) => h.url === "/interactions/qq_int_1")
    );

    // Slack Socket Mode interactive Block Kit approval callback
    const slCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_sl_1", sessionId: "s_sl", toolName: "bash", summary: "run deploy" },
      channel: "slack",
      chatId: "D_SLACK_1",
      allowedActorId: "U_SLACK_1"
    });
    slackWs.send(
      JSON.stringify({
        envelope_id: "env_sl_1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U_SLACK_1" },
          channel: { id: "D_SLACK_1" },
          message: { ts: "1700000.001" },
          actions: [{ value: slCard.denyToken }]
        }
      })
    );
    await waitFor(
      () =>
        resolved.some((r) => r.channel === "slack" && r.approvalId === "apr_sl_1" && r.decision === "deny") &&
        slackAcks.some((a) => a.envelope_id === "env_sl_1") &&
        apiHits.some((h) => h.url === "/chat.update")
    );
  } finally {
    await qq.stop();
    await slack.stop();
    await new Promise((r) => wss.close(r));
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
