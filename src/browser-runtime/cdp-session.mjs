import { spawnSync as nodeSpawnSync } from "node:child_process";
import { clampInt } from "./policy.mjs";

export const MAX_BUFFER_ITEMS = 200;

function decodeWsMessageData(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data ?? "");
}

/**
 * 轻量 Chrome DevTools Protocol WebSocket 客户端，零第三方依赖。
 */
export class CdpSession {
  constructor(wsUrl, options = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.defaultTimeoutMs = clampInt(options.timeoutMs, 1000, 120000, 15000);
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.closeListeners = new Set();
    this.closed = false;
  }

  get isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1 && !this.closed);
  }

  async connect(timeoutMs = this.defaultTimeoutMs) {
    if (typeof this.WebSocketImpl !== "function") {
      throw new Error("WebSocket implementation is unavailable in this Node runtime");
    }
    if (this.isOpen) return;

    await new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      this.closed = false;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // catch-ok: 连接超时后关闭尚未就绪 WebSocket 的幂等清理异常可安全忽略
        }
        reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const handleOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const handleMessage = (evOrRaw) => {
        const rawData = evOrRaw && typeof evOrRaw === "object" && "data" in evOrRaw ? evOrRaw.data : evOrRaw;
        let msg;
        try {
          msg = JSON.parse(decodeWsMessageData(rawData));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? ""}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
          return;
        }
        if (typeof msg.method === "string") {
          const set = this.eventListeners.get(msg.method);
          if (set) {
            for (const fn of [...set]) {
              try {
                fn(msg.params ?? {});
              } catch {
                // catch-ok: 单个 CDP 事件监听器异常不应影响其他监听器分发
              }
            }
          }
        }
      };

      const handleError = (errEvent) => {
        const msg =
          errEvent?.message ||
          errEvent?.error?.message ||
          "CDP WebSocket connection error";
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(msg));
        }
      };

      const handleClose = () => {
        this.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("CDP WebSocket closed before connecting"));
        }
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("CDP session closed"));
        }
        this.pending.clear();
        for (const fn of [...this.closeListeners]) {
          try {
            fn();
          } catch {
            // catch-ok: WebSocket 关闭回调异常不应阻塞其余 close 监听器执行
          }
        }
      };

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", handleOpen);
        ws.addEventListener("message", handleMessage);
        ws.addEventListener("error", handleError);
        ws.addEventListener("close", handleClose);
      } else if (typeof ws.on === "function") {
        ws.on("open", handleOpen);
        ws.on("message", handleMessage);
        ws.on("error", handleError);
        ws.on("close", handleClose);
      } else {
        clearTimeout(timer);
        reject(new Error("Unsupported WebSocket interface (missing addEventListener/on)"));
      }
    });
  }

  on(method, listener) {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  onClose(listener) {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async send(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      throw new Error("CDP session is not connected");
    }
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close() {
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP session closed"));
    }
    this.pending.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // catch-ok: 关闭底层 CDP WebSocket 时的幂等异常安全忽略
      }
      this.ws = null;
    }
  }
}

export function resolveKeyDescriptor(rawKey) {
  const key = String(rawKey ?? "").trim();
  const special = {
    Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
    Tab: { key: "Tab", code: "Tab", keyCode: 9 },
    Escape: { key: "Escape", code: "Escape", keyCode: 27 },
    Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
    Delete: { key: "Delete", code: "Delete", keyCode: 46 },
    Space: { key: " ", code: "Space", keyCode: 32, text: " " },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 }
  };
  if (special[key]) return special[key];
  if (key.length === 1) {
    const upper = key.toUpperCase();
    return {
      key,
      code: /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(key) ? `Digit${key}` : key,
      keyCode: upper.charCodeAt(0),
      text: key
    };
  }
  return { key, code: key, keyCode: 0 };
}

export function killProcessSafe(child) {
  if (!child || child.killed) return;
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    // Windows 下必须先对存活父 PID 执行 taskkill /T /F 清理整棵浏览器进程树（GPU/Renderer），
    // 再调用 child.kill()，防止父进程先退出导致孤儿进程残留。
    try {
      nodeSpawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 1500
      });
    } catch {
      // catch-ok: Windows 兜底清理进程树失败不影响后续 child.kill()
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // catch-ok: 托管浏览器子进程已退出时发送 SIGTERM 失败可安全忽略
  }
}

export function pushBounded(arr, item, maxItems = MAX_BUFFER_ITEMS) {
  arr.push(item);
  if (arr.length > maxItems) {
    arr.splice(0, arr.length - maxItems);
  }
}
