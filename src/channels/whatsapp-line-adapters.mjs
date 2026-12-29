import crypto from "node:crypto";
import { isValidOpaqueActionToken } from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_WHATSAPP_GRAPH_BASE = "https://graph.facebook.com/v21.0";
const DEFAULT_LINE_API_BASE = "https://api.line.me/v2/bot";

function timingSafeHexEqual(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Meta WhatsApp Business Cloud API v21 适配器（Meta Muse 同款海外主力入口）：
 * - 校验 `X-Hub-Signature-256` HMAC-SHA256；
 * - 支持 Interactive Reply Buttons（`id = ap:<token>`）审批回调与文本发送。
 */
export function createWhatsAppCloudAdapter({
  phoneNumberId,
  accessToken,
  appSecret,
  accessTokenVaultName = "whatsapp.accessToken",
  appSecretVaultName = "whatsapp.appSecret",
  homeDir,
  apiBaseUrl = DEFAULT_WHATSAPP_GRAPH_BASE,
  fetchImpl = fetch,
  onInboundMessage,
  onApprovalCallback
} = {}) {
  const cleanPhoneId = String(phoneNumberId ?? "").trim();
  const baseUrl = String(apiBaseUrl || DEFAULT_WHATSAPP_GRAPH_BASE).replace(/\/+$/, "");

  function resolveAccessToken() {
    return (
      (typeof accessToken === "string" && accessToken.trim()) ||
      getPersonalVaultSecret(accessTokenVaultName, { homeDir }) ||
      ""
    );
  }

  function resolveAppSecret() {
    return (
      (typeof appSecret === "string" && appSecret.trim()) ||
      getPersonalVaultSecret(appSecretVaultName, { homeDir }) ||
      ""
    );
  }

  async function handleWebhook({ rawBody, signature256 }) {
    const secret = resolveAppSecret();
    const bodyStr = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody ?? {});
    const expected = `sha256=${crypto.createHmac("sha256", secret).update(bodyStr, "utf8").digest("hex")}`;
    if (!secret || !timingSafeHexEqual(String(signature256 ?? "").toLowerCase(), expected)) {
      return { ok: false, status: 403, error: "invalid_signature" };
    }
    const payload = JSON.parse(bodyStr);
    const results = [];
    for (const entry of payload?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        for (const msg of change?.value?.messages ?? []) {
          const senderId = String(msg?.from ?? "").trim();
          const messageId = String(msg?.id ?? "").trim();
          if (msg?.type === "interactive" && msg?.interactive?.button_reply?.id) {
            if (typeof onApprovalCallback === "function") {
              results.push(
                await onApprovalCallback({
                  channel: "whatsapp",
                  actorId: senderId,
                  token: String(msg.interactive.button_reply.id),
                  chatId: senderId,
                  messageId
                })
              );
            }
          } else if (msg?.type === "text" && msg?.text?.body) {
            if (typeof onInboundMessage === "function") {
              results.push(
                await onInboundMessage({
                  channel: "whatsapp",
                  messageId,
                  senderId,
                  chatId: senderId,
                  chatType: "p2p",
                  text: String(msg.text.body)
                })
              );
            }
          }
        }
      }
    }
    return { ok: true, status: 200, results };
  }

  async function sendMessage(outbound) {
    const token = resolveAccessToken();
    if (!cleanPhoneId || !token) throw new Error("WhatsApp phoneNumberId and accessToken are required");
    const safeBody = redactSecretText(
      outbound.title ? `${outbound.title}\n${outbound.text}` : String(outbound.text ?? ""),
      { mode: "full" }
    ).slice(0, 1024);

    const payload =
      Array.isArray(outbound.buttons) && outbound.buttons.length > 0
        ? {
            messaging_product: "whatsapp",
            to: outbound.chatId,
            type: "interactive",
            interactive: {
              type: "button",
              body: { text: safeBody || "Equaxis Approval" },
              action: {
                buttons: outbound.buttons.slice(0, 3).map((b) => {
                  if (!isValidOpaqueActionToken(b.actionToken)) {
                    throw new Error("Invalid WhatsApp button actionToken");
                  }
                  return {
                    type: "reply",
                    reply: { id: b.actionToken, title: String(b.label ?? "确认").slice(0, 20) }
                  };
                })
              }
            }
          }
        : {
            messaging_product: "whatsapp",
            to: outbound.chatId,
            type: "text",
            text: { body: safeBody || "Equaxis PA" }
          };

    const res = await fetchImpl(`${baseUrl}/${encodeURIComponent(cleanPhoneId)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`WhatsApp sendMessage failed (${res.status})`);
    return { ok: true, messageId: String(data?.messages?.[0]?.id ?? "") };
  }

  return {
    id: "whatsapp",
    async start() {
      return { ok: true };
    },
    async stop() {
      return { ok: true };
    },
    handleWebhook,
    sendMessage,
    async updateCard() {
      return { ok: true };
    },
    getStatus: () => ({ status: cleanPhoneId ? "ready" : "unconfigured" })
  };
}

/**
 * LINE Messaging API 适配器（东亚/日台泰常用 IM）：
 * - 校验 `X-Line-Signature`（HMAC-SHA256 Base64）；
 * - 支持 `message` 文本与 `postback` 按钮（`data = ap:<token>`）审批回调。
 */
export function createLineMessagingAdapter({
  channelAccessToken,
  channelSecret,
  accessTokenVaultName = "line.channelAccessToken",
  channelSecretVaultName = "line.channelSecret",
  homeDir,
  apiBaseUrl = DEFAULT_LINE_API_BASE,
  fetchImpl = fetch,
  onInboundMessage,
  onApprovalCallback
} = {}) {
  const baseUrl = String(apiBaseUrl || DEFAULT_LINE_API_BASE).replace(/\/+$/, "");

  function resolveToken() {
    return (
      (typeof channelAccessToken === "string" && channelAccessToken.trim()) ||
      getPersonalVaultSecret(accessTokenVaultName, { homeDir }) ||
      ""
    );
  }

  function resolveSecret() {
    return (
      (typeof channelSecret === "string" && channelSecret.trim()) ||
      getPersonalVaultSecret(channelSecretVaultName, { homeDir }) ||
      ""
    );
  }

  async function handleWebhook({ rawBody, lineSignature }) {
    const secret = resolveSecret();
    const bodyStr = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody ?? {});
    const expected = crypto.createHmac("sha256", secret).update(bodyStr, "utf8").digest("base64");
    if (!secret || !timingSafeHexEqual(String(lineSignature ?? "").trim(), expected)) {
      return { ok: false, status: 403, error: "invalid_signature" };
    }
    const payload = JSON.parse(bodyStr);
    const results = [];
    for (const ev of payload?.events ?? []) {
      const senderId = String(ev?.source?.userId ?? "").trim();
      const chatId = String(ev?.source?.groupId ?? ev?.source?.roomId ?? senderId).trim();
      if (ev?.type === "postback" && ev?.postback?.data) {
        if (typeof onApprovalCallback === "function") {
          results.push(
            await onApprovalCallback({
              channel: "line",
              actorId: senderId,
              token: String(ev.postback.data),
              chatId,
              messageId: String(ev.webhookEventId ?? "")
            })
          );
        }
      } else if (ev?.type === "message" && ev?.message?.type === "text") {
        if (typeof onInboundMessage === "function") {
          results.push(
            await onInboundMessage({
              channel: "line",
              messageId: String(ev.message.id ?? ""),
              senderId,
              chatId,
              chatType: ev?.source?.type === "user" ? "p2p" : "group",
              text: String(ev.message.text ?? "")
            })
          );
        }
      }
    }
    return { ok: true, status: 200, results };
  }

  async function sendMessage(outbound) {
    const token = resolveToken();
    if (!token) throw new Error("LINE channelAccessToken is required");
    const safeText = redactSecretText(
      outbound.title ? `${outbound.title}\n${outbound.text}` : String(outbound.text ?? ""),
      { mode: "full" }
    ).slice(0, 1900);

    const messages =
      Array.isArray(outbound.buttons) && outbound.buttons.length > 0
        ? [
            {
              type: "template",
              altText: safeText.slice(0, 390) || "Equaxis Approval",
              template: {
                type: "buttons",
                text: safeText.slice(0, 160),
                actions: outbound.buttons.slice(0, 4).map((b) => {
                  if (!isValidOpaqueActionToken(b.actionToken)) {
                    throw new Error("Invalid LINE postback actionToken");
                  }
                  return {
                    type: "postback",
                    label: String(b.label ?? "确认").slice(0, 20),
                    data: b.actionToken
                  };
                })
              }
            }
          ]
        : [{ type: "text", text: safeText || "Equaxis PA" }];

    const res = await fetchImpl(`${baseUrl}/message/push`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({ to: outbound.chatId, messages })
    });
    if (!res.ok) throw new Error(`LINE push failed (${res.status})`);
    return { ok: true, messageId: `line_${Date.now().toString(36)}` };
  }

  return {
    id: "line",
    async start() {
      return { ok: true };
    },
    async stop() {
      return { ok: true };
    },
    handleWebhook,
    sendMessage,
    async updateCard() {
      return { ok: true };
    },
    getStatus: () => ({ status: "ready" })
  };
}
