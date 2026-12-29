import { redactSecretText } from "#protocol/secrets";
import { sanitizeEquaxisDeepLink } from "../personal/feishu-notify.mjs";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_FEISHU_API_BASE = "https://open.feishu.cn";
const MAX_SEEN_EVENT_IDS = 512;

// --- Pure-JS Feishu pbbp2.Frame protobuf wire codec (zero external SDK dependency) ---

function encodeVarint(value) {
  let n = BigInt(value ?? 0);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, nextOffset: pos };
    shift += 7n;
    if (shift > 64n) throw new Error("Protobuf varint overflow");
  }
  throw new Error("Truncated protobuf varint");
}

function encodeBytesField(fieldNumber, dataBuf) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(dataBuf.length);
  return Buffer.concat([tag, len, dataBuf]);
}

function encodeStringField(fieldNumber, text) {
  if (!text) return Buffer.alloc(0);
  return encodeBytesField(fieldNumber, Buffer.from(String(text), "utf8"));
}

function encodeVarintField(fieldNumber, val) {
  const n = BigInt(val ?? 0);
  if (n === 0n) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(n)]);
}

/** 编码飞书长连接 `pbbp2.Frame` 二进制帧。 */
export function encodeFeishuWsFrame({
  seqId = 0,
  logId = 0,
  service = 0,
  method = 0,
  headers = [],
  payloadEncoding = "",
  payloadType = "",
  payload = Buffer.alloc(0)
} = {}) {
  const parts = [
    encodeVarintField(1, seqId),
    encodeVarintField(2, logId),
    encodeVarintField(3, service),
    encodeVarintField(4, method)
  ];
  for (const h of headers) {
    if (!h || typeof h.key !== "string") continue;
    const hBuf = Buffer.concat([
      encodeStringField(1, h.key),
      encodeStringField(2, String(h.value ?? ""))
    ]);
    parts.push(encodeBytesField(5, hBuf));
  }
  if (payloadEncoding) parts.push(encodeStringField(6, payloadEncoding));
  if (payloadType) parts.push(encodeStringField(7, payloadType));
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : payload instanceof Uint8Array
        ? Buffer.from(payload)
        : Buffer.alloc(0);
  if (payloadBuf.length > 0) parts.push(encodeBytesField(8, payloadBuf));
  return Buffer.concat(parts);
}

/** 解码飞书长连接 `pbbp2.Frame` 二进制帧。 */
export function decodeFeishuWsFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: "",
    payloadType: "",
    payload: Buffer.alloc(0)
  };
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.nextOffset;
    const tag = Number(tagRes.value);
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;

    if (wireType === 0) {
      const valRes = decodeVarint(buf, pos);
      pos = valRes.nextOffset;
      if (fieldNumber === 1) frame.seqId = valRes.value;
      else if (fieldNumber === 2) frame.logId = valRes.value;
      else if (fieldNumber === 3) frame.service = Number(valRes.value);
      else if (fieldNumber === 4) frame.method = Number(valRes.value);
    } else if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.nextOffset;
      const len = Number(lenRes.value);
      if (pos + len > buf.length) throw new Error("Truncated protobuf field");
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNumber === 5) {
        let hp = 0;
        let key = "";
        let value = "";
        while (hp < slice.length) {
          const hTag = decodeVarint(slice, hp);
          hp = hTag.nextOffset;
          const hField = Number(hTag.value) >>> 3;
          const hWire = Number(hTag.value) & 7;
          if (hWire !== 2) break;
          const hLen = decodeVarint(slice, hp);
          hp = hLen.nextOffset;
          const hVal = slice.subarray(hp, hp + Number(hLen.value)).toString("utf8");
          hp += Number(hLen.value);
          if (hField === 1) key = hVal;
          else if (hField === 2) value = hVal;
        }
        frame.headers.push({ key, value });
      } else if (fieldNumber === 6) {
        frame.payloadEncoding = slice.toString("utf8");
      } else if (fieldNumber === 7) {
        frame.payloadType = slice.toString("utf8");
      } else if (fieldNumber === 8) {
        frame.payload = Buffer.from(slice);
      }
    } else {
      throw new Error(`Unsupported protobuf wireType: ${wireType}`);
    }
  }
  return frame;
}

