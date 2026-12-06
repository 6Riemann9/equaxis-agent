/**
 * MCP Apps（ui://）资源校验、MIME 归一化、字节度量与对象安全校验基础模块。
 *
 * 保持零 DOM / 零 Node 依赖。
 */

/** 允许渲染的 MCP App HTML 资源 MIME 白名单 */
export const MCP_APP_ALLOWED_MIME_TYPES = [
  "text/html",
  "text/html+mcp",
  "application/vnd.mcp-ui+html"
] as const;

export type McpAppAllowedMimeType = (typeof MCP_APP_ALLOWED_MIME_TYPES)[number];

/** MCP App HTML 资源最大体积上限（512 KB） */
export const MCP_APP_MAX_HTML_BYTES = 512 * 1024;

/** ui:// 资源 URI 最大字符长度 */
export const MCP_APP_MAX_URI_LENGTH = 2048;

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

export interface McpAppSampleResource extends McpAppResourceInput {
  id: string;
  title: string;
  titleZh: string;
  description: string;
  descriptionZh: string;
  mimeType: McpAppAllowedMimeType;
}

const ALLOWED_MIME_SET = new Set<string>(MCP_APP_ALLOWED_MIME_TYPES);

// 匹配 ASCII 控制字符、C1 控制字符与任意空白符，防止 URL 解析器静默吞掉换行或制表符
const UNSAFE_URI_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\s\\]/;
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_URI_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MIME_WITH_OPTIONAL_CHARSET_RE =
  /^([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)(?:\s*;\s*charset\s*=\s*["']?(?:utf-8|utf8|us-ascii)["']?)?$/i;

const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sanitizeMcpAppTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : undefined;
}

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

/** 格式化字节数展示（用于 Preview 沙箱信息栏） */
export function formatMcpAppBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}
