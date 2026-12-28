import type { ChatMessage, FileTreeNode, PreviewServerState } from "@shared/protocol";

export interface ChatFileTarget {
  relPath: string;
  displayText: string;
  isHtml: boolean;
  line?: number;
  absPath?: string;
  isExternal?: boolean;
}

export interface ResolveChatFileOptions {
  allowExternalAbs?: boolean;
  workspaceRelPaths?: readonly string[];
  sessionToolPaths?: readonly string[];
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
  "csv",
  "tsv",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "flac",
  "aac",
  "mp4",
  "webm",
  "mov",
  "inl",
  "cc",
  "cxx",
  "hh",
  "hxx",
  "cmake",
  "kt",
  "swift",
  "dart",
  "zig",
  "lua",
  "tex"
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
  "tsv",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "flac",
  "aac",
  "mp4",
  "webm",
  "mov",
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

function toPlatformAbsPath(slashAbsPath: string, hintPath: string): string {
  if (/^[A-Za-z]:\//.test(slashAbsPath) || hintPath.includes("\\")) {
    return slashAbsPath.replace(/\//g, "\\");
  }
  return slashAbsPath;
}

/** 拼接工作区绝对路径与相对路径（自适应 Windows/POSIX 分隔符） */
export function joinWorkspaceAbsPath(cwd: string, relPath: string): string {
  const cleanRel = relPath.replace(/^[\\/]+/, "");
  const cleanCwd = String(cwd ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleanCwd) return cleanRel;
  if (/^[A-Za-z]:/.test(cleanCwd) || cleanCwd.includes("\\")) {
    return `${cleanCwd.replace(/\//g, "\\")}\\${cleanRel.replace(/\//g, "\\")}`;
  }
  return `${cleanCwd}/${cleanRel.replace(/\\/g, "/")}`;
}

function isUnsafeExternalAbs(slashAbsPath: string): boolean {
  let norm = String(slashAbsPath ?? "")
    .trim()
    .replace(/\\/g, "/");
  // 拦截 Windows 设备/全局命名空间（\\?\GlobalRoot\..., \\.\Pipe\... 等）
  if (/^\/+(?:\?|\.)\/+(?:globalroot|device|pipe|harddisk|volume)/i.test(norm)) {
    return true;
  }
  // 剥离 Windows 扩展长度/设备前缀（\\?\C:\..., //?/C:/..., //./C:/..., ///?/C:/...）
  norm = norm.replace(/^\/+(?:\?|\.)\/+/, "/");
  // 折叠连续斜杠（如 C://Windows, //etc/ssl, ///etc/hosts）
  norm = norm.replace(/\/{2,}/g, "/");
  // 剥离盘符前的多余前导斜杠（如 /C:/Windows -> C:/Windows）
  norm = norm.replace(/^\/([a-zA-Z]:\/)/, "$1");
  // 归一化 MSYS / Git Bash (/c/...) 与 WSL (/mnt/c/...) 盘符路径
  norm = norm.replace(/^\/mnt\/([a-zA-Z])\/(.*)$/i, "$1:/$2");
  norm = norm.replace(/^\/([a-zA-Z])\/(.*)$/, "$1:/$2");

  const lower = norm.toLowerCase();
  if (
    /^[a-z]:\/windows(?:\/|$)/.test(lower) ||
    /^[a-z]:\/programdata\/microsoft\/crypto(?:\/|$)/.test(lower) ||
    /^\/(?:unc\/)?[^/]+\/[a-z]\$\/(?:windows|programdata\/microsoft\/crypto)(?:\/|$)/.test(lower) ||
    /^\/(?:private\/)?etc(?:\/|$)/.test(lower) ||
    /^\/(?:proc|sys|dev)(?:\/|$)/.test(lower)
  ) {
    return true;
  }
  const segs = lower.split("/").filter(Boolean);
  if (segs.includes("..")) {
    return true;
  }
  if (
    segs.some(
      (s) =>
        s === ".ssh" ||
        s === ".gnupg" ||
        s === ".aws" ||
        s === ".kube" ||
        s === ".docker" ||
        s === ".azure" ||
        s === ".gcloud"
    )
  ) {
    return true;
  }
  const base = segs[segs.length - 1] ?? "";
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".netrc" ||
    base === ".npmrc" ||
    base === ".pypirc" ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.endsWith(".kdbx") ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519") ||
    base === "auth.json" ||
    base === "vault.json" ||
    base === "hub.token" ||
    base === "credentials.json" ||
    base === "credentials.enc" ||
    base === "pa-config.json" ||
    base === "token.json"
  ) {
    return true;
  }
  const configDirIdx = segs.findIndex((s) => s === ".equaxis" || s === ".pi");
  if (
    configDirIdx >= 0 &&
    segs
      .slice(configDirIdx + 1)
      .some((seg) => /(?:vault|secret|token|credential|auth)/i.test(seg))
  ) {
    return true;
  }
  return false;
}

/** 展平工作区文件树中的所有文件相对路径 */
export function flattenFileTreeRelPaths(nodes: readonly FileTreeNode[] | undefined | null): string[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const out: string[] = [];
  const walk = (list: readonly FileTreeNode[]) => {
    for (const node of list) {
      if (node.kind === "file" && node.relPath) {
        out.push(node.relPath.replace(/\\/g, "/"));
      } else if (node.children && node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

function extractAbsPathsFromSnippet(text: string, isWindowsHint = false): string[] {
  if (!text || text.length > 150_000) return [];
  const out: string[] = [];
  const cleanCandidate = (raw: string | undefined) => {
    if (!raw) return;
    let body = raw.trim();
    if (/^[A-Za-z]:\/\//i.test(body)) return;
    if (/^file:\/\//i.test(body)) {
      body = body.replace(/^file:\/\//i, "");
      if (/^localhost\//i.test(body)) body = body.slice("localhost".length);
      try {
        body = decodeURIComponent(body);
      } catch {
        // catch-ok: 非法百分号编码忽略
        return;
      }
      if (/^\/[A-Za-z]:[/\\]/.test(body)) body = body.slice(1);
    }
    body = body
      .replace(/#L\d+(?:-L?\d+)?$/i, "")
      .replace(/:(\d+)(?::\d+)?(?:-L?\d+(?::\d+)?)?$/i, "");
    body = body.replace(/[.,;:'")\]}>]+$/, "").replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    if (!body || /[\r\n\0]/.test(body)) return;
    if (/^(?:[A-Za-z]:\/|\/)/.test(body) && !isUnsafeExternalAbs(body)) {
      out.push(body);
    }
  };

  for (const m of text.matchAll(/"(?:path|file_path|filePath|absPath|target_file)"\s*:\s*"((?:\\.|[^"\\\r\n])+)"/g)) {
    try {
      cleanCandidate(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      // catch-ok: 非标准 JSON 字符串转义回退按双反斜杠归一化
      cleanCandidate(m[1].replace(/\\\\/g, "/"));
    }
  }
  for (const m of text.matchAll(/file:\/\/\/[^\s"'`<>()[\]{}]+/gi)) {
    cleanCandidate(m[0]);
  }
  for (const m of text.matchAll(/(?:^|[\s"'`(=[{,])([A-Za-z]:(?:\\|\/(?!\/))[^\s"'`<>|*?()[\]{},;]+)/g)) {
    cleanCandidate(m[1]);
  }
  if (isWindowsHint || /[A-Za-z]:[/\\]/.test(text)) {
    for (const m of text.matchAll(/(?:^|[\s"'`(=[:])\/([a-zA-Z])\/([^\s"'`<>|*?()[\]{},;&|\\]+)/g)) {
      cleanCandidate(`${m[1].toUpperCase()}:/${m[2]}`);
    }
  }
  for (const m of text.matchAll(/(?:^|[\s"'`(=[:])(\/(?:Users|home|tmp|var|opt|srv|mnt|Volumes|workspace|app|root)\/[^\s"'`<>|*?()[\]{},;]+)/g)) {
    cleanCandidate(m[1]);
  }
  return out;
}

/** 从对话消息工具调用参数/输出、附件与正文链接中收集会话触达的绝对文件路径（权威工具路径置后以优先生效） */
export function collectSessionToolFilePaths(
  messages: readonly ChatMessage[] | undefined | null,
  cwd?: string
): string[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const isWin = Boolean(cwd && /^[A-Za-z]:[/\\]/.test(cwd));
  const primarySeen = new Set<string>();
  const secondarySeen = new Set<string>();
  const addTo = (target: Set<string>, paths: readonly string[]) => {
    for (const p of paths) {
      if (p) target.add(p);
    }
  };
  for (const msg of messages) {
    if (Array.isArray(msg.tools)) {
      for (const tool of msg.tools) {
        if (typeof tool.filePath === "string") addTo(primarySeen, extractAbsPathsFromSnippet(tool.filePath, isWin));
        if (typeof tool.argsSummary === "string") addTo(primarySeen, extractAbsPathsFromSnippet(tool.argsSummary, isWin));
        if (typeof tool.output === "string") addTo(secondarySeen, extractAbsPathsFromSnippet(tool.output, isWin));
      }
    }
    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (att.path && /^(?:[A-Za-z]:[/\\]|\/)/.test(att.path)) {
          addTo(primarySeen, extractAbsPathsFromSnippet(att.path, isWin));
        }
      }
    }
    if (typeof msg.text === "string") {
      addTo(secondarySeen, extractAbsPathsFromSnippet(msg.text, isWin));
    }
  }
  const out: string[] = [];
  for (const p of secondarySeen) {
    if (!primarySeen.has(p)) out.push(p);
  }
  for (const p of primarySeen) {
    out.push(p);
  }
  return out;
}

function isPathInsideCwdNormalized(slashAbs: string, normCwd: string): boolean {
  if (!normCwd) return false;
  const caseInsensitive = /^[A-Za-z]:\//.test(slashAbs) || /^[A-Za-z]:\//.test(normCwd);
  const cmpTarget = caseInsensitive ? slashAbs.toLowerCase() : slashAbs;
  const cmpCwd = caseInsensitive ? normCwd.toLowerCase() : normCwd;
  return cmpTarget === cmpCwd || cmpTarget.startsWith(`${cmpCwd}/`);
}

function inferExternalSessionRoots(sessionToolPaths: readonly string[], normCwd: string): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const pushRoot = (candidate: string | undefined) => {
    const clean = String(candidate ?? "").trim().replace(/\/+$/, "");
    if (!clean) return;
    if (clean.split("/").filter(Boolean).length < 2) return;
    if (isUnsafeExternalAbs(clean) || isPathInsideCwdNormalized(clean, normCwd)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(clean);
  };

  for (let i = sessionToolPaths.length - 1; i >= 0; i -= 1) {
    const slash = String(sessionToolPaths[i] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!slash || isUnsafeExternalAbs(slash) || isPathInsideCwdNormalized(slash, normCwd)) continue;
    const segs = slash.split("/").filter(Boolean);
    const base = segs[segs.length - 1] ?? "";
    const dotIdx = base.lastIndexOf(".");
    const ext = dotIdx > 0 && dotIdx < base.length - 1 ? base.slice(dotIdx + 1).toLowerCase() : "";
    if (!ext || !REL_PATH_WITH_SLASH_EXTS.has(ext)) {
      pushRoot(slash);
    }
    const markerMatch = /^(.*?)\/(?:src|include|docs|test|tests|lib|scripts|samples|benchmark|packages|shared|desktop|assets)(?:\/|$)/i.exec(
      slash
    );
    if (markerMatch && markerMatch[1]) {
      pushRoot(markerMatch[1]);
    }
  }
  return roots;
}

function matchWorkspaceRelPath(relPath: string, workspaceRelPaths: readonly string[]): string | null {
  if (workspaceRelPaths.length === 0) return null;
  const targetLower = relPath.toLowerCase();
  for (const candidate of workspaceRelPaths) {
    if (candidate.toLowerCase() === targetLower) return candidate;
  }
  const suffix = `/${targetLower}`;
  const suffixHits: string[] = [];
  for (const candidate of workspaceRelPaths) {
    if (candidate.toLowerCase().endsWith(suffix)) suffixHits.push(candidate);
  }
  return suffixHits.length === 1 ? suffixHits[0] : null;
}

function matchSessionToolAbsPath(relPath: string, sessionToolPaths: readonly string[]): string | null {
  if (sessionToolPaths.length === 0) return null;
  const targetLower = relPath.replace(/\\/g, "/").toLowerCase();
  const suffix = `/${targetLower}`;
  let matched: string | null = null;
  for (const raw of sessionToolPaths) {
    const slash = raw.replace(/\\/g, "/");
    const lower = slash.toLowerCase();
    if (lower === targetLower || lower.endsWith(suffix)) {
      matched = slash;
    }
  }
  return matched;
}

/**
 * 将聊天消息或工具摘要中的内联代码/链接解析为文件链接目标。
 * 保持 2 参数调用时的工作区严格隔离行为；传入 options 时支持关联跨工作区绝对路径与工具触达路径。
 */
export function resolveChatFileTarget(
  rawText: string,
  cwd: string,
  options?: ResolveChatFileOptions
): ChatFileTarget | null {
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
    const colonMatch = /:(\d+)(?::\d+)?(?:-L?\d+(?::\d+)?)?$/i.exec(text);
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
  if (!normCwd && !options?.allowExternalAbs) return null;

  const withMeta = Boolean(options);
  const isWinAbs = /^[A-Za-z]:\//.test(cleanText);
  const isPosixAbs = cleanText.startsWith("/");
  if (isWinAbs || isPosixAbs) {
    const caseInsensitive = isWinAbs || /^[A-Za-z]:\//.test(normCwd);
    const cmpText = caseInsensitive ? cleanText.toLowerCase() : cleanText;
    const cmpPrefix = normCwd ? `${caseInsensitive ? normCwd.toLowerCase() : normCwd}/` : "";
    const inWorkspace = Boolean(cmpPrefix && cmpText.startsWith(cmpPrefix));
    if (inWorkspace) {
      const relPath = cleanText.slice(normCwd.length + 1).replace(/^\/+/, "");
      if (!relPath) return null;
      const segs = relPath.split("/");
      if (segs.some((seg) => !seg || seg === "." || seg === "..")) return null;
      const base = segs[segs.length - 1];
      if (!base || base.endsWith(".")) return null;
      return {
        relPath,
        displayText: original,
        isHtml: isHtmlFilePath(relPath),
        ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
        ...(withMeta ? { absPath: toPlatformAbsPath(cleanText, text), isExternal: false } : {})
      };
    }

    if (!options?.allowExternalAbs || isUnsafeExternalAbs(cleanText)) {
      return null;
    }
    const segs = cleanText.split("/").filter(Boolean);
    if (segs.some((seg) => seg === "." || seg === "..")) return null;
    const base = segs[segs.length - 1];
    if (!base || base.endsWith(".")) return null;
    const dotIdx = base.lastIndexOf(".");
    if (dotIdx <= 0 || dotIdx === base.length - 1) return null;
    const ext = base.slice(dotIdx + 1).toLowerCase();
    if (!REL_PATH_WITH_SLASH_EXTS.has(ext)) return null;
    const displayRel = segs.length >= 2 ? segs.slice(-2).join("/") : base;
    return {
      relPath: displayRel,
      displayText: original,
      isHtml: isHtmlFilePath(base),
      ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
      absPath: toPlatformAbsPath(cleanText, text),
      isExternal: true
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

  if (withMeta && options?.workspaceRelPaths) {
    const wsHit = matchWorkspaceRelPath(relPath, options.workspaceRelPaths);
    if (wsHit) {
      return {
        relPath: wsHit,
        displayText: original,
        isHtml: isHtmlFilePath(wsHit),
        ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
        absPath: joinWorkspaceAbsPath(normCwd, wsHit),
        isExternal: false
      };
    }
  }

  if (withMeta && options?.sessionToolPaths) {
    const toolAbs = matchSessionToolAbsPath(relPath, options.sessionToolPaths);
    if (toolAbs) {
      const caseInsensitive = /^[A-Za-z]:\//.test(toolAbs) || /^[A-Za-z]:\//.test(normCwd);
      const cmpTool = caseInsensitive ? toolAbs.toLowerCase() : toolAbs;
      const cmpPrefix = normCwd ? `${caseInsensitive ? normCwd.toLowerCase() : normCwd}/` : "";
      const inside = Boolean(cmpPrefix && cmpTool.startsWith(cmpPrefix));
      if (!inside && isUnsafeExternalAbs(toolAbs)) {
        return null;
      }
      const resolvedRel = inside ? toolAbs.slice(normCwd.length + 1).replace(/^\/+/, "") : relPath;
      return {
        relPath: resolvedRel,
        displayText: original,
        isHtml: isHtmlFilePath(resolvedRel),
        ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
        absPath: toPlatformAbsPath(toolAbs, cwd || toolAbs),
        isExternal: !inside
      };
    }
  }

  if (
    withMeta &&
    options?.workspaceRelPaths &&
    options.workspaceRelPaths.length > 0 &&
    options?.sessionToolPaths &&
    options.sessionToolPaths.length > 0
  ) {
    const extRoots = inferExternalSessionRoots(options.sessionToolPaths, normCwd);
    if (extRoots.length > 0) {
      if (relPath.includes("/")) {
        const inferredAbs = `${extRoots[0]}/${relPath}`;
        if (isUnsafeExternalAbs(inferredAbs)) {
          return null;
        }
        return {
          relPath,
          displayText: original,
          isHtml: isHtmlFilePath(relPath),
          ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
          absPath: toPlatformAbsPath(inferredAbs, cwd || extRoots[0]),
          isExternal: true
        };
      }
      return {
        relPath,
        displayText: original,
        isHtml: isHtmlFilePath(relPath),
        ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
        isExternal: true
      };
    }
  }

  return {
    relPath,
    displayText: original,
    isHtml: isHtmlFilePath(relPath),
    ...(typeof line === "number" && Number.isFinite(line) ? { line } : {}),
    ...(withMeta ? { absPath: joinWorkspaceAbsPath(normCwd, relPath), isExternal: false } : {})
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
