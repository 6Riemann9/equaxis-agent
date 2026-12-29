import { isValidOpaqueActionToken } from "#protocol/channel-gateway";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_QQBOT_AUTH_BASE = "https://bots.qq.com";
const DEFAULT_QQBOT_API_BASE = "https://api.sgroup.qq.com";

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
 * 腾讯 QQ 官方开放平台机器人（OpenAPI v2 + WebSocket 长连接网关）：
 * - 免公网 IP / 免第三方风险协议；
 * - 完成 `getAppAccessToken` -> `GET /gateway` -> `OP 10 Hello` -> `OP 2 Identify` -> `OP 1 Heartbeat`；
 * - 支持 `C2C_MESSAGE_CREATE`（私聊）、`GROUP_AT_MESSAGE_CREATE`（群 @）与 `INTERACTION_CREATE` 审批按钮回调。
 */
export function createQqBotAdapter({
  appId,
  clientSecret,
  secretVaultName = "qqbot.clientSecret",
  homeDir,
  authBaseUrl = DEFAULT_QQBOT_AUTH_BASE,
  apiBaseUrl = DEFAULT_QQBOT_API_BASE,
  intents = (1 << 25) | (1 << 30),
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  onInboundMessage,
  onApprovalCallback,
  onStatusChange
} = {}) {
  const cleanAppId = String(appId ?? "").trim();
  const cleanAuthBase = String(authBaseUrl || DEFAULT_QQBOT_AUTH_BASE).replace(/\/+$/, "");
  const cleanApiBase = String(apiBaseUrl || DEFAULT_QQBOT_API_BASE).replace(/\/+$/, "");
  let ws = null;
  let heartbeatTimer = null;
  let lastSeq = null;
  let status = "idle";
  let tokenCache = { token: "", expiresAtMs: 0 };

  function resolveSecret() {
    if (typeof clientSecret === "string" && clientSecret.trim()) return clientSecret.trim();
    const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
    if (!fromVault) throw new Error(`QQ Bot clientSecret missing (vault key: ${secretVaultName})`);
    return fromVault;
  }

  function setStatus(next, detail = {}) {
    status = next;
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange({ channel: "qqbot", status: next, ...detail });
      } catch {
        // catch-ok: observer errors must not interrupt QQ Bot gateway
      }
    }
  }

  async function getAccessToken() {
    const now = Date.now();
    if (tokenCache.token && tokenCache.expiresAtMs - 60_000 > now) return tokenCache.token;
    const secret = resolveSecret();
    const res = await fetchImpl(`${cleanAuthBase}/app/getAppAccessToken`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ appId: cleanAppId, clientSecret: secret })
    });
    const data = await res.json();
    if (!res.ok || !data?.access_token) {
      throw new Error(`QQ Bot getAppAccessToken failed (${res.status})`);
    }
    tokenCache = {
      token: String(data.access_token),
      expiresAtMs: now + Math.max(120, Number(data.expires_in ?? 7200)) * 1000
    };
    return tokenCache.token;
  }

  async function getGatewayUrl() {
    const token = await getAccessToken();
    const res = await fetchImpl(`${cleanApiBase}/gateway`, {
      method: "GET",
      headers: { Authorization: `QQBot ${token}` }
    });
    const data = await res.json();
    if (!res.ok || !data?.url) throw new Error(`QQ Bot /gateway failed (${res.status})`);
    return String(data.url);
  }

  async function handlePacket(rawData) {
    const text = await decodeWsText(rawData);
    let pkt;
    try {
      pkt = JSON.parse(text);
    } catch {
      // catch-ok: ignore malformed QQ gateway frame
      return;
    }
    if (pkt.s !== null && pkt.s !== undefined) lastSeq = pkt.s;

    if (pkt.op === 10) {
      const token = await getAccessToken();
      const intervalMs = Math.max(5_000, Number(pkt?.d?.heartbeat_interval ?? 45_000));
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ op: 2, d: { token: `QQBot ${token}`, intents, shard: [0, 1] } }));
      }
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op: 1, d: lastSeq }));
      }, intervalMs);
      heartbeatTimer.unref?.();
      return;
    }

    if (pkt.op !== 0) return;
    if (pkt.t === "READY") {
      setStatus("connected");
      return;
    }

    if (pkt.t === "C2C_MESSAGE_CREATE" || pkt.t === "GROUP_AT_MESSAGE_CREATE") {
      const d = pkt.d ?? {};
      const isGroup = pkt.t === "GROUP_AT_MESSAGE_CREATE";
      const senderId = String(d?.author?.user_openid ?? d?.author?.member_openid ?? d?.author?.id ?? "").trim();
      const chatId = isGroup ? `group:${String(d.group_openid ?? "").trim()}` : `c2c:${senderId}`;
      const content = String(d.content ?? "").trim();
      if (typeof onInboundMessage === "function" && content) {
        await onInboundMessage({
          channel: "qqbot",
          messageId: String(d.id ?? ""),
          senderId,
          chatId,
          chatType: isGroup ? "group" : "p2p",
          text: content
        });
      }
      return;
    }

    if (pkt.t === "INTERACTION_CREATE") {
      const d = pkt.d ?? {};
      const actorId = String(d?.user_openid ?? d?.group_member_openid ?? "").trim();
      const actionToken = String(d?.data?.resolved?.button_data ?? "").trim();
      const chatId = d?.group_openid ? `group:${d.group_openid}` : `c2c:${actorId}`;
      let verdict = null;
      if (typeof onApprovalCallback === "function") {
        verdict = await onApprovalCallback({
          channel: "qqbot",
          actorId,
          token: actionToken,
          chatId,
          messageId: String(d.id ?? "")
        });
      }
      if (d.id) {
        const token = await getAccessToken();
        await fetchImpl(`${cleanApiBase}/interactions/${encodeURIComponent(d.id)}`, {
          method: "PUT",
          headers: {
            Authorization: `QQBot ${token}`,
            "Content-Type": "application/json; charset=utf-8"
          },
          body: JSON.stringify({ code: verdict?.ok ? 0 : 1 })
        });
      }
    }
  }

  async function sendMessage(outbound) {
    const token = await getAccessToken();
    const rawChat = String(outbound.chatId ?? "");
    const isGroup = rawChat.startsWith("group:");
    const openid = rawChat.replace(/^(?:group|c2c):/, "");
    const endpoint = isGroup
      ? `${cleanApiBase}/v2/groups/${encodeURIComponent(openid)}/messages`
      : `${cleanApiBase}/v2/users/${encodeURIComponent(openid)}/messages`;

    const content = redactSecretText(
      outbound.title ? `${outbound.title}\n${outbound.text}` : String(outbound.text ?? ""),
      { mode: "full" }
    ).slice(0, 2000);

    const payload = {
      content,
      msg_type: outbound.buttons?.length ? 2 : 0,
      ...(outbound.replyToMessageId ? { msg_id: outbound.replyToMessageId } : {}),
      ...(outbound.buttons?.length
        ? {
            keyboard: {
              content: {
                rows: [
                  {
                    buttons: outbound.buttons.map((b, idx) => {
                      if (!isValidOpaqueActionToken(b.actionToken)) {
                        throw new Error("Invalid QQ Bot button actionToken");
                      }
                      return {
                        id: String(idx + 1),
                        render_data: { label: String(b.label ?? "确认").slice(0, 24), style: b.style === "primary" ? 1 : 0 },
                        action: { type: 1, permission: { type: 2 }, data: b.actionToken }
                      };
                    })
                  }
                ]
              }
            }
          }
        : {})
    };

    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `QQBot ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`QQ Bot sendMessage failed (${res.status})`);
    return { ok: true, messageId: String(data?.id ?? "") };
  }

  return {
    id: "qqbot",
    async start() {
      if (!cleanAppId) throw new Error("QQ Bot appId is required");
      const url = await getGatewayUrl();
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
          void handlePacket(data).catch((err) => {
            setStatus("event_error", { error: err instanceof Error ? err.message : String(err) });
          });
        };
        const onClose = () => {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (ws === socket) ws = null;
          setStatus("stopped");
        };
        const onError = (err) => {
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error("QQ Bot WS error"));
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
    async updateCard() {
      return { ok: true };
    },
    getStatus: () => ({ status, lastSeq })
  };
}
