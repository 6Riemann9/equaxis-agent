import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_WS_MESSAGE_BYTES = 4 * 1024 * 1024;

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

/**
 * 零外部依赖的 RFC 6455 WebSocket 服务端升级封装（供 Local/VPS 自托管 PA Relay 使用）。
 * 兼容标准 Browser / Node WebSocket `send()` / `close()` / EventEmitter 事件模型。
 */
export function upgradeToWebSocket(req, socket, head, { maxMessageBytes = DEFAULT_MAX_WS_MESSAGE_BYTES } = {}) {
  const maxBytes = Math.max(1024, Number(maxMessageBytes) || DEFAULT_MAX_WS_MESSAGE_BYTES);
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key.trim()) {
    socket.destroy();
    return null;
  }

  const accept = crypto
    .createHash("sha1")
    .update(key.trim() + WS_MAGIC)
    .digest("base64");

  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    ""
  ].join("\r\n");

  socket.write(headers);
  socket.setNoDelay?.(true);

  const emitter = new EventEmitter();
  let closed = false;
  let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];
  let fragBytes = 0;

  const truncateCloseReason = (reason, maxBytes = 123) => {
    const buf = Buffer.from(String(reason ?? ""), "utf8");
    if (buf.length <= maxBytes) return buf;
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    return buf.subarray(0, end);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    buffer = Buffer.alloc(0);
    fragOpcode = 0;
    fragChunks = [];
    fragBytes = 0;
    emitter.readyState = 3;
    emitter.emit("close");
  };

  emitter.readyState = 1;
  emitter.send = (text) => {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      const buf = Buffer.from(String(text), "utf8");
      socket.write(encodeWsFrame(0x1, buf));
      return true;
    } catch {
      // catch-ok: 发送失败时底层 socket 即将触发 close 回收连接
      return false;
    }
  };
  emitter.close = (code = 1000, reason = "") => {
    if (closed) return;
    try {
      const reasonBuf = truncateCloseReason(reason, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      socket.write(encodeWsFrame(0x8, body));
      socket.end();
    } catch {
      // catch-ok: 关闭阶段对端可能已强制断开，直接清理即可
      socket.destroy();
    }
    cleanup();
  };

  const pump = () => {
    while (!closed && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0) {
        emitter.close(1002, "Reserved RSV bits must be 0");
        return;
      }
      if (!masked) {
        // RFC 6455 §5.1：服务端收到未掩码的客户端帧必须以 1002 Protocol Error 关闭连接
        emitter.close(1002, "Client frames must be masked");
        return;
      }
      const isControl = (opcode & 0x08) !== 0;
      const isValidOpcode =
        opcode === 0x0 ||
        opcode === 0x1 ||
        opcode === 0x2 ||
        opcode === 0x8 ||
        opcode === 0x9 ||
        opcode === 0x0a;
      if (!isValidOpcode) {
        emitter.close(1002, "Reserved opcode");
        return;
      }
      let payloadLen = b1 & 0x7f;
      if (isControl && (!fin || payloadLen > 125)) {
        emitter.close(1002, "Invalid control frame");
        return;
      }
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const bigLen = buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(maxBytes)) {
          emitter.close(1009, "Payload too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }
      if (payloadLen > maxBytes) {
        emitter.close(1009, "Payload too large");
        return;
      }

      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      buffer.copy(payload, 0, offset, offset + payloadLen);
      if (masked) {
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] ^= buffer[maskOffset + (i & 3)];
        }
      }
      buffer = buffer.subarray(offset + payloadLen);

      if (opcode === 0x8) {
        emitter.close(1000, "");
        return;
      }
      if (opcode === 0x9) {
        if (!closed && socket.writable) socket.write(encodeWsFrame(0x0a, payload));
        continue;
      }
      if (opcode === 0x0a) continue;

      if (opcode !== 0x0) {
        if (fragOpcode !== 0) {
          emitter.close(1002, "Unexpected data frame during fragmentation");
          return;
        }
        fragOpcode = opcode;
        fragChunks = [payload];
        fragBytes = payload.length;
      } else {
        if (fragOpcode === 0) {
          emitter.close(1002, "Unexpected continuation frame");
          return;
        }
        if (fragBytes + payload.length > maxBytes) {
          fragOpcode = 0;
          fragChunks = [];
          fragBytes = 0;
          emitter.close(1009, "Fragmented message too large");
          return;
        }
        fragChunks.push(payload);
        fragBytes += payload.length;
      }

      if (fin) {
        const completedOpcode = fragOpcode;
        const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
        fragOpcode = 0;
        fragChunks = [];
        fragBytes = 0;
        if (completedOpcode === 0x1 || completedOpcode === 0x2) {
          emitter.emit("message", full.toString("utf8"));
        }
      }
    }
  };

  socket.on("data", (chunk) => {
    if (closed) return;
    if (buffer.length + chunk.length > maxBytes + 64 * 1024) {
      buffer = Buffer.alloc(0);
      emitter.close(1009, "Receive buffer limit exceeded");
      return;
    }
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    pump();
  });
  socket.on("close", cleanup);
  socket.on("end", cleanup);
  socket.on("error", cleanup);

  if (buffer.length > 0) pump();
  return emitter;
}
