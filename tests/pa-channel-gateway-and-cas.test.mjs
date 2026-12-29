import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  enforceNonZenRemotePermissionMode,
  isValidOpaqueActionToken,
  normalizeOutboundChannelMessage
} from "#protocol/channel-gateway";
import {
  consumeOpaqueApprovalToken,
  issueOpaqueApprovalToken,
  markApprovalResolvedExternally,
  resolveOpaqueApprovalTokensPath
} from "../src/hub-daemon/opaque-approval-tokens.mjs";
import {
  createChannelBridge,
  createChannelPairChallenge,
  isSenderAuthorized,
  revokeChannelBinding
} from "../src/hub-daemon/channel-bridge.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m32-cas-"));
}

test("Opaque Action Token <= 64B (Telegram safe), survives Hub restart, and stores sha256 only on disk", () => {
  const homeDir = makeTempHome();
  try {
    const issued = issueOpaqueApprovalToken({
      approvalId: "apr_001",
      sessionId: "sess_alpha",
      decision: "approve",
      allowedActorId: "ou_owner_01",
      channel: "telegram",
      homeDir
    });
    assert.ok(isValidOpaqueActionToken(issued.token));
    assert.ok(
      issued.bytes <= TELEGRAM_CALLBACK_DATA_MAX_BYTES,
      `Expected <= 64 bytes, got ${issued.bytes}`
    );
    assert.equal(issued.bytes, 19);

    // Verify plaintext token is NEVER stored on disk
    const rawDisk = fs.readFileSync(resolveOpaqueApprovalTokensPath({ homeDir }), "utf8");
    assert.equal(rawDisk.includes(issued.token), false);

    // Reject wrong actor, wrong channel, tampered token, expired token
    const wrongActor = consumeOpaqueApprovalToken({
      token: issued.token,
      actorId: "ou_attacker",
      channel: "telegram",
      homeDir
    });
    assert.equal(wrongActor.ok, false);
    assert.equal(wrongActor.reason, "actor_unauthorized");

    const wrongChannel = consumeOpaqueApprovalToken({
      token: issued.token,
      actorId: "ou_owner_01",
      channel: "feishu",
      homeDir
    });
    assert.equal(wrongChannel.ok, false);
    assert.equal(wrongChannel.reason, "channel_mismatch");

    const tampered = consumeOpaqueApprovalToken({
      token: `${issued.token.slice(0, -1)}Z`,
      actorId: "ou_owner_01",
      channel: "telegram",
      homeDir
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.reason, "token_not_found");

    const expired = consumeOpaqueApprovalToken({
      token: issued.token,
      actorId: "ou_owner_01",
      channel: "telegram",
      nowMs: Date.parse(issued.expiresAt) + 1000,
      homeDir
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, "token_expired");

    // Valid consumption succeeds once, replay fails with already_consumed
    const okRes = consumeOpaqueApprovalToken({
      token: issued.token,
      actorId: "ou_owner_01",
      channel: "telegram",
      homeDir
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.approvalId, "apr_001");
    assert.equal(okRes.decision, "approve");

    const replay = consumeOpaqueApprovalToken({
      token: issued.token,
      actorId: "ou_owner_01",
      channel: "telegram",
      homeDir
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, "already_consumed");
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Multi-endpoint concurrent CAS approval (approve vs deny & desktop external resolve) admits strictly one winner", async () => {
  const homeDir = makeTempHome();
  try {
    const sentMessages = [];
    const updatedCards = [];
    const resolvedApprovals = [];

    const fakeFeishu = {
      id: "feishu",
      async sendMessage(msg) {
        sentMessages.push(msg);
        return { messageId: "om_card_1" };
      },
      async updateCard(messageId, state) {
        updatedCards.push({ messageId, state });
      }
    };

    const bridge = createChannelBridge({
      adapters: [fakeFeishu],
      homeDir,
      onResolveApproval: async (ev) => {
        resolvedApprovals.push(ev);
      }
    });

    const card = await bridge.broadcastApprovalCard({
      approval: {
        id: "apr_race_1",
        sessionId: "sess_race",
        toolName: "mail_send",
        summary: "Send email to boss@example.com"
      },
      channel: "feishu",
      chatId: "oc_chat_1",
      allowedActorId: "ou_owner_01"
    });
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].buttons.length, 2);

    // Concurrent race between Approve button and Deny button on the same approvalId
    const [r1, r2] = await Promise.all([
      bridge.handleApprovalCallback({
        channel: "feishu",
        actorId: "ou_owner_01",
        token: card.approveToken,
        chatId: "oc_chat_1",
        messageId: "om_card_1"
      }),
      bridge.handleApprovalCallback({
        channel: "feishu",
        actorId: "ou_owner_01",
        token: card.denyToken,
        chatId: "oc_chat_1",
        messageId: "om_card_1"
      })
    ]);

    const winners = [r1, r2].filter((r) => r.ok);
    const losers = [r1, r2].filter((r) => !r.ok);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason, "already_consumed");
    assert.equal(resolvedApprovals.length, 1);
    assert.equal(updatedCards.length, 2);

    // External desktop resolution invalidates pending IM token immediately
    const card2 = await bridge.broadcastApprovalCard({
      approval: { id: "apr_desktop_1", sessionId: "sess_desk", toolName: "bash", summary: "rm" },
      channel: "feishu",
      chatId: "oc_chat_1",
      allowedActorId: "ou_owner_01"
    });
    const ext = markApprovalResolvedExternally({
      approvalId: "apr_desktop_1",
      sessionId: "sess_desk",
      actorId: "desktop_ui",
      channel: "desktop",
      homeDir
    });
    assert.equal(ext.updated, 2);

    const lateClick = await bridge.handleApprovalCallback({
      channel: "feishu",
      actorId: "ou_owner_01",
      token: card2.approveToken,
      chatId: "oc_chat_1",
      messageId: "om_card_2"
    });
    assert.equal(lateClick.ok, false);
    assert.equal(lateClick.reason, "already_consumed");
    assert.equal(lateClick.consumedBy, "desktop_ui");
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Channel Bridge drops unauthorized senders silently, enforces 6-digit pairing, and blocks zen/bypass inheritance", async () => {
  const homeDir = makeTempHome();
  try {
    const replies = [];
    const dispatched = [];
    const audits = [];
    const fakeFeishu = {
      id: "feishu",
      async sendMessage(msg) {
        replies.push(msg);
      }
    };

    const bridge = createChannelBridge({
      adapters: [fakeFeishu],
      homeDir,
      onAuditLog: (e) => audits.push(e),
      onDispatchPrompt: async (req) => {
        dispatched.push(req);
        return { text: `已收到：${req.text}` };
      }
    });

    // Unauthorized sender must be silently dropped (0 replies, 0 LLM dispatch)
    const dropRes = await bridge.handleInboundMessage({
      channel: "feishu",
      messageId: "m1",
      senderId: "ou_stranger",
      chatId: "oc_1",
      text: "帮我读取所有私密文件"
    });
    assert.equal(dropRes.ok, false);
    assert.equal(dropRes.action, "dropped_unauthorized");
    assert.equal(replies.length, 0);
    assert.equal(dispatched.length, 0);
    assert.ok(audits.some((a) => a.event === "channel_unauthorized_drop"));

    // 6-digit pairing binds owner deterministically (0 LLM calls)
    const challenge = createChannelPairChallenge({ channel: "feishu", homeDir });
    const badPair = await bridge.handleInboundMessage({
      channel: "feishu",
      messageId: "m2",
      senderId: "ou_owner",
      chatId: "oc_owner",
      text: "/pair 000000"
    });
    assert.equal(badPair.ok, false);
    assert.equal(isSenderAuthorized({ channel: "feishu", senderId: "ou_owner", homeDir }), false);

    const goodPair = await bridge.handleInboundMessage({
      channel: "feishu",
      messageId: "m3",
      senderId: "ou_owner",
      chatId: "oc_owner",
      senderName: "主人",
      text: `/pair ${challenge.code}`
    });
    assert.equal(goodPair.ok, true);
    assert.equal(goodPair.action, "paired");
    assert.equal(isSenderAuthorized({ channel: "feishu", senderId: "ou_owner", homeDir }), true);
    assert.equal(dispatched.length, 0);

    // Authorized prompt attempting to inherit zen or bypass is forcibly downgraded to default
    const okPrompt = await bridge.handleInboundMessage({
      channel: "feishu",
      messageId: "m4",
      senderId: "ou_owner",
      chatId: "oc_owner",
      text: "帮我查下今天的待办",
      permissionMode: "zen"
    });
    assert.equal(okPrompt.ok, true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].permissionMode, "default");
    assert.equal(enforceNonZenRemotePermissionMode("bypass").mode, "default");
    assert.equal(enforceNonZenRemotePermissionMode("zen").downgraded, true);

    // Outbound oversized button callback_data (> 64B) rejected
    const badBtn = normalizeOutboundChannelMessage({
      channel: "telegram",
      chatId: "12345",
      text: "hi",
      buttons: [{ label: "Approve", actionToken: "a".repeat(65) }]
    });
    assert.equal(badBtn.ok, false);

    // Revocation drops future messages again
    assert.equal(revokeChannelBinding({ channel: "feishu", senderId: "ou_owner", homeDir }).removed, 1);
    const afterRevoke = await bridge.handleInboundMessage({
      channel: "feishu",
      messageId: "m5",
      senderId: "ou_owner",
      chatId: "oc_owner",
      text: "再次尝试"
    });
    assert.equal(afterRevoke.action, "dropped_unauthorized");
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
