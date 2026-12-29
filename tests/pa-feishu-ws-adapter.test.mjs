import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import {
  deletePersonalVaultSecret,
  getPersonalVaultSecret,
  listPersonalVaultSecrets,
  resolvePersonalVaultPath,
  setPersonalVaultSecret
} from "../src/personal/credential-vault.mjs";
import {
  createChannelBridge,
  createChannelPairChallenge
} from "../src/hub-daemon/channel-bridge.mjs";
import {
  createFeishuWsAdapter,
  decodeFeishuWsFrame,
  encodeFeishuWsFrame
} from "../src/channels/feishu-ws-adapter.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m32-feishu-"));
}

test("Personal Credential Vault encrypts secrets with AES-256-GCM, hides plaintext on disk, and rejects tampering", () => {
  const homeDir = makeTempHome();
  try {
    setPersonalVaultSecret("feishu.appSecret", "sec_super_secret_feishu_999", {
      metadata: { provider: "feishu" },
      homeDir
    });
    const rawDisk = fs.readFileSync(resolvePersonalVaultPath({ homeDir }), "utf8");
    assert.equal(rawDisk.includes("sec_super_secret_feishu_999"), false);

    const listed = listPersonalVaultSecrets({ homeDir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "feishu.appSecret");
    assert.equal(JSON.stringify(listed).includes("sec_super_secret_feishu_999"), false);

    assert.equal(getPersonalVaultSecret("feishu.appSecret", { homeDir }), "sec_super_secret_feishu_999");

    // Tamper ciphertext byte -> must fail decryption
    const parsed = JSON.parse(rawDisk);
    parsed.entries["feishu.appSecret"].sealed.tagB64 = Buffer.alloc(16, 7).toString("base64");
    fs.writeFileSync(resolvePersonalVaultPath({ homeDir }), JSON.stringify(parsed), "utf8");
    assert.throws(() => getPersonalVaultSecret("feishu.appSecret", { homeDir }));

    assert.equal(deletePersonalVaultSecret("feishu.appSecret", { homeDir }).deleted, true);
    assert.equal(getPersonalVaultSecret("feishu.appSecret", { homeDir }), null);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Feishu pbbp2 binary WS loopback: vault auth, pairing, audio transcription, event dedup, and CAS approval card refresh", async () => {
  const homeDir = makeTempHome();
  setPersonalVaultSecret("feishu.appSecret", "app_sec_loopback_123", { homeDir });

  const sentApiMessages = [];
  const patchedCards = [];
  const wsAcks = [];
  let activeWsClient = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const body = bodyStr ? JSON.parse(bodyStr) : {};

      if (req.method === "POST" && req.url === "/callback/ws/endpoint") {
        assert.equal(body.AppID, "cli_test_app");
        assert.equal(body.AppSecret, "app_sec_loopback_123");
        const addr = server.address();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: { URL: `ws://127.0.0.1:${addr.port}/ws`, ClientConfig: { PingInterval: 60 } }
          })
        );
        return;
      }

      if (req.method === "POST" && req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
        assert.equal(body.app_secret, "app_sec_loopback_123");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t_mock_token", expire: 7200 }));
        return;
      }

      if (req.method === "POST" && req.url?.startsWith("/open-apis/im/v1/messages?")) {
        assert.equal(req.headers.authorization, "Bearer t_mock_token");
        sentApiMessages.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_sent_${sentApiMessages.length}` } }));
        return;
      }

      if (req.method === "PATCH" && req.url?.startsWith("/open-apis/im/v1/messages/")) {
        patchedCards.push({ url: req.url, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (socket) => {
    activeWsClient = socket;
    socket.on("message", (raw) => {
      const decoded = decodeFeishuWsFrame(raw);
      if (decoded.method === 1) {
        wsAcks.push(decoded);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dispatchedPrompts = [];
  const resolvedApprovals = [];
  let bridge;

  const adapter = createFeishuWsAdapter({
    appId: "cli_test_app",
    homeDir,
    apiBaseUrl: baseUrl,
    transcribeAudio: async ({ fileKey }) => `语音转写(${fileKey}): 帮我记个买咖啡的待办`,
    onInboundMessage: (msg) => bridge.handleInboundMessage(msg),
    onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb)
  });

  bridge = createChannelBridge({
    adapters: [adapter],
    homeDir,
    onDispatchPrompt: async (req) => {
      dispatchedPrompts.push(req);
      return { text: `执行完成: ${req.text}` };
    },
    onResolveApproval: async (ev) => {
      resolvedApprovals.push(ev);
    }
  });

  function pushBinaryFeishuEvent(seqId, eventObj) {
    const frame = encodeFeishuWsFrame({
      seqId,
      logId: seqId + 100,
      service: 1,
      method: 1,
      headers: [{ key: "type", value: "event" }],
      payload: Buffer.from(JSON.stringify(eventObj), "utf8")
    });
    activeWsClient.send(frame);
  }

  async function waitFor(predicate, timeoutMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Timed out waiting for loopback condition");
  }

  try {
    await adapter.start();
    await waitFor(() => Boolean(activeWsClient));
    assert.equal(adapter.getStatus().status, "connected");

    // 1. Unauthorized sender -> silently dropped (0 replies, 0 dispatch)
    pushBinaryFeishuEvent(1, {
      header: { event_id: "ev_stranger", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_unknown" } },
        message: { message_id: "om_1", chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "偷看数据" }) }
      }
    });
    await waitFor(() => wsAcks.length >= 1);
    assert.equal(dispatchedPrompts.length, 0);
    assert.equal(sentApiMessages.length, 0);

    // 2. Pair owner via 6-digit code
    const challenge = createChannelPairChallenge({ channel: "feishu", homeDir });
    pushBinaryFeishuEvent(2, {
      header: { event_id: "ev_pair", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_master" } },
        message: { message_id: "om_2", chat_id: "oc_master", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: `/pair ${challenge.code}` }) }
      }
    });
    await waitFor(() => sentApiMessages.length >= 1);
    assert.equal(dispatchedPrompts.length, 0);

    // 3. Audio message with transcription + duplicate event_id redelivery dedup
    const audioEvent = {
      header: { event_id: "ev_audio_1", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_master" } },
        message: { message_id: "om_3", chat_id: "oc_master", chat_type: "p2p", message_type: "audio", content: JSON.stringify({ file_key: "fk_voice_1" }) }
      }
    };
    pushBinaryFeishuEvent(3, audioEvent);
    pushBinaryFeishuEvent(4, audioEvent); // duplicate event_id
    await waitFor(() => wsAcks.length >= 4 && sentApiMessages.length >= 2);
    assert.equal(dispatchedPrompts.length, 1);
    assert.match(dispatchedPrompts[0].text, /买咖啡/);
    assert.equal(dispatchedPrompts[0].attachments[0].kind, "audio");

    // 4. Broadcast interactive approval card & trigger callback via binary WS frame
    const card = await bridge.broadcastApprovalCard({
      approval: { id: "apr_fs_1", sessionId: "sess_fs", toolName: "mail_send", summary: "发送周报邮件" },
      channel: "feishu",
      chatId: "oc_master",
      allowedActorId: "ou_master"
    });
    const cardMsgId = `om_sent_${sentApiMessages.length}`;

    pushBinaryFeishuEvent(5, {
      header: { event_id: "ev_card_click_1", event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_master" },
        action: { value: { actionToken: card.approveToken } },
        context: { open_chat_id: "oc_master", open_message_id: cardMsgId }
      }
    });
    await waitFor(() => resolvedApprovals.length === 1 && patchedCards.length === 1);
    assert.equal(resolvedApprovals[0].decision, "approve");

    // Second click with sibling denyToken -> rejected by CAS, card refreshed as already_consumed
    pushBinaryFeishuEvent(6, {
      header: { event_id: "ev_card_click_2", event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_master" },
        action: { value: { actionToken: card.denyToken } },
        context: { open_chat_id: "oc_master", open_message_id: cardMsgId }
      }
    });
    await waitFor(() => patchedCards.length === 2);
    assert.equal(resolvedApprovals.length, 1);
  } finally {
    await adapter.stop();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
