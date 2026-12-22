/**
 * MCP Apps 沙箱 HTML 清洗、严格 CSP 强注入与一次性 nonce 桥接脚本构造模块。
 */

import { validateMcpAppResource, type McpAppResourceInput } from "./validate";

/**
 * 隔离 iframe 的最小权限 sandbox 属性。
 * 严禁包含 allow-same-origin、allow-top-navigation、allow-popups、allow-forms 等提权或逃逸能力。
 */
export const MCP_APP_IFRAME_SANDBOX = "allow-scripts" as const;

/** 强注入到沙箱文档 <head> 首部的严格内容安全策略（CSP，仅含 <meta> 合法指令；frame-ancestors 由主进程响应头强制下发） */
export const MCP_APP_STRICT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

export interface BuildSandboxedMcpAppOptions {
  /** 会话级随机一次性 nonce，用于绑定 iframe 与宿主 postMessage 校验 */
  nonce?: string;
  /** 可选主题提示（仅作为只读元信息注入桥接对象） */
  theme?: "dark" | "light";
}

const STRIPPED_META_HTTP_EQUIV = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "refresh"
]);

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

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  tab: "\t",
  newline: "\n",
  colon: ":",
  semi: ";",
  equals: "=",
  hyphen: "-",
  dash: "-",
  lowbar: "_",
  period: ".",
  comma: ","
};

function decodeHtmlNumericCodePoint(rawCode: number): string {
  if (!Number.isFinite(rawCode) || rawCode <= 0 || rawCode > 0x10ffff) {
    return "\uFFFD";
  }
  if (rawCode >= 0xd800 && rawCode <= 0xdfff) {
    return "\uFFFD";
  }
  return String.fromCodePoint(rawCode);
}

/** 解码属性中的数字（十进制/十六进制，含省略分号写法）与常见命名实体，防止 &#114;efresh 绕过 */
function decodeHtmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(
    /&#[xX]([0-9a-fA-F]+);?|&#([0-9]+);?|&([a-zA-Z]+);?/g,
    (match, hexPart?: string, decPart?: string, namedPart?: string) => {
      if (hexPart !== undefined) {
        return decodeHtmlNumericCodePoint(Number.parseInt(hexPart, 16));
      }
      if (decPart !== undefined) {
        return decodeHtmlNumericCodePoint(Number.parseInt(decPart, 10));
      }
      if (namedPart !== undefined) {
        const mapped = NAMED_HTML_ENTITIES[namedPart.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return match;
    }
  );
}

/** 提取 HTML 开始标签上的所有属性条目（小写键，保留重复属性并解码实体） */
function parseTagAttributes(tagSource: string): Array<{ name: string; value: string }> {
  const attrs: Array<{ name: string; value: string }> = [];
  const headEndIdx = tagSource.search(/[\s/>]/);
  if (headEndIdx === -1) return attrs;

  let cursor = headEndIdx;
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

    attrs.push({ name: rawName, value: decodeHtmlEntities(value) });
  }

  return attrs;
}

/** 按 WHATWG HTML5 注释状态机查找注释结束后的下标（未闭合返回 -1），兼容 `<!-->`、`<!--->` 与 `--!>` */
function findHtmlCommentEnd(html: string, start: number): number {
  if (html.startsWith("<!-->", start)) return start + 5;
  if (html.startsWith("<!--->", start)) return start + 6;
  const searchFrom = start + 4;
  const stdEnd = html.indexOf("-->", searchFrom);
  const bangEnd = html.indexOf("--!>", searchFrom);
  if (stdEnd === -1 && bangEnd === -1) return -1;
  if (stdEnd !== -1 && (bangEnd === -1 || stdEnd < bangEnd)) return stdEnd + 3;
  return bangEnd + 4;
}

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
      const commentEnd = findHtmlCommentEnd(html, lt);
      if (commentEnd === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, commentEnd);
      i = commentEnd;
      continue;
    }

    // 保留 <script> 与 <style> 原文区块，按 HTML5 规则匹配 </script[^>]*> 与 </style[^>]*>（含 </script/x>、</script foo>）
    const rawBlockMatch = /^<(script|style)(?=[\s/>])/i.exec(html.slice(lt));
    if (rawBlockMatch) {
      const openEnd = findTagCloseIndex(html, lt + 1);
      if (openEnd === -1) {
        out += html.slice(lt);
        break;
      }
      const tagName = rawBlockMatch[1].toLowerCase();
      const closeRe = new RegExp(`</${tagName}(?:>|(?:[\\t\\n\\f\\r /][^>]*>))`, "i");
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
      const hasForbiddenHttpEquiv = attrs.some((attr) => {
        if (attr.name !== "http-equiv") return false;
        const normalized = attr.value.replace(/[\u0000-\u001f\u007f]+/g, "").trim().toLowerCase();
        return STRIPPED_META_HTTP_EQUIV.has(normalized);
      });
      if (hasForbiddenHttpEquiv) {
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
      const commentEnd = findHtmlCommentEnd(html, cursor);
      if (commentEnd === -1) return html.length;
      cursor = commentEnd;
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
