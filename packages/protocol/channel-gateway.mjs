/**
 * 双向 IM 通道网关与不透明审批令牌（Opaque Action Token）核心协议契约。
 *
 * 零内部/Node 依赖，保证所有适配器（飞书 / Telegram / 钉钉 / Discord）与 Hub 控制面共享同一校验规范：
 * - 不透明审批令牌格式 `ap:<16-32 char base64url>`（默认 12 字节随机 -> 19 字节 UTF-8），严格满足 Telegram 64 字节 callback_data 硬上限；
 * - 远程 IM 与后台上下文严禁继承 `zen` 或宿主机 `bypass` 免审批模式。
 */

export const CHANNEL_ADAPTER_IDS = Object.freeze([
  "feishu",
  "dingtalk",
  "wecom",
  "qqbot",
  "wechat",
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "line"
]);
export const OPAQUE_ACTION_TOKEN_PREFIX = "ap:";
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
export const DEFAULT_OPAQUE_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const CHANNEL_PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_CHANNEL_TEXT_CHARS = 16_000;
export const MAX_CHANNEL_ATTACHMENTS = 10;

const OPAQUE_TOKEN_RE = /^ap:[A-Za-z0-9_-]{16,32}$/;
const PAIR_CODE_RE = /^\d{6}$/;
const VALID_DECISIONS = new Set(["approve", "deny"]);

function utf8ByteLength(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(String(str ?? "")).length;
  }
  let bytes = 0;
  const text = String(str ?? "");
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function isSupportedChannelId(channel) {
  return typeof channel === "string" && CHANNEL_ADAPTER_IDS.includes(channel.trim().toLowerCase());
}

export function isValidOpaqueActionToken(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!OPAQUE_TOKEN_RE.test(trimmed)) return false;
  return utf8ByteLength(trimmed) <= TELEGRAM_CALLBACK_DATA_MAX_BYTES;
}

export function isValidChannelPairCode(raw) {
  return typeof raw === "string" && PAIR_CODE_RE.test(raw.trim());
}

export function isValidChannelApprovalDecision(decision) {
  return typeof decision === "string" && VALID_DECISIONS.has(decision.trim());
}

/**
 * 远程渠道与后台无头上下文严禁继承 `zen` 或宿主机 `bypass` 权限模式。
 * @param {string | undefined} rawMode
 * @returns {{ mode: string; downgraded: boolean; reason?: string }}
 */
export function enforceNonZenRemotePermissionMode(rawMode) {
  const mode = typeof rawMode === "string" ? rawMode.trim() : "";
  if (!mode) return { mode: "default", downgraded: false };
  if (mode === "zen" || mode === "bypass") {
    return {
      mode: "default",
      downgraded: true,
      reason: `Remote or headless PA context forbids inheriting "${mode}" mode`
    };
  }
  return { mode, downgraded: false };
}

/**
 * 解析文本消息中的 `/pair 123456` 绑定指令。
 * @param {string} text
 * @returns {{ isPairCommand: boolean; code?: string }}
 */
export function parseChannelPairCommand(text) {
  const raw = String(text ?? "").trim();
  const match = /^\/pair(?:\s+(\d{6}))?$/i.exec(raw);
  if (!match) return { isPairCommand: false };
  return { isPairCommand: true, code: match[1] };
}

function normalizeAttachments(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, MAX_CHANNEL_ATTACHMENTS)) {
    if (!item || typeof item !== "object") continue;
    const kind = ["image", "file", "audio", "video"].includes(String(item.kind ?? "").toLowerCase())
      ? String(item.kind).toLowerCase()
      : "file";
    const fileKey = String(item.fileKey ?? item.id ?? "").trim().slice(0, 256);
    const name = String(item.name ?? "").trim().slice(0, 256);
    const mimeType = String(item.mimeType ?? "").trim().slice(0, 128);
    const transcript = String(item.transcript ?? "").trim().slice(0, 4000);
    const url = String(item.url ?? "").trim().slice(0, 1024);
    out.push({
      kind,
      ...(fileKey ? { fileKey } : {}),
      ...(name ? { name } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(transcript ? { transcript } : {}),
      ...(url ? { url } : {})
    });
  }
  return out;
}

/**
 * 规范化任意 IM 通道入站消息。
 */
export function normalizeInboundChannelMessage(raw = {}) {
  const channel = String(raw.channel ?? "").trim().toLowerCase();
  if (!isSupportedChannelId(channel)) {
    return { ok: false, error: `Unsupported channel: ${channel || "<empty>"}` };
  }
  const senderId = String(raw.senderId ?? "").trim().slice(0, 160);
  const chatId = String(raw.chatId ?? senderId).trim().slice(0, 160);
  const messageId = String(raw.messageId ?? "").trim().slice(0, 160);
  if (!senderId || !chatId) {
    return { ok: false, error: "senderId and chatId are required" };
  }
  const text = String(raw.text ?? "").trim().slice(0, MAX_CHANNEL_TEXT_CHARS);
  const attachments = normalizeAttachments(raw.attachments);
  if (!text && attachments.length === 0) {
    return { ok: false, error: "Inbound message must have text or attachments" };
  }
  const chatType = raw.chatType === "group" ? "group" : "p2p";
  const senderName = String(raw.senderName ?? "").trim().slice(0, 120);
  const receivedAt =
    typeof raw.receivedAt === "string" && Number.isFinite(Date.parse(raw.receivedAt))
      ? new Date(raw.receivedAt).toISOString()
      : new Date().toISOString();

  return {
    ok: true,
    value: {
      channel,
      messageId,
      senderId,
      senderName,
      chatId,
      chatType,
      text,
      attachments,
      receivedAt
    }
  };
}

/**
 * 规范化出站消息并强制校验按钮不透明回调凭据字节长度 <= 64B。
 */
export function normalizeOutboundChannelMessage(raw = {}) {
  const channel = String(raw.channel ?? "").trim().toLowerCase();
  if (!isSupportedChannelId(channel)) {
    return { ok: false, error: `Unsupported channel: ${channel || "<empty>"}` };
  }
  const chatId = String(raw.chatId ?? "").trim().slice(0, 160);
  if (!chatId) return { ok: false, error: "chatId is required" };
  const title = String(raw.title ?? "").trim().slice(0, 160);
  const text = String(raw.text ?? "").trim().slice(0, MAX_CHANNEL_TEXT_CHARS);
  const deepLink = String(raw.deepLink ?? "").trim().slice(0, 512);
  const replyToMessageId = String(raw.replyToMessageId ?? "").trim().slice(0, 160);

  const buttons = [];
  if (Array.isArray(raw.buttons)) {
    for (const btn of raw.buttons.slice(0, 6)) {
      if (!btn || typeof btn !== "object") continue;
      const label = String(btn.label ?? "").trim().slice(0, 48);
      const actionToken = String(btn.actionToken ?? "").trim();
      if (!label || !isValidOpaqueActionToken(actionToken)) {
        return {
          ok: false,
          error: `Invalid button actionToken (must match ap:<token> and <= ${TELEGRAM_CALLBACK_DATA_MAX_BYTES} bytes)`
        };
      }
      const style = ["primary", "danger", "default"].includes(String(btn.style ?? ""))
        ? String(btn.style)
        : "default";
      buttons.push({ label, style, actionToken });
    }
  }

  return {
    ok: true,
    value: {
      channel,
      chatId,
      ...(title ? { title } : {}),
      text,
      ...(deepLink ? { deepLink } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      buttons
    }
  };
}
