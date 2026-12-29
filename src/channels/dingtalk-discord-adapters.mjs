import { isValidOpaqueActionToken } from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_DINGTALK_API_BASE = "https://api.dingtalk.com";
const DEFAULT_DISCORD_API_BASE = "https://discord.com/api/v10";

function attachWsHandlers(socket, handlers) {
  if (typeof socket.addEventListener === "function") {
    socket.addEventListener("open", handlers.onOpen);
    socket.addEventListener("message", (evt) => handlers.onMessage(evt?.data ?? evt));
    socket.addEventListener("close", handlers.onClose);
    socket.addEventListener("error", handlers.onError);
  } else if (typeof socket.on === "function") {
    socket.on("open", handlers.onOpen);
    socket.on("message", (data) => handlers.onMessage(data));
    socket.on("close", handlers.onClose);
    socket.on("error", handlers.onError);
  }
}

async function decodeWsText(rawData) {
  if (typeof rawData === "string") return rawData;
  if (typeof Blob !== "undefined" && rawData instanceof Blob) {
    return await rawData.text();
  }
  if (rawData instanceof ArrayBuffer) return Buffer.from(rawData).toString("utf8");
  if (ArrayBuffer.isView(rawData)) {
    return Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString("utf8");
  }
  return Buffer.from(rawData ?? "").toString("utf8");
}

/**
 * 钉钉官方 Stream 长连接双向适配器（免公网 IP）：
 * - 通过 `POST /v1.0/gateway/connections/open` 申请 WSS 票据与端点；
 * - 处理 `SYSTEM` ping/pong、`CALLBACK` 文本消息与不透明审批卡片回调（`actionToken`），自动回发 ACK。
 */
