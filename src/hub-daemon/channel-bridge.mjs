import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import {
  CHANNEL_PAIR_CODE_TTL_MS,
  enforceNonZenRemotePermissionMode,
  isSupportedChannelId,
  isValidChannelPairCode,
  normalizeInboundChannelMessage,
  normalizeOutboundChannelMessage,
  parseChannelPairCommand
} from "#protocol/channel-gateway";
import { atomicWriteText } from "./security-utils.mjs";
import {
  consumeOpaqueApprovalToken,
  issueOpaqueApprovalToken
} from "./opaque-approval-tokens.mjs";

export function resolveChannelBindingsPath({ homeDir } = {}) {
  return resolvePersonalDataPath("channel-bindings.json", { homeDir });
}

function readBindingsRaw(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, bindings: [], pendingChallenges: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      schemaVersion: 1,
      bindings: Array.isArray(parsed?.bindings) ? parsed.bindings : [],
      pendingChallenges: Array.isArray(parsed?.pendingChallenges) ? parsed.pendingChallenges : []
    };
  } catch {
    // catch-ok: corrupted channel bindings file fails closed to empty allowlist
    return { schemaVersion: 1, bindings: [], pendingChallenges: [] };
  }
}

function writeBindingsRaw(filePath, state, nowMs) {
  const validChallenges = (state.pendingChallenges ?? []).filter((c) => {
    const exp = Date.parse(c?.expiresAt ?? "");
    return Number.isFinite(exp) && exp > nowMs && !c?.consumedAt;
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteText(
    filePath,
    `${JSON.stringify({ schemaVersion: 1, bindings: state.bindings ?? [], pendingChallenges: validChallenges }, null, 2)}\n`,
    { mode: 0o600 }
  );
}

function bindingLease(filePath) {
  return `${filePath}.lock`;
}

function sha256Hex(raw) {
  return crypto.createHash("sha256").update(String(raw), "utf8").digest("hex");
}

/**
 * 为指定 IM 渠道生成 6 位一次性发送者配对码（桌面/CLI 生成，用户在 IM 发送 `/pair <code>` 完成白名单绑定）。
 */
export function createChannelPairChallenge({
  channel,
  ttlMs = CHANNEL_PAIR_CODE_TTL_MS,
  nowMs = Date.now(),
  homeDir,
  filePath
}) {
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  if (!isSupportedChannelId(cleanChannel)) {
    throw new Error(`Unsupported channel: ${cleanChannel}`);
  }
  const targetPath = filePath ? path.resolve(filePath) : resolveChannelBindingsPath({ homeDir });
  const code = String(crypto.randomInt(100000, 1000000));
  const challengeId = `cp_${crypto.randomBytes(6).toString("hex")}`;
  const expiresAt = new Date(nowMs + Math.max(30_000, Math.min(ttlMs, 3600 * 1000))).toISOString();

  withFileLeaseSync(bindingLease(targetPath), () => {
    const state = readBindingsRaw(targetPath);
    state.pendingChallenges.push({
      id: challengeId,
      channel: cleanChannel,
      codeHash: sha256Hex(code),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt,
      consumedAt: null
    });
    writeBindingsRaw(targetPath, state, nowMs);
  });

  return { id: challengeId, channel: cleanChannel, code, expiresAt };
}

/**
 * 核验 6 位配对码并将该发送者加入永久白名单。
 */
export function verifyAndBindChannelSender({
  channel,
  senderId,
  chatId,
  displayName = "",
  code,
  nowMs = Date.now(),
  homeDir,
  filePath
}) {
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  const cleanSenderId = String(senderId ?? "").trim();
  const cleanChatId = String(chatId ?? cleanSenderId).trim();
  if (!isSupportedChannelId(cleanChannel) || !cleanSenderId) {
    return { ok: false, reason: "invalid_sender" };
  }
  if (!isValidChannelPairCode(code)) {
    return { ok: false, reason: "invalid_code_format" };
  }
  const targetPath = filePath ? path.resolve(filePath) : resolveChannelBindingsPath({ homeDir });
  const codeHash = sha256Hex(String(code).trim());

  return withFileLeaseSync(bindingLease(targetPath), () => {
    const state = readBindingsRaw(targetPath);
    const challenge = state.pendingChallenges.find(
      (c) =>
        c &&
        c.channel === cleanChannel &&
        c.codeHash === codeHash &&
        !c.consumedAt &&
        Date.parse(c.expiresAt) > nowMs
    );
    if (!challenge) {
      return { ok: false, reason: "invalid_or_expired_code" };
    }
    challenge.consumedAt = new Date(nowMs).toISOString();

    const existingIdx = state.bindings.findIndex(
      (b) => b && b.channel === cleanChannel && b.senderId === cleanSenderId
    );
    const binding = {
      channel: cleanChannel,
      senderId: cleanSenderId,
      chatId: cleanChatId,
      displayName: String(displayName ?? "").trim().slice(0, 120),
      boundAt: new Date(nowMs).toISOString()
    };
    if (existingIdx >= 0) {
      state.bindings[existingIdx] = binding;
    } else {
      state.bindings.push(binding);
    }
    writeBindingsRaw(targetPath, state, nowMs);
    return { ok: true, binding };
  });
}

export function listChannelBindings({ homeDir, filePath } = {}) {
  const targetPath = filePath ? path.resolve(filePath) : resolveChannelBindingsPath({ homeDir });
  return readBindingsRaw(targetPath).bindings;
}

export function isSenderAuthorized({ channel, senderId, homeDir, filePath }) {
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  const cleanSenderId = String(senderId ?? "").trim();
  if (!cleanChannel || !cleanSenderId) return false;
  return listChannelBindings({ homeDir, filePath }).some(
    (b) => b && b.channel === cleanChannel && b.senderId === cleanSenderId
  );
}

export function revokeChannelBinding({ channel, senderId, nowMs = Date.now(), homeDir, filePath }) {
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  const cleanSenderId = String(senderId ?? "").trim();
  const targetPath = filePath ? path.resolve(filePath) : resolveChannelBindingsPath({ homeDir });
  return withFileLeaseSync(bindingLease(targetPath), () => {
    const state = readBindingsRaw(targetPath);
    const before = state.bindings.length;
    state.bindings = state.bindings.filter(
      (b) => !(b && b.channel === cleanChannel && b.senderId === cleanSenderId)
    );
    if (state.bindings.length !== before) {
      writeBindingsRaw(targetPath, state, nowMs);
    }
    return { removed: before - state.bindings.length };
  });
}

/**
 * 创建统一双向 IM 通道桥接器：
 * - 未授权发送者静默丢弃（仅写审计日志，不向陌生人回显存在性）；
 * - `/pair <6位码>` 走确定性绑定链，不经过 LLM；
 * - 审批卡片回调走 Opaque Action Token 原子 CAS 消费链，全程 0 LLM；
 * - 远程入站提示词强制降级禁止继承 `zen` / `bypass`。
 */
export function createChannelBridge({
  adapters = [],
  onDispatchPrompt,
  onResolveApproval,
  onAuditLog,
  homeDir,
  bindingsPath,
  tokensPath
} = {}) {
  const adapterMap = new Map();
  for (const adapter of adapters) {
    if (adapter && isSupportedChannelId(adapter.id)) {
      adapterMap.set(adapter.id, adapter);
    }
  }

  function audit(event, detail) {
    if (typeof onAuditLog === "function") {
      try {
        onAuditLog({ event, ...detail, at: new Date().toISOString() });
      } catch {
        // catch-ok: audit callback errors must never disrupt channel routing
      }
    }
  }

  async function handleInboundMessage(rawMsg) {
    const normalized = normalizeInboundChannelMessage(rawMsg);
    if (!normalized.ok) {
      audit("channel_inbound_invalid", { error: normalized.error });
      return { ok: false, action: "rejected", error: normalized.error };
    }
    const msg = normalized.value;
    const adapter = adapterMap.get(msg.channel);

    // 1. `/pair <6位码>` 确定性白名单绑定（不经 LLM）
    const pairCmd = parseChannelPairCommand(msg.text);
    if (pairCmd.isPairCommand) {
      if (!pairCmd.code) {
        return { ok: false, action: "pair_missing_code" };
      }
      const bound = verifyAndBindChannelSender({
        channel: msg.channel,
        senderId: msg.senderId,
        chatId: msg.chatId,
        displayName: msg.senderName,
        code: pairCmd.code,
        homeDir,
        filePath: bindingsPath
      });
      audit("channel_pair_attempt", {
        channel: msg.channel,
        senderId: msg.senderId,
        ok: bound.ok,
        reason: bound.reason ?? null
      });
      if (bound.ok && adapter && typeof adapter.sendMessage === "function") {
        await adapter.sendMessage({
          channel: msg.channel,
          chatId: msg.chatId,
          title: "Equaxis PA 绑定成功",
          text: "当前账号已加入本机主节点授权白名单，现在可以直接对话或处理审批。",
          replyToMessageId: msg.messageId
        });
      }
      return bound.ok
        ? { ok: true, action: "paired", binding: bound.binding }
        : { ok: false, action: "pair_rejected", reason: bound.reason };
    }

    // 2. 非白名单发送者静默丢弃（不自动回复防探测）
    if (!isSenderAuthorized({ channel: msg.channel, senderId: msg.senderId, homeDir, filePath: bindingsPath })) {
      audit("channel_unauthorized_drop", {
        channel: msg.channel,
        senderId: msg.senderId,
        chatId: msg.chatId
      });
      return { ok: false, action: "dropped_unauthorized" };
    }

    // 3. 远程提示词强制阻断 zen / bypass
    const permCheck = enforceNonZenRemotePermissionMode(rawMsg?.permissionMode);
    audit("channel_dispatch_prompt", {
      channel: msg.channel,
      senderId: msg.senderId,
      permissionMode: permCheck.mode,
      downgraded: permCheck.downgraded
    });

    if (typeof onDispatchPrompt !== "function") {
      return { ok: true, action: "dispatched", reply: null };
    }

    const result = await onDispatchPrompt({
      ...msg,
      permissionMode: permCheck.mode
    });
    const replyText = typeof result === "string" ? result : String(result?.text ?? "").trim();
    if (replyText && adapter && typeof adapter.sendMessage === "function") {
      const checkedOut = normalizeOutboundChannelMessage({
        channel: msg.channel,
        chatId: msg.chatId,
        text: replyText,
        replyToMessageId: msg.messageId
      });
      if (checkedOut.ok) {
        await adapter.sendMessage(checkedOut.value);
      }
    }
    return { ok: true, action: "dispatched", reply: replyText || null };
  }

  async function handleApprovalCallback({ channel, actorId, token, chatId = "", messageId = "", nowMs = Date.now() }) {
    const consumed = consumeOpaqueApprovalToken({
      token,
      actorId,
      channel,
      nowMs,
      homeDir,
      filePath: tokensPath
    });
    audit("channel_approval_callback", {
      channel,
      actorId,
      ok: consumed.ok,
      reason: consumed.reason ?? null,
      approvalId: consumed.approvalId ?? null,
      decision: consumed.decision ?? null
    });

    const adapter = adapterMap.get(String(channel ?? "").trim().toLowerCase());
    if (!consumed.ok) {
      if (
        consumed.reason === "already_consumed" &&
        messageId &&
        adapter &&
        typeof adapter.updateCard === "function"
      ) {
        await adapter.updateCard(messageId, {
          status: "already_consumed",
          approvalId: consumed.approvalId,
          consumedBy: consumed.consumedBy,
          consumedChannel: consumed.consumedChannel,
          consumedAt: consumed.consumedAt
        });
      }
      return consumed;
    }

    if (typeof onResolveApproval === "function") {
      await onResolveApproval({
        approvalId: consumed.approvalId,
        sessionId: consumed.sessionId,
        nodeId: consumed.nodeId,
        decision: consumed.decision,
        actorId: consumed.actorId,
        channel: consumed.channel
      });
    }

    if (messageId && adapter && typeof adapter.updateCard === "function") {
      await adapter.updateCard(messageId, {
        status: "resolved",
        approvalId: consumed.approvalId,
        decision: consumed.decision,
        consumedBy: consumed.actorId,
        consumedChannel: consumed.channel,
        consumedAt: consumed.consumedAt,
        chatId
      });
    }

    return consumed;
  }

  async function broadcastApprovalCard({
    approval,
    channel,
    chatId,
    allowedActorId,
    ttlMs,
    nowMs = Date.now()
  }) {
    const cleanChannel = String(channel ?? "").trim().toLowerCase();
    const adapter = adapterMap.get(cleanChannel);
    if (!adapter || typeof adapter.sendMessage !== "function") {
      throw new Error(`Channel adapter not registered: ${cleanChannel}`);
    }
    const approveTok = issueOpaqueApprovalToken({
      approvalId: approval.id,
      sessionId: approval.sessionId,
      nodeId: approval.nodeId ?? "primary",
      decision: "approve",
      allowedActorId,
      channel: cleanChannel,
      ttlMs,
      nowMs,
      homeDir,
      filePath: tokensPath
    });
    const denyTok = issueOpaqueApprovalToken({
      approvalId: approval.id,
      sessionId: approval.sessionId,
      nodeId: approval.nodeId ?? "primary",
      decision: "deny",
      allowedActorId,
      channel: cleanChannel,
      ttlMs,
      nowMs,
      homeDir,
      filePath: tokensPath
    });

    const outbound = normalizeOutboundChannelMessage({
      channel: cleanChannel,
      chatId,
      title: `待确认高危审批 · ${approval.toolName ?? "tool"}`,
      text: String(approval.summary ?? approval.reason ?? "请确认是否允许此操作执行"),
      deepLink: `equaxis://approval/${encodeURIComponent(approval.id)}`,
      buttons: [
        { label: "允许一次", style: "primary", actionToken: approveTok.token },
        { label: "拒绝", style: "danger", actionToken: denyTok.token }
      ]
    });
    if (!outbound.ok) {
      throw new Error(outbound.error);
    }
    const sent = await adapter.sendMessage(outbound.value);
    return {
      sent,
      approveToken: approveTok.token,
      denyToken: denyTok.token,
      expiresAt: approveTok.expiresAt
    };
  }

  return {
    registerAdapter(adapter) {
      if (adapter && isSupportedChannelId(adapter.id)) {
        adapterMap.set(adapter.id, adapter);
      }
    },
    getAdapter(channelId) {
      return adapterMap.get(String(channelId ?? "").trim().toLowerCase()) ?? null;
    },
    handleInboundMessage,
    handleApprovalCallback,
    broadcastApprovalCard
  };
}
