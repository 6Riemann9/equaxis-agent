/**
 * MCP Apps（ui://）沙箱化交互式工具资源校验、严格 CSP 注入与 postMessage 桥接纯函数模块。
 *
 * 注意：本模块保持零 DOM / 零 Node 依赖，供 Renderer 组件与独立测试共用。
 */

/** 允许渲染的 MCP App HTML 资源 MIME 白名单 */
export const MCP_APP_ALLOWED_MIME_TYPES = [
  "text/html",
  "text/html+mcp",
  "application/vnd.mcp-ui+html"
] as const;

export type McpAppAllowedMimeType = (typeof MCP_APP_ALLOWED_MIME_TYPES)[number];

/**
 * 隔离 iframe 的最小权限 sandbox 属性。
 * 严禁包含 allow-same-origin、allow-top-navigation、allow-popups、allow-forms 等提权或逃逸能力。
 */
export const MCP_APP_IFRAME_SANDBOX = "allow-scripts" as const;

/** 强注入到沙箱文档 <head> 首部的严格内容安全策略（CSP，仅含 <meta> 合法指令；frame-ancestors 由主进程响应头强制下发） */
export const MCP_APP_STRICT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

/** MCP App HTML 资源最大体积上限（512 KB） */
export const MCP_APP_MAX_HTML_BYTES = 512 * 1024;

/** ui:// 资源 URI 最大字符长度 */
export const MCP_APP_MAX_URI_LENGTH = 2048;

/** 沙箱 iframe 自适应高度夹紧区间（像素） */
export const MCP_APP_MIN_HEIGHT = 80;
export const MCP_APP_MAX_HEIGHT = 2400;
export const MCP_APP_DEFAULT_HEIGHT = 360;

/** 允许跨越 iframe postMessage 边界的消息类型白名单 */
export const MCP_APP_BRIDGE_MESSAGE_TYPES = [
  "mcp:ready",
  "mcp:resize",
  "mcp:action",
  "mcp:notify"
] as const;

export type McpAppBridgeMessageType = (typeof MCP_APP_BRIDGE_MESSAGE_TYPES)[number];

export type McpAppNotifyLevel = "info" | "success" | "warn" | "error";

/** 会话内单条工具输出默认最多内联渲染的 MCP App 数量 */
export const MCP_APP_MAX_INLINE_ITEMS = 3;

export interface McpAppResourceInput {
  uri: string;
  mimeType: string;
  html: string;
  title?: string;
}

/** 兼容标准 MCP EmbeddedResource 与 Equaxis 扩展字段的原始资源候选结构 */
export interface McpAppRawResourceLike {
  uri?: unknown;
  mimeType?: unknown;
  mime_type?: unknown;
  html?: unknown;
  text?: unknown;
  title?: unknown;
  name?: unknown;
  _meta?: unknown;
}

/** 规范化后的合法 MCP App 资源条目（URI 与 MIME 均已通过严格校验与归一化） */
export interface NormalizedMcpAppResource extends McpAppResourceInput {
  uri: string;
  mimeType: McpAppAllowedMimeType;
  html: string;
  title?: string;
}

export interface McpAppValidationResult {
  valid: boolean;
  errors: string[];
  normalizedUri?: string;
  normalizedMimeType?: McpAppAllowedMimeType;
  byteLength: number;
}

export interface BuildSandboxedMcpAppOptions {
  /** 会话级随机一次性 nonce，用于绑定 iframe 与宿主 postMessage 校验 */
  nonce?: string;
  /** 可选主题提示（仅作为只读元信息注入桥接对象） */
  theme?: "dark" | "light";
}

export type McpAppBridgeMessage =
  | {
      type: "mcp:ready";
      title?: string;
    }
  | {
      type: "mcp:resize";
      height: number;
    }
  | {
      type: "mcp:action";
      action: string;
      params?: Record<string, unknown>;
    }
  | {
      type: "mcp:notify";
      level: McpAppNotifyLevel;
      message: string;
    };

export interface McpAppSampleResource extends McpAppResourceInput {
  id: string;
  title: string;
  titleZh: string;
  description: string;
  descriptionZh: string;
  mimeType: McpAppAllowedMimeType;
}

const ALLOWED_MIME_SET = new Set<string>(MCP_APP_ALLOWED_MIME_TYPES);
const ALLOWED_MESSAGE_TYPE_SET = new Set<string>(MCP_APP_BRIDGE_MESSAGE_TYPES);
const ALLOWED_NOTIFY_LEVELS = new Set<McpAppNotifyLevel>(["info", "success", "warn", "error"]);

