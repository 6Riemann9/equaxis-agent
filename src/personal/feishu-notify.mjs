import crypto from "node:crypto";
import { redactSecretText } from "#protocol/secrets";
import { validateOutboundNotifyUrl } from "../companion-notify.mjs";

const FEISHU_BODY_MAX_CHARS = 1800;

/**
 * 计算飞书开放平台自定义机器人 Webhook 签名：
 * key = `${timestampSec}\n${secret}`，对空载荷执行 HMAC-SHA256 并输出 Base64。
 */
export function signFeishuWebhook(secret, timestampSec) {
  const key = `${String(timestampSec)}\n${String(secret ?? "")}`;
  return crypto.createHmac("sha256", key).update(Buffer.alloc(0)).digest("base64");
}

/** 校验可选深链仅允许 `equaxis://` 协议，阻断外部钓鱼或脚本跳转。 */
export function sanitizeEquaxisDeepLink(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n\0\s]/.test(trimmed)) return null;
  if (!/^equaxis:\/\/[a-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$/i.test(trimmed)) return null;
  return trimmed;
}

/** 构造脱敏飞书交互卡片载荷（支持提醒、异常告警与高危审批直达深链）。 */
export function buildFeishuCardPayload({
  title,
  body,
  urgency = "normal",
  category = "reminder",
  deepLink = null,
  timestampSec = Math.floor(Date.now() / 1000),
  secret = ""
} = {}) {
  const safeTitle = redactSecretText(String(title ?? "Equaxis PA").trim(), { mode: "full" }).slice(0, 120);
  const safeBody = redactSecretText(String(body ?? "").trim(), { mode: "full" }).slice(0, FEISHU_BODY_MAX_CHARS);
  const safeLink = sanitizeEquaxisDeepLink(deepLink);
  const template = urgency === "critical" ? "red" : category === "approval" ? "orange" : "blue";

  const elements = [
    {
      tag: "markdown",
      content: safeBody || safeTitle
    }
  ];
  if (safeLink) {
    elements.push({
      tag: "markdown",
      content: `[打开 Equaxis 处理](${safeLink})`
    });
  }

  const payload = {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template,
        title: { tag: "plain_text", content: safeTitle }
      },
      elements
    }
  };

  if (typeof secret === "string" && secret.trim()) {
    const ts = String(timestampSec);
    payload.timestamp = ts;
    payload.sign = signFeishuWebhook(secret.trim(), ts);
  }
  return payload;
}

/**
 * 通过飞书自定义机器人 Webhook 发送单向兜底通知（受 SSRF 校验、重定向拦截与密钥脱敏保护）。
 */
export async function sendFeishuWebhookNotification(
  { webhookUrl, secret = "", allowLoopback = false, fetchImpl = fetch, timeoutMs = 6000 } = {},
  input
) {
  if (!webhookUrl || typeof fetchImpl !== "function") {
    return { ok: false, skipped: true, reason: "unconfigured" };
  }
  const urlCheck = validateOutboundNotifyUrl(webhookUrl, { allowLoopback });
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }
  const payload = buildFeishuCardPayload({
    title: input?.title,
    body: input?.body,
    urgency: input?.urgency,
    category: input?.category,
    deepLink: input?.deepLink,
    timestampSec: input?.timestampSec,
    secret
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(urlCheck.url, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const status = typeof res?.status === "number" ? res.status : null;
    if (status !== null && status >= 300 && status < 400) {
      return { ok: false, status, error: `Feishu webhook redirect blocked (${status})` };
    }
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      // catch-ok: 非 JSON 响应通过 HTTP status 判定
    }
    const apiCode = parsed?.code ?? parsed?.StatusCode;
    if (!res?.ok || (apiCode !== undefined && apiCode !== 0)) {
      return {
        ok: false,
        status,
        error: `Feishu webhook rejected (http=${status ?? "unknown"}, code=${apiCode ?? "unknown"})`
      };
    }
    return { ok: true, status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const scrubbed = secret ? msg.split(secret).join("[REDACTED]") : msg;
    return { ok: false, error: redactSecretText(scrubbed, { mode: "full" }) };
  } finally {
    clearTimeout(timer);
  }
}
