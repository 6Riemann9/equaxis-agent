import type { PreviewServerState } from "@shared/protocol";

export interface ChatFileTarget {
  relPath: string;
  displayText: string;
  isHtml: boolean;
  line?: number;
}

const REL_PATH_WITH_SLASH_EXTS = new Set([
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "json5",
  "md",
  "mdx",
  "yaml",
  "yml",
  "xml",
  "svg",
  "sql",
  "py",
  "rs",
  "toml",
  "go",
  "java",
  "c",
  "h",
  "cpp",
  "hpp",
  "php",
  "rb",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "vue",
  "svelte",
  "astro",
  "txt",
  "log",
  "conf",
  "ini",
  "cfg",
  "env",
  "lock",
  "csv"
]);

const BARE_FILENAME_EXTS = new Set([
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "json5",
  "md",
  "mdx",
  "yaml",
  "yml",
  "xml",
  "svg",
  "sql",
  "py",
  "rs",
  "toml",
  "go",
  "java",
  "c",
  "h",
  "cpp",
  "hpp",
  "php",
  "rb",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "vue",
  "svelte",
  "astro",
  "txt",
  "csv",
  "lock"
]);

const WRITE_TOOL_RE = /^(?:write|write_file|create_file|edit)$/i;
const EXCLUDED_AUTO_PREVIEW_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "tests",
  "test",
  "__tests__",
  "fixtures",
  "coverage"
]);

function unwrapQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isHtmlFilePath(filePath: string): boolean {
  const clean = String(filePath ?? "").split(/[?#]/)[0].trim();
  return /\.html?$/i.test(clean);
}

/**
 * 将聊天消息或工具摘要中的内联代码/链接解析为当前工作区内的安全相对文件路径。
 * 严格排除 URL、命令片段、版本号、十六进制错误码及工作区外路径。
 */
export function resolveChatFileTarget(rawText: string, cwd: string): ChatFileTarget | null {
  const original = String(rawText ?? "").trim();
  if (!original || /[\r\n\0]/.test(original)) return null;

  let text = unwrapQuotes(original);
  if (!text) return null;

  if (/^(?:https?:\/\/|wss?:\/\/|mailto:|data:|javascript:|about:|\$)/i.test(text)) {
    return null;
  }
  if (text.startsWith("-") || text.startsWith("@")) {
    return null;
  }

  if (/^file:\/\//i.test(text)) {
    let uriBody = text.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(uriBody)) {
      uriBody = uriBody.slice("localhost".length);
    }
    try {
      uriBody = decodeURIComponent(uriBody);
    } catch {
      return null;
    }
    if (/^\/[A-Za-z]:[\\/]/.test(uriBody)) {
      uriBody = uriBody.slice(1);
    }
    text = uriBody;
  }

  let line: number | undefined;
  const hashMatch = /#L(\d+)(?:-L?\d+)?$/i.exec(text);
  if (hashMatch && hashMatch.index > 0) {
    line = Number(hashMatch[1]);
    text = text.slice(0, hashMatch.index);
  } else {
    const colonMatch = /:(\d+)(?::\d+)?$/.exec(text);
    if (colonMatch && colonMatch.index > 1) {
      line = Number(colonMatch[1]);
      text = text.slice(0, colonMatch.index);
    }
  }

  const cleanText = text.replace(/\\/g, "/");
  if (!cleanText || cleanText.endsWith("/")) {
    return null;
  }

  const normCwd = String(cwd ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!normCwd) return null;

  const isWinAbs = /^[A-Za-z]:\//.test(cleanText);
  const isPosixAbs = cleanText.startsWith("/");
  if (isWinAbs || isPosixAbs) {
    const caseInsensitive = isWinAbs || /^[A-Za-z]:\//.test(normCwd);
    const cmpText = caseInsensitive ? cleanText.toLowerCase() : cleanText;
    const cmpPrefix = `${caseInsensitive ? normCwd.toLowerCase() : normCwd}/`;
    if (!cmpText.startsWith(cmpPrefix)) {
      return null;
    }
    const relPath = cleanText.slice(normCwd.length + 1).replace(/^\/+/, "");
    if (!relPath) return null;
    const segs = relPath.split("/");
    if (segs.some((seg) => !seg || seg === "." || seg === "..")) {
      return null;
    }
    const base = segs[segs.length - 1];
    if (!base || base.endsWith(".")) return null;
    return {
      relPath,
      displayText: original,
      isHtml: isHtmlFilePath(relPath),
      ...(typeof line === "number" && Number.isFinite(line) ? { line } : {})
    };
  }

  if (/\s/.test(cleanText)) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(cleanText)) {
    return null;
  }

  const relPath = cleanText.replace(/^(?:\.\/)+/, "");
  if (!relPath) return null;

  const segs = relPath.split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }

  const base = segs[segs.length - 1];
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return null;
  }

  const ext = base.slice(dotIdx + 1).toLowerCase();
  const allowedExts = segs.length > 1 ? REL_PATH_WITH_SLASH_EXTS : BARE_FILENAME_EXTS;
  if (!allowedExts.has(ext)) {
    return null;
  }

  return {
    relPath,
    displayText: original,
    isHtml: isHtmlFilePath(relPath),
    ...(typeof line === "number" && Number.isFinite(line) ? { line } : {})
  };
}

/**
 * 判断工具写入结束事件是否应自动在 Preview 面板打开该 HTML 文件。
 * 排除测试目录与构建产物，并在已有运行中 dev server（script 模式）时不抢占预览面板。
 */
export function shouldAutoPreviewWrittenHtml(params: {
  toolName: string;
  argsSummary: string;
  status: string;
  cwd: string;
  isActiveSession: boolean;
  topMode: string;
  sidebarView: string;
  previewState: Pick<PreviewServerState, "status" | "mode"> | null;
}): string | null {
  if (params.status !== "done") return null;
  if (!params.isActiveSession) return null;
  if (params.topMode !== "code" || params.sidebarView !== "sessions") return null;
  if (!WRITE_TOOL_RE.test(params.toolName.trim())) return null;

  const target = resolveChatFileTarget(params.argsSummary, params.cwd);
  if (!target || !target.isHtml) return null;

  const segments = target.relPath.split("/");
  if (segments.some((seg) => EXCLUDED_AUTO_PREVIEW_DIRS.has(seg.toLowerCase()))) {
    return null;
  }

  if (params.previewState?.status === "running" && params.previewState?.mode === "script") {
    return null;
  }

  return target.relPath;
}