// 匹配 ASCII 控制字符、C1 控制字符与任意空白符，防止 URL 解析器静默吞掉换行或制表符
// eslint-disable-next-line no-control-regex
const UNSAFE_URI_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\s\\]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_URI_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MIME_WITH_OPTIONAL_CHARSET_RE =
  /^([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)(?:\s*;\s*charset\s*=\s*["']?(?:utf-8|utf8|us-ascii)["']?)?$/i;

const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

/** 计算字符串的 UTF-8 字节长度 */
export function measureUtf8ByteLength(text: string): number {
  if (textEncoder) {
    return textEncoder.encode(text).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 规范化并校验 MCP App MIME 类型是否在白名单中 */
export function normalizeMcpAppMimeType(rawMimeType: string): McpAppAllowedMimeType | null {
  if (typeof rawMimeType !== "string") return null;
  const trimmed = rawMimeType.trim();
  if (!trimmed) return null;
  const match = MIME_WITH_OPTIONAL_CHARSET_RE.exec(trimmed);
  if (!match) return null;
  const baseMime = match[1].toLowerCase();
  if (!ALLOWED_MIME_SET.has(baseMime)) return null;
  return baseMime as McpAppAllowedMimeType;
}

/** 校验并规范化 ui:// 资源 URI */
function validateMcpAppUri(rawUri: string): { ok: true; uri: string } | { ok: false; error: string } {
  if (typeof rawUri !== "string" || rawUri.length === 0) {
    return { ok: false, error: "资源 URI 不能为空，必须以 ui:// 开头。" };
  }
  if (rawUri.length > MCP_APP_MAX_URI_LENGTH) {
    return {
      ok: false,
      error: `资源 URI 长度超出限制（${rawUri.length} > ${MCP_APP_MAX_URI_LENGTH}）。`
    };
  }
  if (UNSAFE_URI_CHAR_RE.test(rawUri) || /%00/i.test(rawUri)) {
    return { ok: false, error: "资源 URI 包含非法控制字符、空白符、反斜杠或空字节编码。" };
  }
  if (!/^ui:\/\//i.test(rawUri)) {
    return { ok: false, error: "仅允许渲染 ui:// 协议资源，已拦截非托管协议。" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return { ok: false, error: "资源 URI 语法无效，无法解析为合法 ui:// 地址。" };
  }

  if (parsed.protocol !== "ui:") {
    return { ok: false, error: "仅允许渲染 ui:// 协议资源。" };
  }
  if (parsed.username || parsed.password || rawUri.includes("@")) {
    // 防止在 authority 中注入凭证或混淆 host
    const authority = rawUri.slice("ui://".length).split(/[/?#]/, 1)[0] ?? "";
    if (parsed.username || parsed.password || authority.includes("@")) {
      return { ok: false, error: "ui:// 资源 URI 不允许包含用户信息（userinfo）。" };
    }
  }
  if (!parsed.hostname || !SAFE_URI_HOST_RE.test(parsed.hostname)) {
    return { ok: false, error: "ui:// 资源 URI 缺少合法的主机/工具标识（host）。" };
  }

  // 在 WHATWG URL 自动归一化前检查原始路径是否存在 .. 越权段
  const rawAfterScheme = rawUri.slice("ui://".length);
  const slashIdx = rawAfterScheme.indexOf("/");
  if (slashIdx !== -1) {
    const rawPathPart = rawAfterScheme.slice(slashIdx).split(/[?#]/, 1)[0] ?? "";
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPathPart)) {
      return { ok: false, error: "ui:// 资源路径不允许包含 .. 目录穿越段。" };
    }
  }

  return { ok: true, uri: parsed.href };
}

/**
 * 严格校验 MCP App 资源：
 * 1. uri 必须为合法 ui:// URI（拒绝空值、超长、javascript/file/http/https/data 与控制字符）；
 * 2. mimeType 必须命中白名单；
 * 3. html 必须非空且 UTF-8 体积 <= 512KB。
 */
export function validateMcpAppResource(resource: McpAppResourceInput): McpAppValidationResult {
  const errors: string[] = [];

  if (!resource || typeof resource !== "object") {
    return {
      valid: false,
      errors: ["资源对象无效。"],
      byteLength: 0
    };
  }

  const uriCheck = validateMcpAppUri(resource.uri);
  if (!uriCheck.ok) {
    errors.push(uriCheck.error);
  }

  const normalizedMime = normalizeMcpAppMimeType(resource.mimeType);
  if (!normalizedMime) {
    errors.push(
      `不支持的 MIME 类型：${typeof resource.mimeType === "string" && resource.mimeType.trim() ? resource.mimeType : "<empty>"}（仅允许 ${MCP_APP_ALLOWED_MIME_TYPES.join("、")}）。`
    );
  }

  let byteLength = 0;
  if (typeof resource.html !== "string") {
    errors.push("HTML 内容必须为字符串。");
  } else {
    byteLength = measureUtf8ByteLength(resource.html);
    if (resource.html.trim().length === 0) {
      errors.push("HTML 内容不能为空。");
    } else if (byteLength > MCP_APP_MAX_HTML_BYTES) {
      errors.push(
        `HTML 资源体积超出上限（${byteLength} 字节 > ${MCP_APP_MAX_HTML_BYTES} 字节 / 512 KB）。`
      );
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      byteLength
    };
  }

  return {
    valid: true,
    errors: [],
    normalizedUri: uriCheck.ok ? uriCheck.uri : undefined,
    normalizedMimeType: normalizedMime ?? undefined,
    byteLength
  };
}

/** 在遵守 HTML 引号规则的前提下查找标签闭合 `>` 的下标 */
function findTagCloseIndex(html: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/** 提取 HTML 开始标签上的属性键值映射（小写键） */
function parseTagAttributes(tagSource: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const spaceIdx = tagSource.search(/\s/);
  if (spaceIdx === -1) return attrs;

  let cursor = spaceIdx;
  const end = tagSource.endsWith("/>") ? tagSource.length - 2 : tagSource.length - 1;

  while (cursor < end) {
    while (cursor < end && /[\s/]/.test(tagSource[cursor])) cursor += 1;
    if (cursor >= end) break;

    const nameStart = cursor;
    while (cursor < end && !/[\s=/>]/.test(tagSource[cursor])) cursor += 1;
    const rawName = tagSource.slice(nameStart, cursor).toLowerCase();
    if (!rawName) {
      cursor += 1;
      continue;
    }

    while (cursor < end && /\s/.test(tagSource[cursor])) cursor += 1;
    let value = "";
    if (cursor < end && tagSource[cursor] === "=") {
      cursor += 1;
      while (cursor < end && /\s/.test(tagSource[cursor])) cursor += 1;
      if (cursor < end && (tagSource[cursor] === '"' || tagSource[cursor] === "'")) {
        const quote = tagSource[cursor];
        cursor += 1;
        const valStart = cursor;
        while (cursor < end && tagSource[cursor] !== quote) cursor += 1;
        value = tagSource.slice(valStart, cursor);
        if (cursor < end && tagSource[cursor] === quote) cursor += 1;
      } else {
        const valStart = cursor;
        while (cursor < end && !/[\s>]/.test(tagSource[cursor])) cursor += 1;
        value = tagSource.slice(valStart, cursor);
      }
    }

    attrs.set(rawName, value);
  }

  return attrs;
}

const STRIPPED_META_HTTP_EQUIV = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "refresh"
]);

/**
 * 剥离 HTML 中所有危险的 `<base ...>` 与既有 CSP / refresh `<meta ...>` 标签，
 * 同时跳过注释与 `<script>` / `<style>` 原文内容以避免误伤脚本字符串。
 */
function stripDangerousHeadTags(html: string): string {
  let out = "";
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    // 保留 HTML 注释原样，避免注释内容干扰外层标签匹配
    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      if (commentEnd === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, commentEnd + 3);
      i = commentEnd + 3;
      continue;
    }

    // 保留 <script> 与 <style> 原文区块，不改写脚本或样式文本
    const rawBlockMatch = /^<(script|style)(?=[\s/>])/i.exec(html.slice(lt));
    if (rawBlockMatch) {
      const openEnd = findTagCloseIndex(html, lt + 1);
      if (openEnd === -1) {
        out += html.slice(lt);
        break;
      }
      const tagName = rawBlockMatch[1].toLowerCase();
      const closeRe = new RegExp(`</${tagName}\\s*>`, "i");
      const rest = html.slice(openEnd + 1);
      const closeMatch = closeRe.exec(rest);
      if (!closeMatch) {
        out += html.slice(lt);
        break;
      }
      const blockEnd = openEnd + 1 + closeMatch.index + closeMatch[0].length;
      out += html.slice(lt, blockEnd);
      i = blockEnd;
      continue;
    }

    // 检查是否为 <base ...> 或 <meta ...> 标签
    const tagMatch = /^<(base|meta)(?=[\s/>])/i.exec(html.slice(lt));
    if (tagMatch) {
      const tagClose = findTagCloseIndex(html, lt + 1);
      if (tagClose === -1) {
        // 未闭合的敏感标签直接丢弃，防止吞噬后续文档结构
        break;
      }
      const tagSource = html.slice(lt, tagClose + 1);
      const tagName = tagMatch[1].toLowerCase();
      if (tagName === "base") {
        i = tagClose + 1;
        continue;
      }
      const attrs = parseTagAttributes(tagSource);
      const httpEquiv = attrs.get("http-equiv")?.trim().toLowerCase() ?? "";
      if (STRIPPED_META_HTTP_EQUIV.has(httpEquiv)) {
        i = tagClose + 1;
        continue;
      }
      out += tagSource;
      i = tagClose + 1;
      continue;
    }

    out += "<";
    i = lt + 1;
  }

  return out;
}

/** 安全序列化用于内联 <script> 的 JSON 值，彻底阻断 </script> 逃逸 */
function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** 构建注入到沙箱文档 <head> 首部的 CSP Meta 与可选 nonce 桥接脚本 */
function buildInjectedHeadSnippet(
  normalizedUri: string,
  options: BuildSandboxedMcpAppOptions
): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${MCP_APP_STRICT_CSP}" />`;
  const nonce = typeof options.nonce === "string" && options.nonce.length > 0 ? options.nonce : null;
  if (!nonce) {
    return cspMeta;
  }

  const theme = options.theme === "dark" ? "dark" : "light";
  const serializedNonce = serializeForInlineScript(nonce);
  const serializedUri = serializeForInlineScript(normalizedUri);
  const serializedTheme = serializeForInlineScript(theme);

  // 在任意用户脚本执行前冻结桥接常量并提供轻量 postMessage 辅助对象
  const bridgeScript = `<script>
(function () {
  var BRIDGE_NONCE = ${serializedNonce};
  var APP_URI = ${serializedUri};
  var APP_THEME = ${serializedTheme};
  try {
    Object.defineProperty(window, "__MCP_APP_NONCE__", {
      value: BRIDGE_NONCE,
      writable: false,
      configurable: false,
      enumerable: false
    });
  } catch (_) {}

  function postBridge(type, payload) {
    try {
      window.parent.postMessage(
        { type: type, nonce: BRIDGE_NONCE, payload: payload || {} },
        "*"
      );
    } catch (_) {}
  }

  var api = Object.freeze({
    uri: APP_URI,
    theme: APP_THEME,
    post: postBridge,
    ready: function (title) {
      postBridge("mcp:ready", title ? { title: String(title) } : {});
    },
    resize: function (height) {
      var n = Number(height);
      if (Number.isFinite(n)) {
        postBridge("mcp:resize", { height: n });
      }
    },
    action: function (action, params) {
      postBridge("mcp:action", { action: String(action || ""), params: params || {} });
    },
    notify: function (level, message) {
      postBridge("mcp:notify", { level: level || "info", message: String(message || "") });
    }
  });

  try {
    Object.defineProperty(window, "EquaxisMcpApp", {
      value: api,
      writable: false,
      configurable: false,
      enumerable: true
    });
  } catch (_) {
    window.EquaxisMcpApp = api;
  }

  var lastReportedHeight = 0;
  function measureAndSyncHeight() {
    try {
      var root = document.documentElement;
      var body = document.body;
      var h = Math.max(
        root ? root.scrollHeight : 0,
        body ? body.scrollHeight : 0
      );
      if (h > 0 && Math.abs(h - lastReportedHeight) >= 2) {
        lastReportedHeight = h;
        api.resize(h);
      }
    } catch (_) {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      api.ready(document.title || APP_URI);
      measureAndSyncHeight();
    }, { once: true });
  } else {
    queueMicrotask(function () {
      api.ready(document.title || APP_URI);
      measureAndSyncHeight();
    });
  }

  window.addEventListener("load", measureAndSyncHeight, { once: true });
  if (typeof ResizeObserver === "function") {
    var attachObserver = function () {
      try {
        var target = document.body || document.documentElement;
        if (!target) return;
        var ro = new ResizeObserver(measureAndSyncHeight);
        ro.observe(target);
      } catch (_) {}
    };
    if (document.body) {
      attachObserver();
    } else {
      document.addEventListener("DOMContentLoaded", attachObserver, { once: true });
    }
  }
})();
</script>`;

  return `${cspMeta}\n${bridgeScript}`;
}

/** 跳过文档开头的 BOM、空白、封闭注释与 DOCTYPE，返回首个实质节点起始位置 */
function skipHtmlPrologue(html: string, startIndex = 0, allowDoctype = true): number {
  let cursor = startIndex;
  if (cursor === 0 && html.charCodeAt(0) === 0xfeff) {
    cursor += 1;
  }

  while (cursor < html.length) {
    const wsMatch = /^\s+/.exec(html.slice(cursor));
    if (wsMatch) {
      cursor += wsMatch[0].length;
      continue;
    }
    if (html.startsWith("<!--", cursor)) {
      const commentEnd = html.indexOf("-->", cursor + 4);
      if (commentEnd === -1) return html.length;
      cursor = commentEnd + 3;
      continue;
    }
    if (allowDoctype && /^<!doctype\b/i.test(html.slice(cursor))) {
      const doctypeEnd = findTagCloseIndex(html, cursor + 2);
      if (doctypeEnd === -1) return html.length;
      cursor = doctypeEnd + 1;
      continue;
    }
    break;
  }

  return cursor;
}

/**
 * 构建经过安全清洗与严格 CSP 首部强注入的沙箱 HTML 文档（用于 <iframe srcDoc>）。
 * 若资源校验失败则直接抛出异常。
 */
export function buildSandboxedMcpAppDocument(
  resource: McpAppResourceInput,
  options: BuildSandboxedMcpAppOptions = {}
): string {
  const validation = validateMcpAppResource(resource);
  if (!validation.valid || !validation.normalizedUri) {
    throw new Error(`非法 MCP App 资源：${validation.errors.join(" ")}`);
  }

  const sanitizedHtml = stripDangerousHeadTags(resource.html);
  const headSnippet = buildInjectedHeadSnippet(validation.normalizedUri, options);
  const rootStart = skipHtmlPrologue(sanitizedHtml, 0, true);

  // 情况 1：文档以 <html> 起始，检查紧随其后是否已有 <head>
  if (/^<html(?=[\s/>])/i.test(sanitizedHtml.slice(rootStart))) {
    const htmlOpenEnd = findTagCloseIndex(sanitizedHtml, rootStart + 1);
    if (htmlOpenEnd !== -1) {
      const afterHtml = htmlOpenEnd + 1;
      const headStart = skipHtmlPrologue(sanitizedHtml, afterHtml, false);
      if (/^<head(?=[\s/>])/i.test(sanitizedHtml.slice(headStart))) {
        const headOpenEnd = findTagCloseIndex(sanitizedHtml, headStart + 1);
        if (headOpenEnd !== -1) {
          return (
            sanitizedHtml.slice(0, headOpenEnd + 1) +
            `\n${headSnippet}\n` +
            sanitizedHtml.slice(headOpenEnd + 1)
          );
        }
      }
      return (
        sanitizedHtml.slice(0, afterHtml) +
        `\n<head>\n<meta charset="utf-8" />\n${headSnippet}\n</head>\n` +
        sanitizedHtml.slice(afterHtml)
      );
    }
  }

  // 情况 2：文档直接以 <head> 起始
  if (/^<head(?=[\s/>])/i.test(sanitizedHtml.slice(rootStart))) {
    const headOpenEnd = findTagCloseIndex(sanitizedHtml, rootStart + 1);
    if (headOpenEnd !== -1) {
      return (
        sanitizedHtml.slice(0, headOpenEnd + 1) +
        `\n${headSnippet}\n` +
        sanitizedHtml.slice(headOpenEnd + 1)
      );
    }
  }

  // 情况 3：HTML 片段或 <head> 前存在恶意前置标签（如前置 <script>），强制包裹为完整文档并把 CSP 置于最前
  return [
    "<!DOCTYPE html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8" />',
    headSnippet,
    "</head>",
    "<body>",
    sanitizedHtml,
    "</body>",
    "</html>"
  ].join("\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** 深度克隆并净化来自沙箱 iframe 的参数对象，阻断原型污染与超大载荷 */
function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    throw new Error("载荷嵌套深度超过限制");
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    if (typeof value === "string" && value.length > 8192) {
      return `${value.slice(0, 8192)}...`;
    }
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const clean: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
      if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") {
        throw new Error("载荷包含不可序列化字段");
      }
      if (count >= 64) break;
      clean[k] = sanitizeJsonValue(v, depth + 1);
      count += 1;
    }
    return clean;
  }
  throw new Error("载荷包含非 JSON 安全对象");
}

/** 将 resize 高度严格夹紧在 [80, 2400] 区间内 */
export function clampMcpAppHeight(height: number): number {
  return Math.round(Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, height)));
}

