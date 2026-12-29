import {
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  isValidOpaqueActionToken
} from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";

/**
 * Telegram Bot API 长轮询双向适配器（免公网 Webhook）：
 * - 严格校验所有 InlineKeyboardButton `callback_data` <= 64 字节（使用 19B `ap:<token>` 不透明审批令牌）；
 * - 凭据默认由主节点加密 Vault (`telegram.botToken`) 读取；
 * - 回调触发后经 Hub Opaque CAS 裁决并调用 `answerCallbackQuery` + `editMessageText` 刷新卡片。
 */
export function createTelegramAdapter({
  botToken,
  secretVaultName = "telegram.botToken",
  homeDir,
  apiBaseUrl = DEFAULT_TELEGRAM_API_BASE,
  fetchImpl = fetch,
  pollIntervalMs = 1500,
  pollTimeoutSec = 20,
  onInboundMessage,
  onApprovalCallback,
  onStatusChange
} = {}) {
  const baseUrl = String(apiBaseUrl || DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, "");
  let stopped = true;
  let pollTimer = null;
  let offset = 0;
  let status = "idle";

  function resolveToken() {
    if (typeof botToken === "string" && botToken.trim()) return botToken.trim();
    const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
    if (!fromVault) throw new Error(`Telegram bot token missing (vault key: ${secretVaultName})`);
    return fromVault;
  }

  function setStatus(next, detail = {}) {
    status = next;
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange({ channel: "telegram", status: next, ...detail });
      } catch {
        // catch-ok: observer error must not disrupt polling loop
      }
    }
  }

  async function apiCall(method, payload = {}) {
    const token = resolveToken();
    const res = await fetchImpl(`${baseUrl}/bot${encodeURIComponent(token)}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || data?.ok === false) {
      const desc = redactSecretText(String(data?.description ?? res.status), { mode: "full" });
      throw new Error(`Telegram ${method} failed: ${desc}`);
    }
    return data?.result;
  }

  async function processUpdate(update) {
    if (!update || typeof update !== "object") return;
    if (Number.isInteger(update.update_id) && update.update_id >= offset) {
      offset = update.update_id + 1;
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      const actorId = String(cq?.from?.id ?? "").trim();
      const token = String(cq?.data ?? "").trim();
      const chatId = String(cq?.message?.chat?.id ?? "").trim();
      const messageId = cq?.message?.message_id !== undefined ? `${chatId}:${cq.message.message_id}` : "";
      let verdict = null;
      if (typeof onApprovalCallback === "function") {
        verdict = await onApprovalCallback({
          channel: "telegram",
          actorId,
          token,
          chatId,
          messageId
        });
      }
      if (cq.id) {
        try {
          await apiCall("answerCallbackQuery", {
            callback_query_id: String(cq.id),
            text: verdict?.ok ? "审批已生效" : `审批未执行 (${verdict?.reason ?? "rejected"})`
          });
        } catch {
          // catch-ok: expired callback query answer does not invalidate CAS result
        }
      }
      return;
    }

    if (update.message) {
      const m = update.message;
      const senderId = String(m?.from?.id ?? "").trim();
      const chatId = String(m?.chat?.id ?? "").trim();
      const text = String(m?.text ?? m?.caption ?? "").trim();
      const attachments = [];
      if (Array.isArray(m?.photo) && m.photo.length > 0) {
        const largest = m.photo[m.photo.length - 1];
        attachments.push({ kind: "image", fileKey: String(largest.file_id ?? "") });
      }
      if (m?.document?.file_id) {
        attachments.push({
          kind: "file",
          fileKey: String(m.document.file_id),
          name: String(m.document.file_name ?? "file"),
          mimeType: String(m.document.mime_type ?? "")
        });
      }
      if (m?.voice?.file_id) {
        attachments.push({ kind: "audio", fileKey: String(m.voice.file_id), mimeType: String(m.voice.mime_type ?? "audio/ogg") });
      }
      if (typeof onInboundMessage === "function" && (text || attachments.length > 0)) {
        await onInboundMessage({
          channel: "telegram",
          messageId: String(m.message_id ?? ""),
          senderId,
          senderName: String(m?.from?.username ?? m?.from?.first_name ?? "").trim(),
          chatId,
          chatType: m?.chat?.type === "private" ? "p2p" : "group",
          text,
          attachments
        });
      }
    }
  }

  async function pollOnce() {
    const updates = await apiCall("getUpdates", {
      offset,
      timeout: pollTimeoutSec,
      allowed_updates: ["message", "callback_query"]
    });
    if (Array.isArray(updates)) {
      for (const u of updates) {
        await processUpdate(u);
      }
    }
    return updates ?? [];
  }

  function scheduleNextPoll() {
    if (stopped) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (stopped) return;
      try {
        await pollOnce();
      } catch (err) {
        setStatus("error", { error: err instanceof Error ? err.message : String(err) });
      } finally {
        scheduleNextPoll();
      }
    }, Math.max(100, pollIntervalMs));
    pollTimer.unref?.();
  }

  async function sendMessage(outbound) {
    const safeTitle = outbound.title ? `*${redactSecretText(outbound.title, { mode: "full" })}*\n` : "";
    const safeBody = redactSecretText(String(outbound.text ?? ""), { mode: "full" }).slice(0, 3800);
    const payload = {
      chat_id: outbound.chatId,
      text: `${safeTitle}${safeBody}`.trim() || "Equaxis PA"
    };

    if (Array.isArray(outbound.buttons) && outbound.buttons.length > 0) {
      const row = [];
      for (const btn of outbound.buttons) {
        const cbData = String(btn.actionToken ?? "").trim();
        const byteLen = Buffer.byteLength(cbData, "utf8");
        if (!isValidOpaqueActionToken(cbData) || byteLen > TELEGRAM_CALLBACK_DATA_MAX_BYTES) {
          throw new Error(`Telegram callback_data exceeds ${TELEGRAM_CALLBACK_DATA_MAX_BYTES} bytes or invalid token`);
        }
        row.push({ text: String(btn.label ?? "确认").slice(0, 48), callback_data: cbData });
      }
      payload.reply_markup = { inline_keyboard: [row] };
    }

    const result = await apiCall("sendMessage", payload);
    return {
      ok: true,
      messageId: result?.message_id !== undefined ? `${outbound.chatId}:${result.message_id}` : ""
    };
  }

  async function updateCard(compositeMessageId, state) {
    const raw = String(compositeMessageId ?? "");
    const sep = raw.lastIndexOf(":");
    if (sep <= 0) return { ok: false };
    const chatId = raw.slice(0, sep);
    const msgId = Number(raw.slice(sep + 1));
    if (!Number.isInteger(msgId)) return { ok: false };
    const text =
      state?.status === "resolved"
        ? `✅ 审批已完成：${state.decision === "approve" ? "已允许一次" : "已拒绝"}（${state.consumedChannel ?? "telegram"}）`
        : `ℹ️ 该审批已由 ${state?.consumedChannel ?? "其他终端"} 处理完成。`;
    await apiCall("editMessageText", {
      chat_id: chatId,
      message_id: msgId,
      text
    });
    return { ok: true };
  }

  return {
    id: "telegram",
    async start() {
      resolveToken();
      stopped = false;
      setStatus("connected");
      scheduleNextPoll();
    },
    async stop() {
      stopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      setStatus("stopped");
    },
    pollOnce,
    processUpdate,
    sendMessage,
    updateCard,
    getStatus: () => ({ status, offset })
  };
}
