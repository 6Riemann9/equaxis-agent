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

/**
 * 规范化文件 URI 作为内存查找键：
 * 解码 %3A 等盘符编码并统一 Windows 盘符大小写（如 file:///D:/a.ts 与 file:///d%3A/a.ts -> file:///d:/a.ts），
 * 根治 Windows 下 LSP 服务端返回 URI 与本地路径不匹配导致诊断丢弃/超时的问题。
 */
export function canonicalFileUri(pathOrUri) {
  const raw = String(pathOrUri ?? "").trim();
  if (!raw) return "";
  let uri = raw;
  if (/^file:\/\//i.test(raw)) {
    try {
      // 跨平台安全解码：仅在当前平台合法时走 fileURLToPath，否则直接做 URL 规范化
      if (/^file:\/\/\/[A-Za-z](?:%3[Aa]|:)\//.test(raw)) {
        const decoded = decodeURIComponent(raw).replaceAll("\\", "/");
        uri = decoded.replace(/^file:\/\/\/([A-Za-z]):\//i, (_, drive) => `file:///${drive.toLowerCase()}:/`);
      } else {
        uri = pathToFileURL(path.resolve(fileURLToPath(raw))).href;
      }
    } catch {
      uri = raw;
    }
  } else {
    uri = pathToFileURL(path.resolve(raw)).href;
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
    this.transport.onMessage?.((message) => this.handleMessage(message));
    this.transport.onClose?.(() => {
      this.closed = true;
      for (const {timer, reject} of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("LSP transport closed"));
      }
      this.pending.clear();
    });
  }

  send(payload) {
    this.transport.send(encodeMessage(payload));
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("LSP transport closed"));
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
}

export function createMemoryLspTransport(server) {
  let onClientMessage = null;
  let onServerMessage = null;
  return {
    client: {
      send(frame) {
        const body = String(frame).split("\r\n\r\n").slice(1).join("\r\n\r\n");
        onClientMessage?.(JSON.parse(body));
      },
      onMessage(handler) { onServerMessage = handler; }
    },
    server: {
      onMessage(handler) { onClientMessage = handler; },
      send(message) { onServerMessage?.(message); },
      implementation: server
    }
  };
}