/**
 * 校验并解析来自沙箱 iframe 的 postMessage 桥接载荷：
 * - 校验 expectedNonce 与消息内 nonce 严格相等；
 * - 仅允许 mcp:ready / mcp:resize / mcp:action / mcp:notify 四类消息；
 * - 对 mcp:resize 高度做 80..2400 夹紧；
 * - 拒绝任何未知消息或非法载荷，返回 null。
 */
export function parseMcpAppBridgeMessage(
  raw: unknown,
  expectedNonce: string
): McpAppBridgeMessage | null {
  if (typeof expectedNonce !== "string" || expectedNonce.length === 0) {
    return null;
  }
  if (!isPlainObject(raw)) {
    return null;
  }

  const nonce = raw.nonce;
  if (typeof nonce !== "string" || nonce !== expectedNonce) {
    return null;
  }

  const msgType = raw.type;
  if (typeof msgType !== "string" || !ALLOWED_MESSAGE_TYPE_SET.has(msgType)) {
    return null;
  }

  let payloadObj: Record<string, unknown> | undefined;
  if (raw.payload !== undefined) {
    if (!isPlainObject(raw.payload)) {
      return null;
    }
    payloadObj = raw.payload;
  }

  switch (msgType as McpAppBridgeMessageType) {
    case "mcp:ready": {
      const rawTitle = payloadObj?.title ?? raw.title;
      if (rawTitle !== undefined && typeof rawTitle !== "string") {
        return null;
      }
      const title =
        typeof rawTitle === "string"
          ? rawTitle.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200)
          : undefined;
      return title ? { type: "mcp:ready", title } : { type: "mcp:ready" };
    }

    case "mcp:resize": {
      const rawHeight = payloadObj?.height ?? raw.height;
      if (typeof rawHeight !== "number" || !Number.isFinite(rawHeight)) {
        return null;
      }
      return {
        type: "mcp:resize",
        height: clampMcpAppHeight(rawHeight)
      };
    }

    case "mcp:action": {
      const rawAction = payloadObj?.action ?? raw.action ?? payloadObj?.name ?? raw.name;
      if (typeof rawAction !== "string") {
        return null;
      }
      const action = rawAction.trim();
      if (action.length === 0 || action.length > 128 || CONTROL_CHAR_RE.test(action)) {
        return null;
      }
      const rawParams = payloadObj?.params ?? raw.params;
      if (rawParams === undefined) {
        return { type: "mcp:action", action };
      }
      if (!isPlainObject(rawParams)) {
        return null;
      }
      try {
        const sanitizedParams = sanitizeJsonValue(rawParams) as Record<string, unknown>;
        return {
          type: "mcp:action",
          action,
          params: sanitizedParams
        };
      } catch {
        return null;
      }
    }

    case "mcp:notify": {
      const rawMessage = payloadObj?.message ?? raw.message;
      if (typeof rawMessage !== "string") {
        return null;
      }
      const message = rawMessage.replace(CONTROL_CHAR_RE, " ").trim().slice(0, 1000);
      if (!message) {
        return null;
      }
      const rawLevel = payloadObj?.level ?? raw.level;
      if (rawLevel !== undefined) {
        if (typeof rawLevel !== "string" || !ALLOWED_NOTIFY_LEVELS.has(rawLevel as McpAppNotifyLevel)) {
          return null;
        }
      }
      return {
        type: "mcp:notify",
        level: (rawLevel as McpAppNotifyLevel | undefined) ?? "info",
        message
      };
    }
  }
}

