/**
 * 从工具输出文本与结构化载荷中安全提取并去重 MCP Apps（ui://）资源的纯函数模块。
 */

import {
  isPlainObject,
  normalizeMcpAppResource,
  sanitizeMcpAppTitle,
  type McpAppResourceInput,
  type NormalizedMcpAppResource
} from "./validate";

/** 会话内单条工具输出默认最多内联渲染的 MCP App 数量 */
export const MCP_APP_MAX_INLINE_ITEMS = 3;

const UI_SCHEME_HINT_RE = /ui:(?:\/\/|\\\/\\\/)/i;
const MAX_JSON_BLOCK_PARSES = 128;
const MAX_JSON_NEST_DEPTH = 10;
const MAX_JSON_TEXT_REPARSE_DEPTH = 2;
const MAX_FAILED_JSON_STARTS = 64;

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
        // catch-ok: 整体 JSON 解析失败时回退至字符串/转义感知的混杂 JSON 块扫描器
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