export function createDingTalkStreamAdapter({
  clientId,
  clientSecret,
  secretVaultName = "dingtalk.clientSecret",
  homeDir,
  apiBaseUrl = DEFAULT_DINGTALK_API_BASE,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  onInboundMessage,
  onApprovalCallback,
  onStatusChange
} = {}) {
  const cleanClientId = String(clientId ?? "").trim();
  const baseUrl = String(apiBaseUrl || DEFAULT_DINGTALK_API_BASE).replace(/\/+$/, "");
  let ws = null;
  let stopped = true;
  let status = "idle";
  const replySessionWebhooks = new Map();

  function resolveSecret() {
    if (typeof clientSecret === "string" && clientSecret.trim()) return clientSecret.trim();
    const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
    if (!fromVault) throw new Error(`DingTalk clientSecret missing (vault key: ${secretVaultName})`);
    return fromVault;
  }

  function setStatus(next, detail = {}) {
    status = next;
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange({ channel: "dingtalk", status: next, ...detail });
      } catch {
        // catch-ok: observer error must not disrupt stream lifecycle
      }
    }
  }

  async function openGatewayEndpoint() {
    const secret = resolveSecret();
    const res = await fetchImpl(`${baseUrl}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        clientId: cleanClientId,
        clientSecret: secret,
        subscriptions: [
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
          { type: "CALLBACK", topic: "/v1.0/card/instances/callback" }
        ]
      })
    });
    const data = await res.json();
    if (!res.ok || !data?.endpoint || !data?.ticket) {
      throw new Error(`DingTalk Stream open failed (${res.status})`);
    }
    const sep = String(data.endpoint).includes("?") ? "&" : "?";
    return `${data.endpoint}${sep}ticket=${encodeURIComponent(data.ticket)}`;
  }

  async function handleFrame(rawData) {
    const text = await decodeWsText(rawData);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      // catch-ok: ignore non-JSON keepalive frame
      return;
    }
    const headers = msg?.headers ?? {};
    const messageId = String(headers.messageId ?? "");
    const topic = String(headers.topic ?? "");
    const type = String(msg?.type ?? "").toUpperCase();

    if (type === "SYSTEM" && topic === "ping") {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ code: 200, headers: { contentType: "application/json", messageId }, message: "OK", data: msg.data ?? "" }));
      }
      return;
    }

    let parsedData = {};
    if (typeof msg?.data === "string" && msg.data.trim()) {
      try {
        parsedData = JSON.parse(msg.data);
      } catch {
        // catch-ok: keep raw string fallback
      }
    } else if (msg?.data && typeof msg.data === "object") {
      parsedData = msg.data;
    }

    let result = { ok: true };
    if (topic === "/v1.0/card/instances/callback" || parsedData?.actionToken) {
      const actorId = String(parsedData.userId ?? parsedData.senderStaffId ?? "").trim();
      const actionToken = String(parsedData.actionToken ?? parsedData.content?.cardPrivateData?.params?.actionToken ?? "").trim();
      const chatId = String(parsedData.conversationId ?? "").trim();
      const cardId = String(parsedData.outTrackId ?? parsedData.cardInstanceId ?? "").trim();
      if (typeof onApprovalCallback === "function") {
        result = await onApprovalCallback({
          channel: "dingtalk",
          actorId,
          token: actionToken,
          chatId,
          messageId: cardId
        });
      }
    } else if (topic === "/v1.0/im/bot/messages/get") {
      const senderId = String(parsedData.senderStaffId ?? parsedData.senderId ?? "").trim();
      const chatId = String(parsedData.conversationId ?? senderId).trim();
      if (parsedData.sessionWebhook) {
        replySessionWebhooks.set(chatId, String(parsedData.sessionWebhook));
      }
      const contentText = String(parsedData.text?.content ?? "").trim();
      if (typeof onInboundMessage === "function" && contentText) {
        result = await onInboundMessage({
          channel: "dingtalk",
          messageId: String(parsedData.msgId ?? messageId),
          senderId,
          senderName: String(parsedData.senderNick ?? "").trim(),
          chatId,
          chatType: parsedData.conversationType === "2" ? "group" : "p2p",
          text: contentText
        });
      }
    }

    if (ws && ws.readyState === 1 && messageId) {
      ws.send(
        JSON.stringify({
          code: 200,
          headers: { contentType: "application/json", messageId },
          message: "OK",
          data: JSON.stringify(result ?? { ok: true })
        })
      );
    }
  }

  async function sendMessage(outbound) {
    const webhook = replySessionWebhooks.get(outbound.chatId) || `${baseUrl}/v1.0/robot/oToMessages/batchSend`;
    const body = {
      chatId: outbound.chatId,
      msgtype: outbound.buttons?.length ? "actionCard" : "markdown",
      title: redactSecretText(outbound.title || "Equaxis PA", { mode: "full" }),
      text: redactSecretText(String(outbound.text ?? ""), { mode: "full" }),
      ...(outbound.buttons?.length
        ? {
            btns: outbound.buttons.map((b) => {
              if (!isValidOpaqueActionToken(b.actionToken)) {
                throw new Error("Invalid DingTalk actionToken");
              }
              return { title: b.label, actionToken: b.actionToken };
            })
          }
        : {})
    };
    const res = await fetchImpl(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`DingTalk sendMessage failed (${res.status})`);
    return { ok: true, messageId: String(data?.processQueryKey ?? data?.messageId ?? "") };
  }

  async function updateCard(cardId, state) {
    const res = await fetchImpl(`${baseUrl}/v1.0/card/instances`, {
      method: "PUT",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ outTrackId: cardId, state })
    });
    return { ok: res.ok };
  }

  return {
    id: "dingtalk",
    async start() {
      if (!cleanClientId) throw new Error("DingTalk clientId is required");
      stopped = false;
      const wsUrl = await openGatewayEndpoint();
      await new Promise((resolve, reject) => {
        let settled = false;
        const socket = new WebSocketImpl(wsUrl);
        ws = socket;
        attachWsHandlers(socket, {
          onOpen: () => {
            setStatus("connected");
            if (!settled) {
              settled = true;
              resolve();
            }
          },
          onMessage: (raw) => {
            void handleFrame(raw).catch((err) => {
              setStatus("event_error", { error: err instanceof Error ? err.message : String(err) });
            });
          },
          onClose: () => {
            if (ws === socket) ws = null;
            setStatus("stopped");
          },
          onError: (err) => {
            if (!settled) {
              settled = true;
              reject(err instanceof Error ? err : new Error("DingTalk WS error"));
            }
          }
        });
      });
    },
    async stop() {
      stopped = true;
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
    getStatus: () => ({ status, stopped })
  };
}

/**
 * Discord Gateway v10 长连接双向适配器（免公网 IP）：
 * - 完成 Gateway `OP 10 Hello -> OP 2 Identify -> OP 1 Heartbeat` 握手；
 * - 处理 `MESSAGE_CREATE` 与组件按钮 `INTERACTION_CREATE`（`custom_id = ap:<token>`）审批回调。
 */
export function createDiscordGatewayAdapter({
  botToken,
  secretVaultName = "discord.botToken",
  homeDir,
  apiBaseUrl = DEFAULT_DISCORD_API_BASE,
  gatewayUrl = "",
  intents = 33281,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  onInboundMessage,
  onApprovalCallback,
  onStatusChange
} = {}) {
  const baseUrl = String(apiBaseUrl || DEFAULT_DISCORD_API_BASE).replace(/\/+$/, "");
  let ws = null;
  let heartbeatTimer = null;
  let lastSeq = null;
  let status = "idle";

  function resolveToken() {
    if (typeof botToken === "string" && botToken.trim()) return botToken.trim();
    const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
    if (!fromVault) throw new Error(`Discord bot token missing (vault key: ${secretVaultName})`);
    return fromVault;
  }

  function setStatus(next, detail = {}) {
    status = next;
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange({ channel: "discord", status: next, ...detail });
      } catch {
        // catch-ok: observer error must not disrupt Discord gateway
      }
    }
  }

  async function resolveGatewayWsUrl() {
    if (gatewayUrl) return gatewayUrl;
    const token = resolveToken();
    const res = await fetchImpl(`${baseUrl}/gateway/bot`, {
      method: "GET",
      headers: { Authorization: `Bot ${token}` }
    });
    const data = await res.json();
    if (!res.ok || !data?.url) throw new Error(`Discord /gateway/bot failed (${res.status})`);
    return `${String(data.url).replace(/\/+$/, "")}/?v=10&encoding=json`;
  }

  async function handleGatewayPayload(rawData) {
    const text = await decodeWsText(rawData);
    let pkt;
    try {
      pkt = JSON.parse(text);
    } catch {
      // catch-ok: ignore malformed Discord gateway packet
      return;
    }
    if (pkt.s !== null && pkt.s !== undefined) lastSeq = pkt.s;

    // OP 10: Hello -> send OP 2 Identify + start OP 1 Heartbeat
    if (pkt.op === 10) {
      const token = resolveToken();
      const intervalMs = Math.max(5_000, Number(pkt?.d?.heartbeat_interval ?? 41_250));
      if (ws && ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token,
              intents,
              properties: { os: process.platform, browser: "equaxis", device: "equaxis" }
            }
          })
        );
      }
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ op: 1, d: lastSeq }));
        }
      }, intervalMs);
      heartbeatTimer.unref?.();
      return;
    }

    if (pkt.op !== 0) return;

    if (pkt.t === "READY") {
      setStatus("connected");
      return;
    }

    if (pkt.t === "MESSAGE_CREATE") {
      const d = pkt.d ?? {};
      if (d?.author?.bot) return;
      const senderId = String(d?.author?.id ?? "").trim();
      const chatId = String(d?.channel_id ?? "").trim();
      const content = String(d?.content ?? "").trim();
      if (typeof onInboundMessage === "function" && content) {
        await onInboundMessage({
          channel: "discord",
          messageId: String(d.id ?? ""),
          senderId,
          senderName: String(d?.author?.username ?? "").trim(),
          chatId,
          chatType: d?.guild_id ? "group" : "p2p",
          text: content
        });
      }
      return;
    }

    if (pkt.t === "INTERACTION_CREATE" && pkt?.d?.type === 3) {
      const d = pkt.d;
      const actorId = String(d?.member?.user?.id ?? d?.user?.id ?? "").trim();
      const customId = String(d?.data?.custom_id ?? "").trim();
      const chatId = String(d?.channel_id ?? "").trim();
      const messageId = `${chatId}:${String(d?.message?.id ?? "")}`;
      let verdict = null;
      if (typeof onApprovalCallback === "function") {
        verdict = await onApprovalCallback({
          channel: "discord",
          actorId,
          token: customId,
          chatId,
          messageId
        });
      }
      if (d.id && d.token) {
        await fetchImpl(`${baseUrl}/interactions/${encodeURIComponent(d.id)}/${encodeURIComponent(d.token)}/callback`, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            type: 7,
            data: {
              content: verdict?.ok
                ? `✅ 审批已裁决：${verdict.decision === "approve" ? "已允许一次" : "已拒绝"}`
                : `ℹ️ 该审批未执行（${verdict?.reason ?? "already_consumed"}）`,
              components: []
            }
          })
        });
      }
    }
  }

  async function sendMessage(outbound) {
    const token = resolveToken();
    const content = [
      outbound.title ? `**${redactSecretText(outbound.title, { mode: "full" })}**` : "",
      redactSecretText(String(outbound.text ?? ""), { mode: "full" })
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1900);

    const payload = { content };
    if (Array.isArray(outbound.buttons) && outbound.buttons.length > 0) {
      payload.components = [
        {
          type: 1,
          components: outbound.buttons.map((b) => {
            if (!isValidOpaqueActionToken(b.actionToken)) {
              throw new Error("Invalid Discord button actionToken");
            }
            return {
              type: 2,
              style: b.style === "primary" ? 1 : b.style === "danger" ? 4 : 2,
              label: String(b.label ?? "确认").slice(0, 48),
              custom_id: b.actionToken
            };
          })
        }
      ];
    }

    const res = await fetchImpl(`${baseUrl}/channels/${encodeURIComponent(outbound.chatId)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`Discord sendMessage failed (${res.status})`);
    return { ok: true, messageId: `${outbound.chatId}:${String(data?.id ?? "")}` };
  }

  async function updateCard(compositeId, state) {
    const sep = String(compositeId ?? "").lastIndexOf(":");
    if (sep <= 0) return { ok: false };
    const channelId = compositeId.slice(0, sep);
    const msgId = compositeId.slice(sep + 1);
    const token = resolveToken();
    const res = await fetchImpl(
      `${baseUrl}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(msgId)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json; charset=utf-8"
        },
        body: JSON.stringify({
          content:
            state?.status === "resolved"
              ? `✅ 已裁决：${state.decision}（${state.consumedChannel ?? "discord"}）`
              : `ℹ️ 审批已由 ${state?.consumedChannel ?? "其他终端"} 处理。`,
          components: []
        })
      }
    );
    return { ok: res.ok };
  }

  return {
    id: "discord",
    async start() {
      const wsUrl = await resolveGatewayWsUrl();
      await new Promise((resolve, reject) => {
        let settled = false;
        const socket = new WebSocketImpl(wsUrl);
        ws = socket;
        attachWsHandlers(socket, {
          onOpen: () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          },
          onMessage: (raw) => {
            void handleGatewayPayload(raw).catch((err) => {
              setStatus("event_error", { error: err instanceof Error ? err.message : String(err) });
            });
          },
          onClose: () => {
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
            if (ws === socket) ws = null;
            setStatus("stopped");
          },
          onError: (err) => {
            if (!settled) {
              settled = true;
              reject(err instanceof Error ? err : new Error("Discord WS error"));
            }
          }
        });
      });
    },
    async stop() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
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
    getStatus: () => ({ status, lastSeq })
  };
}