/** 格式化字节数展示（用于 Preview 沙箱信息栏） */
export function formatMcpAppBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const UI_SCHEME_HINT_RE = /ui:(?:\/\/|\\\/\\\/)/i;
const MAX_JSON_BLOCK_PARSES = 128;
const MAX_JSON_NEST_DEPTH = 10;
const MAX_JSON_TEXT_REPARSE_DEPTH = 2;
const MAX_FAILED_JSON_STARTS = 64;

function sanitizeMcpAppTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * 校验并规范化标准 `McpAppResourceInput`，返回归一化后的 URI、MIME 与安全标题；
 * 若未通过 `validateMcpAppResource` 校验则返回 null。
 */
export function normalizeMcpAppResource(
  resource: McpAppResourceInput
): NormalizedMcpAppResource | null {
  const validation = validateMcpAppResource(resource);
  if (!validation.valid || !validation.normalizedUri || !validation.normalizedMimeType) {
    return null;
  }
  const title = sanitizeMcpAppTitle(resource.title);
  return {
    uri: validation.normalizedUri,
    mimeType: validation.normalizedMimeType,
    html: resource.html,
    ...(title ? { title } : {})
  };
}

/**
 * 尝试将原始对象规范化并通过 `validateMcpAppResource` 校验为安全的 `NormalizedMcpAppResource`。
 * 非 ui:// URI、非法 MIME、空内容、超字节限制或畸形对象将返回 null 且绝不抛错。
 */