/** 构造带 Opaque Action Token 按钮的飞书交互卡片（审批按钮回调不经由 LLM）。 */
export function buildFeishuInteractiveCard({
  title = "Equaxis PA",
  text = "",
  deepLink = "",
  buttons = [],
  template = "blue"
} = {}) {
  const safeTitle = redactSecretText(String(title || "Equaxis PA").trim(), { mode: "full" }).slice(0, 120);
  const safeText = redactSecretText(String(text || "").trim(), { mode: "full" }).slice(0, 3600);
  const safeLink = sanitizeEquaxisDeepLink(deepLink);
  const elements = [];
  if (safeText) {
    elements.push({ tag: "markdown", content: safeText });
  }
  if (Array.isArray(buttons) && buttons.length > 0) {
    elements.push({
      tag: "action",
      actions: buttons.map((btn) => ({
        tag: "button",
        type: btn.style === "primary" ? "primary" : btn.style === "danger" ? "danger" : "default",
        text: { tag: "plain_text", content: String(btn.label ?? "确认").slice(0, 48) },
        value: { actionToken: String(btn.actionToken ?? "") }
      }))
    });
  }
  if (safeLink) {
    elements.push({ tag: "markdown", content: `[在 Equaxis 中打开](${safeLink})` });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: "plain_text", content: safeTitle }
    },
    elements
  };
}

function parseFeishuMessageContent(msgType, rawContent) {
  let parsed = {};
  if (typeof rawContent === "string" && rawContent.trim()) {
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      // catch-ok: fallback raw string when Feishu content is non-JSON plain text
      parsed = { text: rawContent };
    }
  } else if (rawContent && typeof rawContent === "object") {
    parsed = rawContent;
  }

  const type = String(msgType ?? "text").toLowerCase();
  if (type === "text") {
    return { text: String(parsed.text ?? "").trim(), attachments: [] };
  }
  if (type === "image") {
    const key = String(parsed.image_key ?? "").trim();
    return { text: "", attachments: key ? [{ kind: "image", fileKey: key, name: `${key}.png` }] : [] };
  }
  if (type === "file") {
    const key = String(parsed.file_key ?? "").trim();
    const name = String(parsed.file_name ?? key).trim();
    return { text: "", attachments: key ? [{ kind: "file", fileKey: key, name }] : [] };
  }
  if (type === "audio") {
    const key = String(parsed.file_key ?? "").trim();
    return { text: "", attachments: key ? [{ kind: "audio", fileKey: key, name: `${key}.opus` }] : [] };
  }
  return { text: String(parsed.text ?? "").trim(), attachments: [] };
}

/**
 * 飞书官方 WebSocket 长连接双向适配器（免公网 IP / 免内网穿透）：
 * - 通过 `/callback/ws/endpoint` 申请长连接 WSS 端点并支持 `pbbp2.Frame` 二进制与 JSON 帧双解码；
 * - 支持 `im.message.receive_v1`（文本/图片/文件/语音转写 + `event_id` 幂等去重）与 `card.action.trigger` 不透明审批回调；
 * - 自动维护 `tenant_access_token` 缓存、心跳保活与指数退避断线重连。
 */
