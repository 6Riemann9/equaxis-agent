import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function encodeMessage(payload) {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function fileUri(filePath) {
  const raw = String(filePath ?? "");
  if (/^file:\/\//i.test(raw)) return raw;
  return pathToFileURL(path.resolve(raw)).href;
}

function safeDecodeUriComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    // catch-ok: 畸形百分号转义回退原始字符串，避免规范化阶段抛异常
    return value;
  }
}

/**
 * 规范化文件 URI 作为内存查找键：
 * 对 file:// URI（含 POSIX/UNC/Windows 盘符）与原始文件路径统一执行安全解码、斜杠规范化与 Windows 盘符小写，
 * 根治 ~/%7E、空格/%20、非 ASCII 字符及盘符大小写编码不一致导致诊断丢失的问题。
 */
export function canonicalFileUri(pathOrUri) {
  const raw = String(pathOrUri ?? "").trim();
  if (!raw) return "";
  let uri = raw;
  if (/^file:\/\//i.test(raw)) {
    try {
      // 跨平台安全解码：Windows 盘符 URI 直接规范化，其余在当前平台合法时走 fileURLToPath + path.resolve
      if (/^file:\/\/\/[A-Za-z](?:%3[Aa]|:)[\\/]/.test(raw)) {
        uri = safeDecodeUriComponent(raw).replaceAll("\\", "/");
      } else {
        uri = safeDecodeUriComponent(pathToFileURL(path.resolve(fileURLToPath(raw))).href);
      }
    } catch {
      // catch-ok: 跨平台 URI（如 POSIX 下解析 Windows/UNC URI）回退安全解码规范化
      uri = safeDecodeUriComponent(raw).replaceAll("\\", "/");
    }
  } else if (/^[A-Za-z]:[\\/]/.test(raw)) {
    const normalized = path.win32.normalize(raw).replaceAll("\\", "/");
    uri = `file:///${normalized}`;
  } else if (/^\\\\[^\\]+\\[^\\]+/.test(raw)) {
    const normalized = path.win32.normalize(raw).replaceAll("\\", "/").replace(/^\/+/, "");
    uri = `file://${normalized}`;
  } else {
    uri = safeDecodeUriComponent(pathToFileURL(path.resolve(raw)).href);
  }
  return uri.replace(/^file:\/\/\/([A-Za-z])(?:%3[Aa]|:)\//i, (_, drive) => `file:///${drive.toLowerCase()}:/`);
}

export class LspClient {
  constructor(transport, options = {}) {
    this.transport = transport;
    this.rootUri = options.rootUri ?? fileUri(options.rootPath ?? process.cwd());
    this.name = options.name ?? "equaxis-lsp";
    this.version = options.version ?? "0.1.0";
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.nextId = 1;
    this.pending = new Map();
    this.diagnostics = new Map();
    this.capabilities = null;
    this.closed = false;
    this.closeError = null;
    this.transport.onMessage?.((message) => this.handleMessage(message));
    this.transport.onClose?.((reason) => {
      this.closed = true;
      const suffix = reason instanceof Error && reason.message ? `: ${reason.message}` : "";
      const closeErr = new Error(`LSP transport closed${suffix}`);
      this.closeError = closeErr;
      for (const {timer, reject} of this.pending.values()) {
        clearTimeout(timer);
        reject(closeErr);
      }
      this.pending.clear();
    });
  }

  send(payload) {
    this.transport.send(encodeMessage(payload));
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(this.closeError ?? new Error("LSP transport closed"));
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("LSP request timed out after " + this.requestTimeoutMs + "ms: " + method));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
    });
    try {
      this.send(payload);
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      }
    }
    return promise;
  }

  notify(method, params = {}) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  async initialize(options = {}) {
    const result = await this.request("initialize", {
      processId: options.processId ?? process.pid,
      rootUri: options.rootUri ?? this.rootUri,
      clientInfo: { name: this.name, version: this.version },
      capabilities: options.capabilities ?? {}
    });
    this.capabilities = result?.capabilities ?? {};
    this.notify("initialized", {});
    return result;
  }

  openDocument(path, text, languageId = "plaintext", version = 1) {
    const uri = fileUri(path);
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text: String(text) }
    });
    return uri;
  }

  definition(path, position) {
    return this.request("textDocument/definition", {
      textDocument: { uri: fileUri(path) },
      position
    });
  }

  handleMessage(message) {
    if (message?.method === "textDocument/publishDiagnostics") {
      const uri = message.params?.uri;
      if (uri) this.diagnostics.set(canonicalFileUri(uri), message.params?.diagnostics ?? []);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(message ?? {}, "id")) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message ?? `LSP error ${message.error.code}`));
    else pending.resolve(message.result);
  }

  getDiagnostics(pathOrUri) {
    return this.diagnostics.get(canonicalFileUri(pathOrUri)) ?? [];
  }

  dispose(reason = "disposed") {
    this.closed = true;
    const closeErr = this.closeError ?? new Error(`LSP client ${reason}`);
    this.closeError = closeErr;
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(closeErr);
    }
    this.pending.clear();
  }
}

export function createMemoryLspTransport(server) {
  let onClientMessage = null;
  let onServerMessage = null;
  const closeHandlers = new Set();
  let closed = false;
  const notifyClose = (reason) => {
    if (closed) return;
    closed = true;
    for (const handler of [...closeHandlers]) handler(reason);
  };
  return {
    client: {
      send(frame) {
        if (closed) return;
        const body = String(frame).split("\r\n\r\n").slice(1).join("\r\n\r\n");
        onClientMessage?.(JSON.parse(body));
      },
      onMessage(handler) { onServerMessage = handler; },
      onClose(handler) {
        if (typeof handler !== "function") return;
        closeHandlers.add(handler);
        if (closed) handler();
      },
      close(reason) { notifyClose(reason); }
    },
    server: {
      onMessage(handler) { onClientMessage = handler; },
      send(message) { if (!closed) onServerMessage?.(message); },
      close(reason) { notifyClose(reason); },
      implementation: server
    }
  };
}