export function normalizeMcpAppResourceCandidate(
  candidate: unknown,
  fallbackTitle?: string
): NormalizedMcpAppResource | null {
  try {
    if (!isPlainObject(candidate)) return null;
    const rawUri = candidate.uri;
    if (typeof rawUri !== "string" || !/^ui:\/\//i.test(rawUri)) {
      return null;
    }

    const rawMime =
      typeof candidate.mimeType === "string"
        ? candidate.mimeType
        : typeof candidate.mime_type === "string"
          ? candidate.mime_type
          : "";

    const rawHtml =
      typeof candidate.html === "string" && candidate.html.length > 0
        ? candidate.html
        : typeof candidate.text === "string"
          ? candidate.text
          : "";

    const metaObj = isPlainObject(candidate._meta) ? candidate._meta : null;
    const title =
      sanitizeMcpAppTitle(candidate.title) ??
      sanitizeMcpAppTitle(candidate.name) ??
      sanitizeMcpAppTitle(metaObj?.title) ??
      sanitizeMcpAppTitle(fallbackTitle);

    return normalizeMcpAppResource({
      uri: rawUri,
      mimeType: rawMime,
      html: rawHtml,
      ...(title ? { title } : {})
    });
  } catch {
    return null;
  }
}

function looksLikeJsonContainerStart(text: string, startIndex: number): boolean {
  const opener = text[startIndex];
  let cursor = startIndex + 1;
  while (cursor < text.length && /\s/.test(text[cursor])) {
    cursor += 1;
  }
  if (cursor >= text.length) return false;
  const nextChar = text[cursor];
  if (opener === "{") {
    return nextChar === '"';
  }
  if (opener === "[") {
    return (
      nextChar === "{" ||
      nextChar === "[" ||
      nextChar === '"' ||
      nextChar === "t" ||
      nextChar === "f" ||
      nextChar === "n" ||
      nextChar === "-" ||
      (nextChar >= "0" && nextChar <= "9")
    );
  }
  return false;
}

/**
 * 从工具输出文本中安全提取最多 `maxItems`（默认 3）个合法的 MCP App（`ui://`）资源。
 *
 * - 兼容识别 `{ type: "resource", resource: ... }`、`{ content: [...] }`、`{ resource: ... }`、
 *   顶层资源对象，以及混杂在日志/Markdown 文本中的规范 JSON 块；
 * - 未检测到 `ui://` 字样时零解析开销直接返回空数组；
 * - 每条候选均经 `validateMcpAppResource` 严格校验，自动丢弃非 `ui://`、非法 MIME、空内容或超大载荷；
 * - 按规范化 `uri` + HTML 内容指纹去重，绝不抛错影响主消息渲染。
 */