export function createFeishuWsAdapter({
  appId,
  appSecret,
  secretVaultName = "feishu.appSecret",
  homeDir,
  apiBaseUrl = DEFAULT_FEISHU_API_BASE,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  transcribeAudio,
  onInboundMessage,
  onApprovalCallback,
  onStatusChange,
  heartbeatMs = 30_000,
  reconnectBaseMs = 500,
  maxReconnectMs = 30_000
} = {}) {
  const cleanAppId = String(appId ?? "").trim();
  const baseUrl = String(apiBaseUrl || DEFAULT_FEISHU_API_BASE).replace(/\/+$/, "");

  let ws = null;
  let stopped = true;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let reconnectAttempts = 0;
  let status = "idle";
  let tokenCache = { token: "", expiresAtMs: 0 };
  const seenEventIds = [];
  const seenEventSet = new Set();

  function resolveAppSecret() {
    if (typeof appSecret === "string" && appSecret.trim()) return appSecret.trim();
    const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
    if (!fromVault) {
      throw new Error(`Feishu AppSecret missing (vault key: ${secretVaultName})`);
    }
    return fromVault;
  }

  function setStatus(next, detail = {}) {
    status = next;
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange({ channel: "feishu", status: next, ...detail });
      } catch {
        // catch-ok: status observer errors must not break adapter lifecycle
      }
    }
  }

  function rememberEventId(eventId) {
    const clean = String(eventId ?? "").trim();
    if (!clean) return true;
    if (seenEventSet.has(clean)) return false;
    seenEventSet.add(clean);
    seenEventIds.push(clean);
    while (seenEventIds.length > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.shift();
      if (oldest) seenEventSet.delete(oldest);
    }
    return true;
  }

  async function getTenantAccessToken() {
    const now = Date.now();
    if (tokenCache.token && tokenCache.expiresAtMs - 60_000 > now) {
      return tokenCache.token;
    }
    const secret = resolveAppSecret();
    const res = await fetchImpl(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: cleanAppId, app_secret: secret })
    });
    const data = await res.json();
    if (!res.ok || (data?.code !== undefined && data.code !== 0) || !data?.tenant_access_token) {
      throw new Error(`Feishu tenant_access_token failed (code=${data?.code ?? res.status})`);
    }
    const ttlSec = Math.max(120, Number(data.expire ?? 7200));
    tokenCache = {
      token: String(data.tenant_access_token),
      expiresAtMs: now + ttlSec * 1000
    };
    return tokenCache.token;
  }

  async function fetchWsEndpoint() {
    const secret = resolveAppSecret();
    const res = await fetchImpl(`${baseUrl}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ AppID: cleanAppId, AppSecret: secret })
    });
    const data = await res.json();
    const wsUrl = data?.data?.URL ?? data?.data?.url ?? data?.URL ?? data?.url;
    if (!res.ok || !wsUrl) {
      throw new Error(`Feishu WS endpoint handshake failed (code=${data?.code ?? res.status})`);
    }
    return {
      url: String(wsUrl),
      pingIntervalMs: Number(data?.data?.ClientConfig?.PingInterval ?? 0) * 1000 || heartbeatMs
    };
  }

  async function handleEventPayload(payloadObj) {
    const eventId = payloadObj?.header?.event_id ?? payloadObj?.event_id ?? "";
    const eventType = payloadObj?.header?.event_type ?? payloadObj?.type ?? "";
    if (!rememberEventId(eventId)) {
      return { ok: true, duplicate: true };
    }

    // 1. 交互卡片审批按钮回调（不经过 LLM）
    if (eventType === "card.action.trigger") {
      const ev = payloadObj?.event ?? payloadObj;
      const actorId = String(ev?.operator?.open_id ?? ev?.open_id ?? "").trim();
      const actionToken = String(ev?.action?.value?.actionToken ?? ev?.action?.value?.token ?? "").trim();
      const chatId = String(ev?.context?.open_chat_id ?? ev?.open_chat_id ?? "").trim();
      const messageId = String(ev?.context?.open_message_id ?? ev?.open_message_id ?? "").trim();
      if (typeof onApprovalCallback === "function") {
        return await onApprovalCallback({
          channel: "feishu",
          actorId,
          token: actionToken,
          chatId,
          messageId
        });
      }
      return { ok: true };
    }

    // 2. 双向消息事件（文本/图片/文件/语音）
    if (eventType === "im.message.receive_v1") {
      const ev = payloadObj?.event ?? payloadObj;
      const senderId = String(ev?.sender?.sender_id?.open_id ?? ev?.sender?.open_id ?? "").trim();
      const msg = ev?.message ?? {};
      const chatId = String(msg?.chat_id ?? "").trim();
      const messageId = String(msg?.message_id ?? "").trim();
      const chatType = msg?.chat_type === "group" ? "group" : "p2p";
      const parsed = parseFeishuMessageContent(msg?.message_type, msg?.content);
      let text = parsed.text;
      const attachments = [...parsed.attachments];

      if (
        String(msg?.message_type ?? "").toLowerCase() === "audio" &&
        attachments.length > 0 &&
        typeof transcribeAudio === "function"
      ) {
        try {
          const transcript = await transcribeAudio({
            channel: "feishu",
            messageId,
            fileKey: attachments[0].fileKey
          });
          if (typeof transcript === "string" && transcript.trim()) {
            attachments[0] = { ...attachments[0], transcript: transcript.trim() };
            text = transcript.trim();
          }
        } catch {
          // catch-ok: audio transcription failure preserves raw audio attachment without dropping event
        }
      }

      if (typeof onInboundMessage === "function") {
        return await onInboundMessage({
          channel: "feishu",
          messageId,
          senderId,
          senderName: String(ev?.sender?.sender_id?.union_id ?? "").trim(),
          chatId,
          chatType,
          text,
          attachments
        });
      }
    }
    return { ok: true };
  }

  async function onRawWsData(rawData) {
    let payloadObj = null;
    let binaryFrame = null;

    if (typeof rawData === "string") {
      try {
        payloadObj = JSON.parse(rawData);
      } catch {
        // catch-ok: ignore malformed text WS keepalive frames
        return;
      }
    } else {
      const buf =
        typeof Blob !== "undefined" && rawData instanceof Blob
          ? Buffer.from(await rawData.arrayBuffer())
          : rawData instanceof ArrayBuffer
            ? Buffer.from(rawData)
            : ArrayBuffer.isView(rawData)
              ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength)
              : Buffer.from(rawData);
      // 优先探测 JSON 缓冲，否则按官方 pbbp2.Frame 二进制解码
      if (buf.length > 0 && buf[0] === 0x7b) {
        try {
          payloadObj = JSON.parse(buf.toString("utf8"));
        } catch {
          // catch-ok: fallback to pbbp2 protobuf decoding when buffer starts with 0x7b
        }
      }
      if (!payloadObj) {
        binaryFrame = decodeFeishuWsFrame(buf);
        if (binaryFrame.method === 0) return; // control/pong frame
        if (binaryFrame.payload.length === 0) return;
        payloadObj = JSON.parse(binaryFrame.payload.toString("utf8"));
      }
    }

    const res = await handleEventPayload(payloadObj);

    if (binaryFrame && ws && ws.readyState === 1) {
      const ackPayload = Buffer.from(JSON.stringify({ code: 200, data: res ?? {} }), "utf8");
      const ack = encodeFeishuWsFrame({
        seqId: binaryFrame.seqId,
        logId: binaryFrame.logId,
        service: binaryFrame.service,
        method: binaryFrame.method,
        headers: binaryFrame.headers,
        payload: ackPayload
      });
      ws.send(ack);
    }
  }

  function clearTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    reconnectAttempts += 1;
    const delay = Math.min(maxReconnectMs, reconnectBaseMs * Math.pow(2, Math.min(reconnectAttempts - 1, 6)));
    setStatus("reconnecting", { attempt: reconnectAttempts, delayMs: delay });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectOnce();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function connectOnce() {
    if (stopped) return;
    if (typeof WebSocketImpl !== "function") {
      throw new Error("WebSocket implementation is unavailable");
    }
    setStatus("connecting");
    let endpoint;
    try {
      endpoint = await fetchWsEndpoint();
    } catch (err) {
      setStatus("error", { error: err instanceof Error ? err.message : String(err) });
      scheduleReconnect();
      return;
    }
    if (stopped) return;

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const socket = new WebSocketImpl(endpoint.url);
      if ("binaryType" in socket) {
        socket.binaryType = "arraybuffer";
      }
      ws = socket;

      const onOpen = () => {
        reconnectAttempts = 0;
        setStatus("connected");
        clearTimers();
        heartbeatTimer = setInterval(() => {
          if (ws && ws.readyState === 1) {
            const ping = encodeFeishuWsFrame({
              method: 0,
              headers: [{ key: "type", value: "ping" }]
            });
            try {
              ws.send(ping);
            } catch {
              // catch-ok: socket close handler triggers reconnect on broken pipe
            }
          }
        }, Math.max(5_000, endpoint.pingIntervalMs));
        heartbeatTimer.unref?.();
        done();
      };

      const onMessage = (evt) => {
        const data = evt && typeof evt === "object" && "data" in evt ? evt.data : evt;
        void onRawWsData(data).catch((err) => {
          setStatus("event_error", { error: err instanceof Error ? err.message : String(err) });
        });
      };

      const onClose = () => {
        clearTimers();
        if (ws === socket) ws = null;
        if (!stopped) {
          scheduleReconnect();
        } else {
          setStatus("stopped");
        }
        done();
      };

      const onError = () => {
        done();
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
  }

  async function sendMessage(outbound) {
    const token = await getTenantAccessToken();
    const hasCard = Boolean(outbound.title || (Array.isArray(outbound.buttons) && outbound.buttons.length > 0) || outbound.deepLink);
    const msgType = hasCard ? "interactive" : "text";
    const content = hasCard
      ? JSON.stringify(
          buildFeishuInteractiveCard({
            title: outbound.title || "Equaxis PA",
            text: outbound.text,
            deepLink: outbound.deepLink,
            buttons: outbound.buttons,
            template: outbound.buttons?.length ? "orange" : "blue"
          })
        )
      : JSON.stringify({ text: String(outbound.text ?? "") });

    const res = await fetchImpl(`${baseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({
        receive_id: outbound.chatId,
        msg_type: msgType,
        content
      })
    });
    const data = await res.json();
    if (!res.ok || (data?.code !== undefined && data.code !== 0)) {
      throw new Error(`Feishu sendMessage failed (code=${data?.code ?? res.status})`);
    }
    return {
      ok: true,
      messageId: String(data?.data?.message_id ?? "")
    };
  }

  async function updateCard(messageId, state) {
    const cleanId = String(messageId ?? "").trim();
    if (!cleanId) return { ok: false };
    const token = await getTenantAccessToken();
    const isResolved = state?.status === "resolved";
    const summaryText = isResolved
      ? `✅ 已处理：${state.decision === "approve" ? "已允许一次" : "已拒绝"}（操作端：${state.consumedChannel ?? "feishu"}）`
      : `ℹ️ 该审批已由 ${state?.consumedChannel ?? "其他终端"} 处理完成，无需重复操作。`;

    const card = buildFeishuInteractiveCard({
      title: isResolved ? "高危审批已裁决" : "高危审批已失效",
      text: summaryText,
      template: isResolved ? (state.decision === "approve" ? "green" : "grey") : "grey"
    });

    const res = await fetchImpl(`${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({ content: JSON.stringify(card) })
    });
    const data = await res.json();
    return { ok: Boolean(res.ok && (data?.code === undefined || data.code === 0)) };
  }

  return {
    id: "feishu",
    async start() {
      if (!cleanAppId) throw new Error("Feishu appId is required");
      stopped = false;
      await connectOnce();
    },
    async stop() {
      stopped = true;
      clearTimers();
      if (ws) {
        try {
          ws.close();
        } catch {
          // catch-ok: closing already-closed socket on stop is benign
        }
        ws = null;
      }
      setStatus("stopped");
    },
    sendMessage,
    updateCard,
    handleEventPayload,
    getStatus: () => ({ status, reconnectAttempts })
  };
}
