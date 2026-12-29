import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { TELEGRAM_CALLBACK_DATA_MAX_BYTES } from "#protocol/channel-gateway";
import { setPersonalVaultSecret } from "../src/personal/credential-vault.mjs";
import {
  createChannelBridge,
  createChannelPairChallenge
} from "../src/hub-daemon/channel-bridge.mjs";
import {
  createDingTalkStreamAdapter,
  createDiscordGatewayAdapter,
  createTelegramAdapter
} from "../src/channels/index.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m33-im-"));
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for multi-IM loopback condition");
}

test("Telegram Bot API loopback enforces <=64B callback_data, 6-digit pairing, and atomic CAS callback", async () => {
  const homeDir = makeTempHome();
  setPersonalVaultSecret("telegram.botToken", "123456:tg_test_token", { homeDir });

  const pendingUpdates = [];
  const apiLog = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const method = req.url?.split("/").pop() ?? "";
      apiLog.push({ method, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (method === "getUpdates") {
        const batch = pendingUpdates.splice(0, pendingUpdates.length);
        res.end(JSON.stringify({ ok: true, result: batch }));
      } else if (method === "sendMessage") {
        res.end(JSON.stringify({ ok: true, result: { message_id: 900 + apiLog.length } }));
      } else {
        res.end(JSON.stringify({ ok: true, result: true }));
      }
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const resolved = [];
  let bridge;

  const tg = createTelegramAdapter({
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  bridge = createChannelBridge({
    adapters: [tg],
    homeDir,
    onDispatchPrompt: async (req) => ({ text: `TG回复:${req.text}` }),
    onResolveApproval: async (ev) => resolved.push(ev)
  });

  try {
    const challenge = createChannelPairChallenge({ channel: "telegram", homeDir });
    pendingUpdates.push(
      { update_id: 1, message: { message_id: 10, from: { id: 777 }, chat: { id: 777, type: "private" }, text: `/pair ${challenge.code}` } },
      { update_id: 2, message: { message_id: 11, from: { id: 777 }, chat: { id: 777, type: "private" }, text: "查一下天气" } }
    );
    await tg.pollOnce();
    assert.ok(apiLog.some((e) => e.method === "sendMessage" && String(e.body.text).includes("TG回复:查一下天气")));

    const card = await bridge.broadcastApprovalCard({
      approval: { id: "apr_tg_1", sessionId: "sess_tg", toolName: "mail_send", summary: "发邮件" },
      channel: "telegram",
      chatId: "777",
      allowedActorId: "777"
    });
    const sentCard = apiLog.filter((e) => e.method === "sendMessage").at(-1);
    const buttons = sentCard.body.reply_markup.inline_keyboard[0];
    assert.equal(buttons.length, 2);
    for (const btn of buttons) {
      assert.ok(Buffer.byteLength(btn.callback_data, "utf8") <= TELEGRAM_CALLBACK_DATA_MAX_BYTES);
    }

    pendingUpdates.push({
      update_id: 3,
      callback_query: {
        id: "cq_1",
        from: { id: 777 },
        data: card.approveToken,
        message: { message_id: 905, chat: { id: 777 } }
      }
    });
    await tg.pollOnce();
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].decision, "approve");
    assert.ok(apiLog.some((e) => e.method === "answerCallbackQuery"));
    assert.ok(apiLog.some((e) => e.method === "editMessageText"));
  } finally {
    await tg.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("DingTalk Stream & Discord Gateway v10 loopback adapters route inbound messages and CAS approval callbacks", async () => {
  const homeDir = makeTempHome();
  setPersonalVaultSecret("dingtalk.clientSecret", "dt_sec_1", { homeDir });
  setPersonalVaultSecret("discord.botToken", "dc_tok_1", { homeDir });

  const httpCalls = [];
  let dtSocket = null;
  let dcSocket = null;
  const dtAcks = [];
  let dcIdentified = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      httpCalls.push({ method: req.method, url: req.url, body });
      const port = server.address().port;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/v1.0/gateway/connections/open") {
        res.end(JSON.stringify({ endpoint: `ws://127.0.0.1:${port}/dt-ws`, ticket: "tk_1" }));
      } else if (req.url === "/gateway/bot") {
        res.end(JSON.stringify({ url: `ws://127.0.0.1:${port}/dc-ws` }));
      } else {
        res.end(JSON.stringify({ ok: true, id: "msg_1", processQueryKey: "dt_msg_1" }));
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.startsWith("/dt-ws")) {
        dtSocket = ws;
        ws.on("message", (raw) => dtAcks.push(JSON.parse(raw.toString("utf8"))));
      } else if (req.url?.startsWith("/dc-ws")) {
        dcSocket = ws;
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
        ws.on("message", (raw) => {
          const pkt = JSON.parse(raw.toString("utf8"));
          if (pkt.op === 2 && pkt.d?.token === "dc_tok_1") {
            dcIdentified = true;
            ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: {} }));
          }
        });
      }
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const resolved = [];
  let bridge;

  const dt = createDingTalkStreamAdapter({
    clientId: "dt_app_1",
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  const dc = createDiscordGatewayAdapter({
    homeDir,
    apiBaseUrl: baseUrl,
    onInboundMessage: (m) => bridge.handleInboundMessage(m),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });
  bridge = createChannelBridge({
    adapters: [dt, dc],
    homeDir,
    onResolveApproval: async (ev) => resolved.push(ev)
  });

  try {
    await dt.start();
    await dc.start();
    await waitFor(() => Boolean(dtSocket) && Boolean(dcSocket) && dcIdentified);

    // DingTalk Stream approval card + callback
    const dtCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_dt_1", sessionId: "sess_dt", toolName: "bash", summary: "run build" },
      channel: "dingtalk",
      chatId: "cid_dt",
      allowedActorId: "staff_01"
    });
    dtSocket.send(
      JSON.stringify({
        type: "CALLBACK",
        headers: { messageId: "dt_h_1", topic: "/v1.0/card/instances/callback" },
        data: JSON.stringify({
          userId: "staff_01",
          conversationId: "cid_dt",
          outTrackId: "card_dt_1",
          actionToken: dtCard.approveToken
        })
      })
    );
    await waitFor(
      () =>
        resolved.some((r) => r.channel === "dingtalk" && r.approvalId === "apr_dt_1") &&
        dtAcks.some((a) => a.headers?.messageId === "dt_h_1")
    );

    // Discord Gateway v10 approval card + INTERACTION_CREATE callback
    const dcCard = await bridge.broadcastApprovalCard({
      approval: { id: "apr_dc_1", sessionId: "sess_dc", toolName: "mail_send", summary: "send report" },
      channel: "discord",
      chatId: "chan_99",
      allowedActorId: "user_99"
    });
    dcSocket.send(
      JSON.stringify({
        op: 0,
        s: 2,
        t: "INTERACTION_CREATE",
        d: {
          id: "inter_1",
          token: "inter_tok_1",
          type: 3,
          channel_id: "chan_99",
          user: { id: "user_99" },
          message: { id: "msg_1" },
          data: { custom_id: dcCard.denyToken }
        }
      })
    );
    await waitFor(
      () =>
        resolved.some((r) => r.channel === "discord" && r.approvalId === "apr_dc_1" && r.decision === "deny") &&
        httpCalls.some((c) => c.url?.includes("/interactions/inter_1/inter_tok_1/callback"))
    );
  } finally {
    await dt.stop();
    await dc.stop();
    await new Promise((r) => wss.close(r));
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