export function extractMcpAppResourcesFromToolOutput(
  output: string,
  maxItems = MCP_APP_MAX_INLINE_ITEMS
): McpAppResourceInput[] {
  if (typeof output !== "string" || output.length === 0) {
    return [];
  }
  const limit =
    typeof maxItems === "number" && Number.isFinite(maxItems)
      ? Math.floor(maxItems)
      : MCP_APP_MAX_INLINE_ITEMS;
  if (limit <= 0) {
    return [];
  }
  if (!UI_SCHEME_HINT_RE.test(output)) {
    return [];
  }

  const results: McpAppResourceInput[] = [];
  const seenHtmlByUri = new Map<string, Set<string>>();

  const pushIfUnique = (item: NormalizedMcpAppResource): void => {
    if (results.length >= limit) return;
    let seenHtmls = seenHtmlByUri.get(item.uri);
    if (!seenHtmls) {
      seenHtmls = new Set<string>();
      seenHtmlByUri.set(item.uri, seenHtmls);
    }
    if (seenHtmls.has(item.html)) {
      return;
    }
    seenHtmls.add(item.html);
    results.push(item);
  };

  const scanText = (source: string, textReparseDepth: number): void => {
    if (
      results.length >= limit ||
      textReparseDepth > MAX_JSON_TEXT_REPARSE_DEPTH ||
      !UI_SCHEME_HINT_RE.test(source)
    ) {
      return;
    }

    const collectFromJsonValue = (
      node: unknown,
      depth: number,
      fallbackTitle?: string
    ): void => {
      if (results.length >= limit || depth > MAX_JSON_NEST_DEPTH || node == null) {
        return;
      }

      if (Array.isArray(node)) {
        for (const item of node) {
          if (results.length >= limit) break;
          collectFromJsonValue(item, depth + 1, fallbackTitle);
        }
        return;
      }

      if (!isPlainObject(node)) {
        return;
      }

      const nodeTitle =
        sanitizeMcpAppTitle(node.title) ??
        sanitizeMcpAppTitle(node.name) ??
        fallbackTitle;

      // 1. 标准 MCP resource 包装结构：{ type: "resource", resource: { ... } } 或 { resource: { ... } }
      if (isPlainObject(node.resource)) {
        const normalized = normalizeMcpAppResourceCandidate(node.resource, nodeTitle);
        if (normalized) {
          pushIfUnique(normalized);
          return;
        }
        collectFromJsonValue(node.resource, depth + 1, nodeTitle);
      }

      // 2. 顶层或直接资源对象：{ uri: "ui://...", mimeType, text/html }
      if (typeof node.uri === "string") {
        const normalized = normalizeMcpAppResourceCandidate(node, fallbackTitle);
        if (normalized) {
          pushIfUnique(normalized);
        }
        return;
      }

      // 3. 标准 MCP text 块内嵌的 JSON 载荷（如 MCP text content 序列化传递的 resource JSON）
      if (
        node.type === "text" &&
        typeof node.text === "string" &&
        textReparseDepth < MAX_JSON_TEXT_REPARSE_DEPTH &&
        UI_SCHEME_HINT_RE.test(node.text)
      ) {
        scanText(node.text, textReparseDepth + 1);
      }

      // 4. 遍历其余容器属性（如 content、result、data、resources 等）
      for (const [key, value] of Object.entries(node)) {
        if (results.length >= limit) break;
        if (key === "resource" || key === "html" || key === "text") continue;
        if (value !== null && typeof value === "object") {
          collectFromJsonValue(value, depth + 1, nodeTitle);
        }
      }
    };

    // 优先尝试整体 JSON 快速解析（覆盖绝大多数标准结构化工具响应）
    const trimmed = source.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        collectFromJsonValue(parsed, 0);
        return;
      } catch {
        // 回退至字符串/转义感知的混杂 JSON 块扫描器
      }
    }

    let cursor = 0;
    let parseAttempts = 0;
    let failedStarts = 0;
    let totalScanSteps = 0;
    const maxScanSteps = Math.max(source.length * 4, 256_000);

    while (cursor < source.length && results.length < limit) {
      if (
        parseAttempts >= MAX_JSON_BLOCK_PARSES ||
        failedStarts >= MAX_FAILED_JSON_STARTS ||
        totalScanSteps >= maxScanSteps
      ) {
        break;
      }

      const nextObj = source.indexOf("{", cursor);
      const nextArr = source.indexOf("[", cursor);
      let start = -1;
      if (nextObj !== -1 && nextArr !== -1) {
        start = Math.min(nextObj, nextArr);
      } else {
        start = nextObj !== -1 ? nextObj : nextArr;
      }
      if (start === -1) break;

      if (!looksLikeJsonContainerStart(source, start)) {
        cursor = start + 1;
        continue;
      }

      let depth = 0;
      let inString = false;
      let escaped = false;
      let aborted = false;
      let end = -1;

      for (let i = start; i < source.length; i += 1) {
        totalScanSteps += 1;
        if (totalScanSteps >= maxScanSteps) {
          aborted = true;
          break;
        }
        const ch = source[i];
        if (inString) {
          if (escaped) {
            escaped = false;
            continue;
          }
          if (ch === "\\") {
            escaped = true;
            continue;
          }
          if (ch === '"') {
            inString = false;
            continue;
          }
          // JSON 字符串字面量不允许包含未转义的原始换行/回车
          if (ch === "\n" || ch === "\r") {
            aborted = true;
            break;
          }
          continue;
        }

        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{" || ch === "[") {
          depth += 1;
        } else if (ch === "}" || ch === "]") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
          if (depth < 0) {
            aborted = true;
            break;
          }
        }
      }

      if (aborted || end === -1) {
        failedStarts += 1;
        cursor = start + 1;
        continue;
      }

      const slice = source.slice(start, end + 1);
      if (!UI_SCHEME_HINT_RE.test(slice)) {
        cursor = end + 1;
        continue;
      }

      parseAttempts += 1;
      try {
        const parsed = JSON.parse(slice);
        collectFromJsonValue(parsed, 0);
        cursor = end + 1;
      } catch {
        failedStarts += 1;
        cursor = start + 1;
      }
    }
  };

  try {
    scanText(output, 0);
  } catch {
    return results;
  }

  return results;
}

