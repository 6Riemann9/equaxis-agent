import crypto from "node:crypto";
import { isValidOpaqueActionToken } from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_WECOM_API_BASE = "https://qyapi.weixin.qq.com";

/** 计算企业微信官方回调 SHA1 签名：`sha1(sort(token, timestamp, nonce, encrypt).join(""))`。 */
export function signWeComCallback(token, timestamp, nonce, encrypt = "") {
  const parts = [String(token ?? ""), String(timestamp ?? ""), String(nonce ?? ""), String(encrypt ?? "")].sort();
  return crypto.createHash("sha1").update(parts.join(""), "utf8").digest("hex");
}

/** 校验企业微信回调签名（恒定时间比对）。 */
export function verifyWeComSignature({ token, timestamp, nonce, encrypt = "", signature }) {
  if (!token || !signature) return false;
  const expected = signWeComCallback(token, timestamp, nonce, encrypt);
  const a = Buffer.from(String(signature).trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 使用企业微信官方 EncodingAESKey（43 字符 Base64 + "=" -> 32 字节 AES-256-CBC，前 16B IV）加密消息体。 */
export function encryptWeComPayload(plaintext, { encodingAesKey, corpId }) {
  const aesKey = Buffer.from(`${String(encodingAesKey).trim()}=`, "base64");
  if (aesKey.length !== 32) throw new Error("WeCom encodingAesKey must decode to 32 bytes");
  const iv = aesKey.subarray(0, 16);
  const random16 = crypto.randomBytes(16);
  const msgBuf = Buffer.from(String(plaintext), "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(String(corpId ?? ""), "utf8");
  const raw = Buffer.concat([random16, lenBuf, msgBuf, corpBuf]);
  // PKCS#7 padding to 32-byte block size per WeCom spec
  const padLen = 32 - (raw.length % 32);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = crypto.createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

/** 解密企业微信回调密文并校验 CorpID 归属。 */
export function decryptWeComPayload(encryptB64, { encodingAesKey, corpId }) {
  const aesKey = Buffer.from(`${String(encodingAesKey).trim()}=`, "base64");
  if (aesKey.length !== 32) throw new Error("WeCom encodingAesKey must decode to 32 bytes");
  const iv = aesKey.subarray(0, 16);
  const decipher = crypto.createDecipheriv("aes-256-cbc", aesKey, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(Buffer.from(String(encryptB64), "base64")), decipher.final()]);
  const padLen = decrypted[decrypted.length - 1];
  if (!padLen || padLen < 1 || padLen > 32) {
    throw new Error("Invalid WeCom PKCS#7 padding");
  }
  const unpadded = decrypted.subarray(0, decrypted.length - padLen);
  const msgLen = unpadded.readUInt32BE(16);
  const msg = unpadded.subarray(20, 20 + msgLen).toString("utf8");
  const embeddedCorpId = unpadded.subarray(20 + msgLen).toString("utf8");
  if (corpId && embeddedCorpId !== corpId) {
    throw new Error("WeCom corpId mismatch");
  }
  return { plaintext: msg, corpId: embeddedCorpId };
}

function extractXmlTag(xml, tag) {
  const cdataRe = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`, "i");
  const m1 = cdataRe.exec(xml);
  if (m1) return m1[1];
  const plainRe = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m2 = plainRe.exec(xml);
  return m2 ? m2[1].trim() : "";
}

/**
 * 企业微信（WeCom）官方双向适配器（支持企业微信自建应用与微信互通消息）：
 * - 官方 SHA1 验签 + AES-256-CBC 加解密回调；
 * - 支持普通文本消息路由与 `button_interaction` 模板卡片 Opaque Action Token 审批回调；
 * - 凭据托管于 Personal Credential Vault（`wecom.corpSecret` / `wecom.callbackToken` / `wecom.encodingAesKey`）。
 */
export function createWeComAdapter({
  corpId,
  agentId,
  corpSecret,
  callbackToken,
  encodingAesKey,
  homeDir,
  apiBaseUrl = DEFAULT_WECOM_API_BASE,
  fetchImpl = fetch,
  onInboundMessage,
  onApprovalCallback
} = {}) {
  const cleanCorpId = String(corpId ?? "").trim();
  const cleanAgentId = Number(agentId ?? 0);
  const baseUrl = String(apiBaseUrl || DEFAULT_WECOM_API_BASE).replace(/\/+$/, "");
  let tokenCache = { token: "", expiresAtMs: 0 };

  function resolveSecret(inline, vaultKey) {
    if (typeof inline === "string" && inline.trim()) return inline.trim();
    return getPersonalVaultSecret(vaultKey, { homeDir }) ?? "";
  }

  async function getAccessToken() {
    const now = Date.now();
    if (tokenCache.token && tokenCache.expiresAtMs - 60_000 > now) return tokenCache.token;
    const secret = resolveSecret(corpSecret, "wecom.corpSecret");
    if (!cleanCorpId || !secret) throw new Error("WeCom corpId and corpSecret are required");
    const res = await fetchImpl(
      `${baseUrl}/cgi-bin/gettoken?corpid=${encodeURIComponent(cleanCorpId)}&corpsecret=${encodeURIComponent(secret)}`,
      { method: "GET" }
    );
    const data = await res.json();
    if (!res.ok || data?.errcode !== 0 || !data?.access_token) {
      throw new Error(`WeCom gettoken failed (errcode=${data?.errcode ?? res.status})`);
    }
    tokenCache = {
      token: String(data.access_token),
      expiresAtMs: now + Math.max(120, Number(data.expires_in ?? 7200)) * 1000
    };
    return tokenCache.token;
  }

  /** 处理企业微信 URL 校验或加密 XML/JSON 回调。 */
  async function handleWebhookCallback({ query = {}, rawBody = "" } = {}) {
    const token = resolveSecret(callbackToken, "wecom.callbackToken");
    const aesKey = resolveSecret(encodingAesKey, "wecom.encodingAesKey");
    const sig = String(query.msg_signature ?? "");
    const ts = String(query.timestamp ?? "");
    const nonce = String(query.nonce ?? "");

    // GET URL 校验（echostr）
    if (query.echostr) {
      if (!verifyWeComSignature({ token, timestamp: ts, nonce, encrypt: query.echostr, signature: sig })) {
        return { ok: false, status: 403, error: "invalid_signature" };
      }
      const dec = decryptWeComPayload(query.echostr, { encodingAesKey: aesKey, corpId: cleanCorpId });
      return { ok: true, status: 200, echostr: dec.plaintext };
    }

    const bodyText = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody ?? {});
    const encrypt = bodyText.trim().startsWith("{")
      ? String(JSON.parse(bodyText).Encrypt ?? "")
      : extractXmlTag(bodyText, "Encrypt");

    if (!verifyWeComSignature({ token, timestamp: ts, nonce, encrypt, signature: sig })) {
      return { ok: false, status: 403, error: "invalid_signature" };
    }
    const { plaintext } = decryptWeComPayload(encrypt, { encodingAesKey: aesKey, corpId: cleanCorpId });
    const msgType = extractXmlTag(plaintext, "MsgType").toLowerCase();
    const senderId = extractXmlTag(plaintext, "FromUserName");
    const msgId = extractXmlTag(plaintext, "MsgId") || extractXmlTag(plaintext, "ResponseCode");

    if (msgType === "event" && extractXmlTag(plaintext, "Event").toLowerCase() === "template_card_event") {
      const actionToken = extractXmlTag(plaintext, "EventKey");
      const taskId = extractXmlTag(plaintext, "TaskId");
      const res =
        typeof onApprovalCallback === "function"
          ? await onApprovalCallback({
              channel: "wecom",
              actorId: senderId,
              token: actionToken,
              chatId: senderId,
              messageId: taskId || msgId
            })
          : { ok: true };
      return { ok: true, status: 200, result: res };
    }

    if (msgType === "text") {
      const text = extractXmlTag(plaintext, "Content");
      const res =
        typeof onInboundMessage === "function"
          ? await onInboundMessage({
              channel: "wecom",
              messageId: msgId,
              senderId,
              chatId: senderId,
              chatType: "p2p",
              text
            })
          : { ok: true };
      return { ok: true, status: 200, result: res };
    }

    return { ok: true, status: 200, ignored: true };
  }

  async function sendMessage(outbound) {
    const accessToken = await getAccessToken();
    const hasButtons = Array.isArray(outbound.buttons) && outbound.buttons.length > 0;
    const taskId = `eq_wc_${Date.now().toString(36)}`;
    const body = hasButtons
      ? {
          touser: outbound.chatId,
          msgtype: "template_card",
          agentid: cleanAgentId,
          template_card: {
            card_type: "button_interaction",
            main_title: { title: redactSecretText(outbound.title || "Equaxis 高危审批", { mode: "full" }).slice(0, 64) },
            sub_title_text: redactSecretText(String(outbound.text ?? ""), { mode: "full" }).slice(0, 512),
            task_id: taskId,
            button_list: outbound.buttons.map((b) => {
              if (!isValidOpaqueActionToken(b.actionToken)) {
                throw new Error("Invalid WeCom button actionToken");
              }
              return {
                text: String(b.label ?? "确认").slice(0, 24),
                style: b.style === "primary" ? 1 : b.style === "danger" ? 3 : 2,
                key: b.actionToken
              };
            })
          }
        }
      : {
          touser: outbound.chatId,
          msgtype: "text",
          agentid: cleanAgentId,
          text: {
            content: redactSecretText(
              outbound.title ? `${outbound.title}\n${outbound.text}` : String(outbound.text ?? ""),
              { mode: "full" }
            ).slice(0, 2000)
          }
        };

    const res = await fetchImpl(
      `${baseUrl}/cgi-bin/message/send?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body)
      }
    );
    const data = await res.json();
    if (!res.ok || data?.errcode !== 0) {
      throw new Error(`WeCom sendMessage failed (errcode=${data?.errcode ?? res.status})`);
    }
    return { ok: true, messageId: hasButtons ? taskId : String(data.msgid ?? "") };
  }

  async function updateCard(taskId, state) {
    if (!taskId) return { ok: false };
    const accessToken = await getAccessToken();
    const res = await fetchImpl(
      `${baseUrl}/cgi-bin/message/update_template_card?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          agentid: cleanAgentId,
          task_id: taskId,
          button: {
            replace_name:
              state?.status === "resolved"
                ? `已${state.decision === "approve" ? "允许" : "拒绝"}`
                : "已由其他端处理"
          }
        })
      }
    );
    const data = await res.json().catch(() => ({}));
    return { ok: Boolean(res.ok && (data.errcode === undefined || data.errcode === 0)) };
  }

  return {
    id: "wecom",
    async start() {
      return { ok: true };
    },
    async stop() {
      return { ok: true };
    },
    handleWebhookCallback,
    sendMessage,
    updateCard,
    getStatus: () => ({ status: "ready", corpId: cleanCorpId, agentId: cleanAgentId })
  };
}
