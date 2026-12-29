import crypto from "node:crypto";
import { isValidOpaqueActionToken } from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

export function signWeChatBridgePayload(secret, rawBody) {
  return crypto.createHmac("sha256", String(secret ?? "")).update(String(rawBody ?? ""), "utf8").digest("hex");
}

function verifyWeChatBridgeSignature(secret, rawBody, signature) {
  if (!secret || !signature) return false;
  const expected = signWeChatBridgePayload(secret, rawBody);
  const a = Buffer.from(String(signature).replace(/^sha256=/i, "").trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * 合规微信桥接适配器（兼容微信客服 / 官方公众号 / 自托管 iLink · OpenClaw-China 本地桥接网关）：
 * - 拒绝内置非官方 Hook 协议以防微信账号风控；
 * - 所有入站事件强校验 HMAC-SHA256 签名，并经由 Channel Bridge 6 位码发送者白名单与 Opaque CAS 审批保护。
 */
export function createWeChatBridgeAdapter({
  bridgeUrl,
  bridgeSecret,
  secretVaultName = "wechat.bridgeSecret",
  homeDir,
  fetchImpl = fetch,
  onInboundMessage,
  onApprovalCallback
} = {}) {
  const cleanUrl = String(bridgeUrl ?? "").trim().replace(/\/+$/, "");

  function resolveSecret() {
    if (typeof bridgeSecret === "string" && bridgeSecret.trim()) return bridgeSecret.trim();
    const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
    if (!fromVault) throw new Error(`WeChat bridge secret missing (vault key: ${secretVaultName})`);
    return fromVault;
  }

  async function handleBridgeWebhook({ rawBody, signature }) {
    const secret = resolveSecret();
    const bodyStr = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody ?? {});
    if (!verifyWeChatBridgeSignature(secret, bodyStr, signature)) {
      return { ok: false, status: 403, error: "invalid_signature" };
    }
    const payload = JSON.parse(bodyStr);
    if (payload.kind === "approval_action" && payload.actionToken) {
      const verdict =
        typeof onApprovalCallback === "function"
          ? await onApprovalCallback({
              channel: "wechat",
              actorId: String(payload.senderId ?? ""),
              token: String(payload.actionToken),
              chatId: String(payload.chatId ?? payload.senderId ?? ""),
              messageId: String(payload.messageId ?? "")
            })
          : { ok: true };
      return { ok: true, status: 200, result: verdict };
    }
    if (typeof onInboundMessage === "function") {
      const result = await onInboundMessage({
        channel: "wechat",
        messageId: String(payload.messageId ?? ""),
        senderId: String(payload.senderId ?? ""),
        senderName: String(payload.senderName ?? ""),
        chatId: String(payload.chatId ?? payload.senderId ?? ""),
        chatType: payload.chatType === "group" ? "group" : "p2p",
        text: String(payload.text ?? ""),
        attachments: Array.isArray(payload.attachments) ? payload.attachments : []
      });
      return { ok: true, status: 200, result };
    }
    return { ok: true, status: 200 };
  }

  async function sendMessage(outbound) {
    if (!cleanUrl) throw new Error("WeChat bridgeUrl is required");
    const secret = resolveSecret();
    const buttons = (outbound.buttons ?? []).map((b) => {
      if (!isValidOpaqueActionToken(b.actionToken)) {
        throw new Error("Invalid WeChat bridge button actionToken");
      }
      return { label: b.label, style: b.style, actionToken: b.actionToken };
    });
    const bodyStr = JSON.stringify({
      chatId: outbound.chatId,
      title: redactSecretText(outbound.title ?? "", { mode: "full" }),
      text: redactSecretText(String(outbound.text ?? ""), { mode: "full" }),
      buttons,
      ...(outbound.deepLink ? { deepLink: outbound.deepLink } : {})
    });
    const sig = signWeChatBridgePayload(secret, bodyStr);
    const res = await fetchImpl(`${cleanUrl}/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Equaxis-Bridge-Signature": `sha256=${sig}`
      },
      body: bodyStr
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`WeChat bridge send failed (${res.status})`);
    return { ok: true, messageId: String(data?.messageId ?? "") };
  }

  async function updateCard(messageId, state) {
    if (!cleanUrl || !messageId) return { ok: false };
    const secret = resolveSecret();
    const bodyStr = JSON.stringify({ messageId, state });
    const res = await fetchImpl(`${cleanUrl}/update`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Equaxis-Bridge-Signature": `sha256=${signWeChatBridgePayload(secret, bodyStr)}`
      },
      body: bodyStr
    });
    return { ok: res.ok };
  }

  return {
    id: "wechat",
    async start() {
      return { ok: true };
    },
    async stop() {
      return { ok: true };
    },
    handleBridgeWebhook,
    sendMessage,
    updateCard,
    getStatus: () => ({ status: cleanUrl ? "ready" : "unconfigured", bridgeUrl: cleanUrl })
  };
}
