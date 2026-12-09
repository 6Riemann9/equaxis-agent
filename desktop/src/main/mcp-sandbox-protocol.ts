import crypto from "node:crypto";

/** Electron 隔离 MCP App 文档专用自定义协议，与主应用 equaxis:// 完全分源隔离 */
export const MCP_SANDBOX_SCHEME = "equaxis-sandbox";

/** 固定虚拟主机名，所有隔离 MCP App HTML 均托管在该主域下不同一次性路径 */
export const MCP_SANDBOX_HOST = "mcp";

/** 允许托管到隔离协议的 HTML 文档体积上限（兼容 512KB 原文档及注入头） */
export const MCP_SANDBOX_MAX_HTML_BYTES = 640 * 1024;

/** 内存中保留的隔离文档最大数量（FIFO 有界淘汰，防止长期会话内存堆积） */
export const MCP_SANDBOX_MAX_DOCS = 32;

/** `protocol.registerSchemesAsPrivileged` 专用最小权限声明（绝不开启 allowServiceWorkers 等） */
export const MCP_SANDBOX_SCHEME_PRIVILEGE = {
  scheme: MCP_SANDBOX_SCHEME,
  privileges: { standard: true, secure: true }
} as const;

/**
 * 隔离协议 HTTP 响应头下发的严格内容安全策略：
 * 仅允许沙箱自身内联样式/脚本及 data:/blob: 媒体，严禁网络请求、表单提交、嵌套子帧与非宿主嵌入。
 */
export const MCP_SANDBOX_HTTP_CSP =
  "default-src 'none'; sandbox allow-scripts; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; frame-ancestors equaxis: http://127.0.0.1:* http://localhost:* http://[::1]:*; form-action 'none'; base-uri 'none'";

const DOC_PATH_PATTERN = /^\/([0-9a-f-]{36})\.html$/i;

export interface McpSandboxResolveResult {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export interface McpSandboxStore {
  register: (html: string) => string;
  resolve: (requestUrl: string) => McpSandboxResolveResult;
  size: () => number;
}

/**
 * 创建有界 FIFO 隔离 MCP App HTML 文档存储实例，供主进程协议处理函数及单元测试复用。
 *
 * @param maxEntries 最大缓存条目数
 */
export function createMcpSandboxStore(maxEntries = MCP_SANDBOX_MAX_DOCS): McpSandboxStore {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MCP_SANDBOX_MAX_DOCS;
  const docs = new Map<string, string>();

  const register = (html: string): string => {
    if (typeof html !== "string" || !html.trim()) {
      throw new Error("MCP sandbox HTML content must be a non-empty string");
    }
    if (Buffer.byteLength(html, "utf8") > MCP_SANDBOX_MAX_HTML_BYTES) {
      throw new Error(`MCP sandbox HTML exceeds limit of ${MCP_SANDBOX_MAX_HTML_BYTES} bytes`);
    }
    const id = crypto.randomUUID();
    if (docs.size >= limit) {
      const oldestKey = docs.keys().next().value;
      if (oldestKey !== undefined) {
        docs.delete(oldestKey);
      }
    }
    docs.set(id, html);
    return `${MCP_SANDBOX_SCHEME}://${MCP_SANDBOX_HOST}/${id}.html`;
  };

  const resolve = (requestUrl: string): McpSandboxResolveResult => {
    let parsed: URL;
    try {
      parsed = new URL(requestUrl);
    } catch {
      return {
        status: 404,
        body: "Not Found",
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" }
      };
    }

    if (parsed.protocol !== `${MCP_SANDBOX_SCHEME}:` || parsed.hostname !== MCP_SANDBOX_HOST) {
      return {
        status: 404,
        body: "Not Found",
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" }
      };
    }

    const match = DOC_PATH_PATTERN.exec(parsed.pathname);
    const id = match?.[1];
    const html = id ? docs.get(id) : undefined;
    if (html === undefined) {
      return {
        status: 404,
        body: "Not Found",
        headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" }
      };
    }

    return {
      status: 200,
      body: html,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": MCP_SANDBOX_HTTP_CSP,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store"
      }
    };
  };

  return {
    register,
    resolve,
    size: () => docs.size
  };
}

const defaultSandboxStore = createMcpSandboxStore(MCP_SANDBOX_MAX_DOCS);

/**
 * 向主进程默认沙箱文档存储注册隔离 HTML，并返回一次性 `equaxis-sandbox://mcp/<uuid>.html` 地址。
 *
 * @param html 经过 `buildSandboxedMcpAppDocument` 包装的沙箱 HTML 字符串
 */
export function registerMcpSandboxDoc(html: string): string {
  return defaultSandboxStore.register(html);
}

/**
 * 在 Electron `protocol` 上挂载 `equaxis-sandbox://` 协议处理器。
 *
 * @param protocolApi Electron `protocol` 模块（或只含 `handle` 的桩对象）
 * @param store 可选自定义沙箱存储实例
 */
export function registerMcpSandboxProtocol(
  protocolApi: { handle: (scheme: string, listener: (request: Request) => Response | Promise<Response>) => void },
  store: McpSandboxStore = defaultSandboxStore
): void {
  protocolApi.handle(MCP_SANDBOX_SCHEME, (request) => {
    const res = store.resolve(request.url);
    return new Response(res.body, {
      status: res.status,
      headers: res.headers
    });
  });
}
