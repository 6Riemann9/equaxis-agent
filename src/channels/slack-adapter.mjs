import { isValidOpaqueActionToken } from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_SLACK_API_BASE = "https://slack.com/api";

async function decodeWsText(rawData) {
  if (typeof rawData === "string") return rawData;
  if (typeof Blob !== "undefined" && rawData instanceof Blob) return await rawData.text();
  if (rawData instanceof ArrayBuffer) return Buffer.from(rawData).toString("utf8");
  if (ArrayBuffer.isView(rawData)) {
    return Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString("utf8");
  }
  return Buffer.from(rawData ?? "").toString("utf8");
}

/**
 * Slack 官方 Socket Mode WebSocket 长连接适配器（免公网 IP）：
 * - 通过 `POST /api/apps.connections.open`（App-Level Token `xapp-...`）建立 WSS；
 * - 处理 `events_api` 消息与 Block Kit `interactive` 审批按钮回调（`action.value = ap:<token>`），自动回发 `envelope_id` ACK。
 */
export function createSlackSocketAdapter({
  appToken,
  botToken,
  appTokenVaultName = "slack.appToken",
  botTokenVaultName = "slack.botToken",
  homeDir,
  apiBaseUrl = DEFAULT_SLACK_API_BASE,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  onInboundMessage,
  onApprovalCallback,
  onStatusChange
} = {}) {
  const baseUrl = String(apiBaseUrl || DEFAULT_SLACK_API_BASE).replace(/\/+$/, "");
  let ws = null;
  let status = "idle";

  function resolveTokens() {
    const app = (typeof appToken === "string" && appToken.trim()) || getPersonalVaultSecret(appTokenVaultName, { homeDir });
    const bot = (typeof botToken === "string" && botToken.trim()) || getPersonalVaultSecret(botTokenVaultName, { homeDir });
    if (!app || !bot) throw new Error("Slack appToken and botToken are required");
    return { app, bot };
  }

  function setStatus(next, detail = {}) {
    status = next;
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange({ channel: "slack", status: next, ...detail });
      } catch {
        // catch-ok: status observer errors must not disrupt Socket Mode
      }
    }
  }

  async function openSocketUrl() {
    const { app } = resolveTokens();
    const res = await fetchImpl(`${baseUrl}/apps.connections.open`, {
      method: "POST",
      headers: { Authorization: `Bearer ${app}` }
    });
    const data = await res.json();
    if (!res.ok || !data?.ok || !data?.url) {
      throw new Error(`Slack apps.connections.open failed: ${data?.error ?? res.status}`);
    }
    return String(data.url);
  }

  async function handleSocketFrame(rawData) {
    const text = await decodeWsText(rawData);
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      // catch-ok: ignore non-JSON frame
      return;
    }

    if (envelope.envelope_id && ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    }

    if (envelope.type === "hello") {
      setStatus("connected");
      return;
    }

    if (envelope.type === "events_api") {
      const ev = envelope?.payload?.event;
      if (!ev || ev.bot_id || ev.subtype) return;
      if (ev.type === "message" || ev.type === "app_mention") {
        const senderId = String(ev.user ?? "").trim();
        const chatId = String(ev.channel ?? "").trim();
        const msgText = String(ev.text ?? "").trim();
        if (typeof onInboundMessage === "function" && senderId && msgText) {
          await onInboundMessage({
            channel: "slack",
            messageId: String(ev.ts ?? ""),
            senderId,
            chatId,
            chatType: ev.channel_type === "im" ? "p2p" : "group",
            text: msgText
          });
        }
      }
      return;
    }

    if (envelope.type === "interactive" && envelope?.payload?.type === "block_actions") {
      const p = envelope.payload;
      const action = Array.isArray(p.actions) ? p.actions[0] : null;
      const actionToken = String(action?.value ?? "").trim();
      const actorId = String(p?.user?.id ?? "").trim();
      const chatId = String(p?.channel?.id ?? "").trim();
      const messageTs = String(p?.message?.ts ?? "").trim();
      if (typeof onApprovalCallback === "function" && actionToken) {
        await onApprovalCallback({
          channel: "slack",
          actorId,
          token: actionToken,
          chatId,
          messageId: `${chatId}:${messageTs}`
        });
      }
    }
  }

  async function sendMessage(outbound) {
    const { bot } = resolveTokens();
    const safeTitle = redactSecretText(outbound.title ?? "", { mode: "full" });
    const safeBody = redactSecretText(String(outbound.text ?? ""), { mode: "full" }).slice(0, 2800);
    const payload = {
      channel: outbound.chatId,
      text: safeTitle ? `${safeTitle}\n${safeBody}` : safeBody || "Equaxis PA"
    };

    if (Array.isArray(outbound.buttons) && outbound.buttons.length > 0) {
      payload.blocks = [
        {
          type: "section",
          text: { type: "mrkdwn", text: safeTitle ? `*${safeTitle}*\n${safeBody}` : safeBody }
        },
        {
          type: "actions",
          elements: outbound.buttons.map((b, idx) => {
            if (!isValidOpaqueActionToken(b.actionToken)) {
              throw new Error("Invalid Slack button actionToken");
            }
            return {
              type: "button",
              action_id: `eq_ap_${idx}`,
              text: { type: "plain_text", text: String(b.label ?? "确认").slice(0, 48) },
              ...(b.style === "primary" ? { style: "primary" } : b.style === "danger" ? { style: "danger" } : {}),
              value: b.actionToken
            };
          })
        }
      ];
    }

    const res = await fetchImpl(`${baseUrl}/chat.postMessage`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bot}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) throw new Error(`Slack chat.postMessage failed: ${data?.error ?? res.status}`);
    return { ok: true, messageId: `${outbound.chatId}:${String(data.ts ?? "")}` };
  }

  async function updateCard(compositeId, state) {
    const sep = String(compositeId ?? "").lastIndexOf(":");
    if (sep <= 0) return { ok: false };
    const channel = compositeId.slice(0, sep);
    const ts = compositeId.slice(sep + 1);
    const { bot } = resolveTokens();
    const text =
      state?.status === "resolved"
        ? `✅ 审批已裁决：${state.decision === "approve" ? "已允许一次" : "已拒绝"}（${state.consumedChannel ?? "slack"}）`
        : `ℹ️ 审批已由 ${state?.consumedChannel ?? "其他终端"} 处理完成。`;
    const res = await fetchImpl(`${baseUrl}/chat.update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bot}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({ channel, ts, text, blocks: [] })
    });
    const data = await res.json().catch(() => ({}));
    return { ok: Boolean(res.ok && data?.ok) };
  }

  return {
    id: "slack",
    async start() {
      const url = await openSocketUrl();
      await new Promise((resolve, reject) => {
        let settled = false;
        const socket = new WebSocketImpl(url);
        ws = socket;
        const onOpen = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const onMessage = (evt) => {
          const data = evt && typeof evt === "object" && "data" in evt ? evt.data : evt;
          void handleSocketFrame(data).catch((err) => {
            setStatus("event_error", { error: err instanceof Error ? err.message : String(err) });
          });
        };
        const onClose = () => {
          if (ws === socket) ws = null;
          setStatus("stopped");
        };
        const onError = (err) => {
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error("Slack Socket Mode error"));
          }
        };
        if (typeof socket.addEventListener === "function") {
          socket.addEventListener("open", onOpen);
          socket.addEventListener("message", onMessage);
          socket.addEventListener("close", onClose);
          socket.addEventListener("error", onError);
        } else if (typeof socket.on === "function") {
          socket.on("open", onOpen);
          socket.on("message", onMessage);
          socket.on("close", onClose);
          socket.on("error", onError);
        }
      });
    },
    async stop() {
      if (ws) {
        try {
          ws.close();
        } catch {
          // catch-ok: benign close during shutdown
        }
        ws = null;
      }
      setStatus("stopped");
    },
    sendMessage,
    updateCard,
    getStatus: () => ({ status })
  };
}