/** 内置纯本地安全 MCP App 示例资源，供 AppPreviewPane 一键沙箱预览与联调 */
export const BUILTIN_MCP_APP_SAMPLES: readonly McpAppSampleResource[] = [
  {
    id: "runtime-metrics",
    title: "Runtime Telemetry Card",
    titleZh: "运行指标交互看板",
    description: "Interactive SVG sparkline & metric switcher rendered offline via text/html+mcp.",
    descriptionZh: "离线交互式 SVG 指标趋势与时间窗切换工具卡片（text/html+mcp）。",
    uri: "ui://equaxis-demo/runtime-metrics",
    mimeType: "text/html+mcp",
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Runtime Telemetry Card</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0f172a;
      color: #e2e8f0;
    }
    .card {
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 12px;
      padding: 14px;
      background: linear-gradient(160deg, rgba(30, 41, 59, 0.92), rgba(15, 23, 42, 0.96));
    }
    .top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 12px;
    }
    .title { font-size: 14px; font-weight: 600; }
    .sub { font-size: 11px; color: #94a3b8; margin-top: 2px; }
    .tabs { display: flex; gap: 6px; }
    button {
      border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(15, 23, 42, 0.7);
      color: #cbd5e1;
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 11px;
      cursor: pointer;
    }
    button.active {
      background: #0284c7;
      border-color: #38bdf8;
      color: #ffffff;
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      margin-bottom: 12px;
    }
    .metric {
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 8px;
      padding: 8px 10px;
      background: rgba(15, 23, 42, 0.55);
    }
    .metric-label { font-size: 10px; color: #94a3b8; }
    .metric-val { font-size: 16px; font-weight: 700; margin-top: 3px; color: #38bdf8; }
    .chart-wrap {
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 8px;
      padding: 10px;
      background: rgba(2, 6, 23, 0.45);
    }
    .actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-top: 10px;
      font-size: 11px;
      color: #94a3b8;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="top">
      <div>
        <div class="title">Equaxis Agent Tool Telemetry</div>
        <div class="sub">Sandboxed ui:// interactive tool surface</div>
      </div>
      <div class="tabs" id="window-tabs">
        <button type="button" data-win="15m" class="active">15m</button>
        <button type="button" data-win="1h">1h</button>
        <button type="button" data-win="24h">24h</button>
      </div>
    </div>
    <div class="grid">
      <div class="metric">
        <div class="metric-label">Tool Calls</div>
        <div class="metric-val" id="m-calls">142</div>
      </div>
      <div class="metric">
        <div class="metric-label">P95 Latency</div>
        <div class="metric-val" id="m-latency">38 ms</div>
      </div>
      <div class="metric">
        <div class="metric-label">Policy Pass Rate</div>
        <div class="metric-val" id="m-pass">99.3%</div>
      </div>
    </div>
    <div class="chart-wrap">
      <svg id="spark" viewBox="0 0 360 76" width="100%" height="76" aria-label="Telemetry sparkline"></svg>
    </div>
    <div class="actions">
      <span id="status-text">Window: 15m (local fixture)</span>
      <button type="button" id="emit-snapshot">Emit Snapshot Action</button>
    </div>
  </div>
  <script>
    var DATA = {
      "15m": { calls: "142", latency: "38 ms", pass: "99.3%", pts: [24, 30, 28, 42, 39, 55, 51, 62, 58, 66] },
      "1h":  { calls: "584", latency: "44 ms", pass: "98.8%", pts: [18, 26, 35, 31, 46, 40, 52, 60, 54, 63] },
      "24h": { calls: "6,920", latency: "52 ms", pass: "99.1%", pts: [14, 22, 19, 34, 48, 45, 39, 57, 61, 68] }
    };
    var currentWin = "15m";
    function renderWindow(win) {
      currentWin = win;
      var item = DATA[win];
      document.getElementById("m-calls").textContent = item.calls;
      document.getElementById("m-latency").textContent = item.latency;
      document.getElementById("m-pass").textContent = item.pass;
      document.getElementById("status-text").textContent = "Window: " + win + " (local fixture)";
      var buttons = document.querySelectorAll("#window-tabs button");
      for (var i = 0; i < buttons.length; i += 1) {
        buttons[i].className = buttons[i].getAttribute("data-win") === win ? "active" : "";
      }
      var coords = item.pts.map(function (v, idx) {
        var x = Math.round((idx / (item.pts.length - 1)) * 344 + 8);
        var y = Math.round(70 - v * 0.9);
        return x + "," + y;
      }).join(" ");
      var svg = document.getElementById("spark");
      svg.innerHTML = '<polyline fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="' + coords + '" />';
    }
    document.getElementById("window-tabs").addEventListener("click", function (ev) {
      var btn = ev.target.closest("button[data-win]");
      if (!btn) return;
      var win = btn.getAttribute("data-win");
      renderWindow(win);
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("switch_telemetry_window", { window: win });
        window.EquaxisMcpApp.notify("info", "已切换时间窗口至 " + win);
      }
    });
    document.getElementById("emit-snapshot").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("export_telemetry_snapshot", {
          window: currentWin,
          calls: DATA[currentWin].calls
        });
        window.EquaxisMcpApp.notify("success", "已上报当前指标快照动作");
      }
    });
    renderWindow("15m");
  </script>
</body>
</html>`
  },
  {
    id: "patch-reviewer",
    title: "Patch Approval Card",
    titleZh: "变更审批交互卡片",
    description: "Interactive patch checklist & review decision card (application/vnd.mcp-ui+html).",
    descriptionZh: "带交互式检查项与自适应高度的变更审批卡片（application/vnd.mcp-ui+html）。",
    uri: "ui://equaxis-demo/patch-reviewer",
    mimeType: "application/vnd.mcp-ui+html",
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Patch Approval Card</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #111827;
      color: #f3f4f6;
    }
    .panel {
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 10px;
      padding: 14px;
      background: #1f2937;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
    }
    .badge {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.16);
      color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.35);
    }
    .item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      background: rgba(17, 24, 39, 0.55);
      margin-bottom: 6px;
      font-size: 12px;
      cursor: pointer;
    }
    .diff-box {
      margin-top: 8px;
      padding: 8px 10px;
      border-radius: 6px;
      background: #0b1220;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      line-height: 1.5;
      color: #cbd5e1;
      display: none;
    }
    .diff-box.open { display: block; }
    .add { color: #4ade80; }
    .del { color: #f87171; }
    .footer {
      display: flex;
      gap: 8px;
      margin-top: 12px;
      flex-wrap: wrap;
    }
    button {
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      border: 1px solid rgba(255, 255, 255, 0.15);
      background: #374151;
      color: #f9fafb;
    }
    button.primary {
      background: #059669;
      border-color: #10b981;
    }
    button.warn {
      background: #b45309;
      border-color: #f59e0b;
    }
  </style>
</head>
<body>
  <div class="panel">
    <div class="header">
      <strong>MCP Tool Review · sandbox-policy.ts</strong>
      <span class="badge">application/vnd.mcp-ui+html</span>
    </div>
    <label class="item"><input type="checkbox" checked data-check="csp" /> 校验严格 CSP 注入与 &lt;base&gt; 剥离</label>
    <label class="item"><input type="checkbox" checked data-check="nonce" /> 绑定 postMessage 随机 nonce 与来源校验</label>
    <label class="item"><input type="checkbox" data-check="manual" /> 人工复核沙箱边界策略</label>
    <div id="diff-preview" class="diff-box">
      <div class="del">- sandbox="allow-scripts allow-same-origin"</div>
      <div class="add">+ sandbox="allow-scripts"</div>
      <div class="add">+ default-src 'none'; connect-src 'none'; base-uri 'none'</div>
    </div>
    <div class="footer">
      <button type="button" id="toggle-diff">展开/收起补丁预览（自适应高度）</button>
      <button type="button" class="primary" id="approve-btn">批准应用补丁</button>
      <button type="button" class="warn" id="reject-btn">退回修改</button>
    </div>
  </div>
  <script>
    function selectedChecks() {
      var boxes = document.querySelectorAll('input[type="checkbox"]');
      var list = [];
      for (var i = 0; i < boxes.length; i += 1) {
        if (boxes[i].checked) list.push(boxes[i].getAttribute("data-check"));
      }
      return list;
    }
    document.getElementById("toggle-diff").addEventListener("click", function () {
      var box = document.getElementById("diff-preview");
      box.classList.toggle("open");
      if (window.EquaxisMcpApp) {
        var h = document.documentElement.scrollHeight;
        window.EquaxisMcpApp.resize(h);
        window.EquaxisMcpApp.notify("info", box.classList.contains("open") ? "已展开补丁预览" : "已收起补丁预览");
      }
    });
    document.getElementById("approve-btn").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("patch_decision", { decision: "approve", checks: selectedChecks() });
        window.EquaxisMcpApp.notify("success", "已发出批准决策动作");
      }
    });
    document.getElementById("reject-btn").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("patch_decision", { decision: "reject", checks: selectedChecks() });
        window.EquaxisMcpApp.notify("warn", "已发出退回修改动作");
      }
    });
  </script>
</body>
</html>`
  },
  {
    id: "csp-security-probe",
    title: "Sandbox Boundary Probe",
    titleZh: "沙箱与 CSP 安全边界自检",
    description: "Interactive verifier demonstrating opaque origin, connect-src 'none', and nonce guards.",
    descriptionZh: "交互式验证不透明源隔离、connect-src 'none' 阻断与伪造 nonce 拦截（text/html）。",
    uri: "ui://equaxis-demo/csp-security-probe",
    mimeType: "text/html",
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Sandbox Boundary Probe</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #090d16;
      color: #e5e7eb;
    }
    .box {
      border: 1px solid rgba(56, 189, 248, 0.28);
      border-radius: 10px;
      padding: 14px;
      background: #111827;
    }
    .row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin: 10px 0;
    }
    button {
      border: 1px solid rgba(148, 163, 184, 0.3);
      background: #1e293b;
      color: #f1f5f9;
      border-radius: 6px;
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    pre {
      margin: 8px 0 0;
      padding: 10px;
      border-radius: 8px;
      background: #020617;
      border: 1px solid rgba(148, 163, 184, 0.16);
      font-size: 11px;
      line-height: 1.5;
      white-space: pre-wrap;
      color: #93c5fd;
    }
  </style>
</head>
<body>
  <div class="box">
    <strong>MCP App 隔离边界现场验证</strong>
    <div class="row">
      <button type="button" id="probe-isolation">探测父窗体 / Storage 隔离</button>
      <button type="button" id="probe-network">探测外网 fetch 拦截</button>
      <button type="button" id="probe-forged-nonce">发送伪造 nonce 消息</button>
      <button type="button" id="probe-valid-action">发送合法 nonce 动作</button>
    </div>
    <pre id="probe-log">点击上方按钮验证当前沙箱运行态边界...</pre>
  </div>
  <script>
    var logEl = document.getElementById("probe-log");
    function appendLog(line) {
      logEl.textContent = line + "\\n" + logEl.textContent;
    }
    document.getElementById("probe-isolation").addEventListener("click", function () {
      var parentBlocked = false;
      var storageBlocked = false;
      try {
        void window.parent.document.title;
      } catch (err) {
        parentBlocked = true;
      }
      try {
        void window.localStorage.getItem("test");
      } catch (err) {
        storageBlocked = true;
      }
      var ok = parentBlocked && storageBlocked;
      appendLog((ok ? "[PASS] " : "[WARN] ") + "origin=" + String(window.origin) + " parentDomBlocked=" + parentBlocked + " localStorageBlocked=" + storageBlocked);
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("security_probe_isolation", {
          origin: String(window.origin),
          parentDomBlocked: parentBlocked,
          localStorageBlocked: storageBlocked
        });
      }
    });
    document.getElementById("probe-network").addEventListener("click", function () {
      try {
        fetch("https://example.com/ping").then(function () {
          appendLog("[FAIL] fetch 未被拦截");
        }).catch(function (err) {
          appendLog("[PASS] fetch 已被 CSP connect-src 'none' 阻断: " + String(err));
          if (window.EquaxisMcpApp) {
            window.EquaxisMcpApp.notify("success", "CSP connect-src 'none' 已阻断出网请求");
          }
        });
      } catch (err) {
        appendLog("[PASS] fetch 同步阻断: " + String(err));
      }
    });
    document.getElementById("probe-forged-nonce").addEventListener("click", function () {
      window.parent.postMessage({
        type: "mcp:action",
        nonce: "forged-invalid-nonce",
        payload: { action: "evil_spoof", params: { bypass: true } }
      }, "*");
      appendLog("[SENT] 已尝试投递伪造 nonce=forged-invalid-nonce（宿主事件日志应静默丢弃，不会出现 evil_spoof）");
    });
    document.getElementById("probe-valid-action").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("verified_probe_ping", { ok: true });
        appendLog("[SENT] 已通过合法 nonce 投递 verified_probe_ping");
      }
    });
  </script>
</body>
</html>`
  }
] as const;
