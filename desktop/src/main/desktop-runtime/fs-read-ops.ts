import fs from "node:fs";
import path from "node:path";
import type * as P from "../../shared/protocol.js";
import type { NativeClient } from "../native-client.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

export type RichMediaKind = NonNullable<P.FileReadResult["mediaKind"]>;

interface MediaSpec {
  kind: RichMediaKind;
  mime: string;
  maxBytes: number;
}

const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const PDF_MAX_BYTES = 20 * 1024 * 1024;
const AV_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TEXT_MAX_BYTES = 512 * 1024;
const SESSION_RANGE_SCAN_MAX_BYTES = 8 * 1024 * 1024;
const FALLBACK_BFS_MAX_DEPTH = 3;
const FALLBACK_BFS_MAX_DIRS_PER_ROOT = 80;
const FALLBACK_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "build",
  "dist",
  "target",
  ".fetchcontent-cache",
  "extern",
  "vendor",
  ".pi",
  ".equaxis"
]);
const scannedSessionMtime = new WeakMap<WorkspaceAuthManager, Map<string, number>>();

const MEDIA_FORMATS: Record<string, MediaSpec> = {
  png: { kind: "image", mime: "image/png", maxBytes: IMAGE_MAX_BYTES },
  jpg: { kind: "image", mime: "image/jpeg", maxBytes: IMAGE_MAX_BYTES },
  jpeg: { kind: "image", mime: "image/jpeg", maxBytes: IMAGE_MAX_BYTES },
  gif: { kind: "image", mime: "image/gif", maxBytes: IMAGE_MAX_BYTES },
  webp: { kind: "image", mime: "image/webp", maxBytes: IMAGE_MAX_BYTES },
  bmp: { kind: "image", mime: "image/bmp", maxBytes: IMAGE_MAX_BYTES },
  ico: { kind: "image", mime: "image/x-icon", maxBytes: IMAGE_MAX_BYTES },
  avif: { kind: "image", mime: "image/avif", maxBytes: IMAGE_MAX_BYTES },
  pdf: { kind: "pdf", mime: "application/pdf", maxBytes: PDF_MAX_BYTES },
  mp3: { kind: "audio", mime: "audio/mpeg", maxBytes: AV_MAX_BYTES },
  wav: { kind: "audio", mime: "audio/wav", maxBytes: AV_MAX_BYTES },
  ogg: { kind: "audio", mime: "audio/ogg", maxBytes: AV_MAX_BYTES },
  m4a: { kind: "audio", mime: "audio/mp4", maxBytes: AV_MAX_BYTES },
  flac: { kind: "audio", mime: "audio/flac", maxBytes: AV_MAX_BYTES },
  aac: { kind: "audio", mime: "audio/aac", maxBytes: AV_MAX_BYTES },
  mp4: { kind: "video", mime: "video/mp4", maxBytes: AV_MAX_BYTES },
  webm: { kind: "video", mime: "video/webm", maxBytes: AV_MAX_BYTES },
  mov: { kind: "video", mime: "video/quicktime", maxBytes: AV_MAX_BYTES }
};

function resolveMediaSpec(filePath: string): MediaSpec | null {
  const ext = path.extname(filePath).replace(/^\./, "").toLowerCase();
  return MEDIA_FORMATS[ext] ?? null;
}

function isAbsolutePathLike(target: string): boolean {
  return path.isAbsolute(target) || /^[A-Za-z]:[/\\]/.test(target) || target.startsWith("/");
}

function normalizeCmp(target: string): string {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isPathWithinCanonical(rootCanonical: string, targetCanonical: string): boolean {
  const rel = path.relative(normalizeCmp(rootCanonical), normalizeCmp(targetCanonical));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readMediaFile(
  realPath: string,
  relPath: string,
  resolvedRoot: string,
  readOnlyExternal: boolean,
  spec: MediaSpec
): P.FileReadResult {
  const stat = fs.statSync(realPath);
  if (stat.size > spec.maxBytes) {
    return {
      relPath,
      content: "",
      bytes: stat.size,
      lines: 0,
      truncated: true,
      binary: true,
      mediaKind: spec.kind,
      mimeType: spec.mime,
      resolvedRoot,
      absPath: realPath,
      readOnlyExternal
    };
  }
  const buf = fs.readFileSync(realPath);
  return {
    relPath,
    content: "",
    bytes: buf.length,
    lines: 0,
    truncated: false,
    binary: true,
    mediaKind: spec.kind,
    mimeType: spec.mime,
    dataUrl: `data:${spec.mime};base64,${buf.toString("base64")}`,
    resolvedRoot,
    absPath: realPath,
    readOnlyExternal
  };
}

function readExternalTextFile(
  realPath: string,
  relPath: string,
  resolvedRoot: string,
  maxBytes: number
): P.FileReadResult {
  const stat = fs.statSync(realPath);
  const limit = Math.max(1024, Math.min(Number(maxBytes) || DEFAULT_TEXT_MAX_BYTES, 4 * 1024 * 1024));
  const readSize = Math.min(stat.size, limit);
  const fd = fs.openSync(realPath, "r");
  let buf = Buffer.alloc(readSize);
  try {
    if (readSize > 0) {
      const actual = fs.readSync(fd, buf, 0, readSize, 0);
      if (actual < readSize) buf = buf.subarray(0, actual);
    }
  } finally {
    fs.closeSync(fd);
  }
  const sampleLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }
  if (isBinary) {
    return {
      relPath,
      content: "",
      bytes: stat.size,
      lines: 0,
      truncated: stat.size > limit,
      binary: true,
      resolvedRoot,
      absPath: realPath,
      readOnlyExternal: true
    };
  }
  const content = buf.toString("utf8");
  const lines = content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length;
  return {
    relPath,
    content,
    bytes: stat.size,
    lines,
    truncated: stat.size > limit,
    binary: false,
    resolvedRoot,
    absPath: realPath,
    readOnlyExternal: true
  };
}

function cleanExtractedPath(raw: string): string | null {
  let text = String(raw ?? "").trim();
  if (!text || /[\r\n\0]/.test(text)) return null;
  if (/^(?:https?:\/\/|wss?:\/\/|mailto:|data:|javascript:|about:)/i.test(text)) return null;
  if (/^[A-Za-z]:\/\//i.test(text)) return null;
  if (/^file:\/\//i.test(text)) {
    let body = text.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(body)) body = body.slice("localhost".length);
    try {
      body = decodeURIComponent(body);
    } catch {
      // catch-ok: 非法百分号编码忽略
      return null;
    }
    if (/^\/[A-Za-z]:[/\\]/.test(body)) body = body.slice(1);
    text = body;
  }
  text = text
    .replace(/#L\d+(?:-L?\d+)?$/i, "")
    .replace(/:(\d+)(?::\d+)?(?:-L?\d+(?::\d+)?)?$/i, "");
  text = text.replace(/[.,;:'")\]}>]+$/, "").replace(/\/{2,}/g, "/").trim();
  if (!text || !isAbsolutePathLike(text)) return null;
  return text;
}

/** 从工具参数/输出或消息文本中提取候选磁盘绝对文件路径（支持 Windows MSYS2 `/c/...`） */
export function extractAbsFilePathsFromText(
  text: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const src = String(text ?? "");
  if (!src || src.length > 250_000) return [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate) return;
    const cleaned = cleanExtractedPath(candidate);
    if (cleaned) seen.add(cleaned);
  };

  for (const m of src.matchAll(/"(?:path|file_path|filePath|absPath|target_file)"\s*:\s*"((?:\\.|[^"\\\r\n])+)"/g)) {
    try {
      add(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      // catch-ok: 非标准 JSON 字符串转义回退按双反斜杠归一化
      add(m[1].replace(/\\\\/g, "/"));
    }
  }
  for (const m of src.matchAll(/file:\/\/\/[^\s"'`<>()[\]{}]+/gi)) {
    add(m[0]);
  }
  for (const m of src.matchAll(/(?:^|[\s"'`(=[{,])([A-Za-z]:(?:\\|\/(?!\/))[^\s"'`<>|*?()[\]{},;]+)/g)) {
    add(m[1]);
  }
  if (platform === "win32") {
    for (const m of src.matchAll(/(?:^|[\s"'`(=[:])\/([a-zA-Z])\/([^\s"'`<>|*?()[\]{},;&|\\]+)/g)) {
      add(`${m[1].toUpperCase()}:/${m[2]}`);
    }
  }
  for (const m of src.matchAll(/(?:^|[\s"'`(=[:])(\/(?:Users|home|tmp|var|opt|srv|mnt|Volumes|workspace|app|root|etc|usr|private)\/[^\s"'`<>|*?()[\]{},;]+)/g)) {
    add(m[1]);
  }
  return [...seen];
}

function registerCandidateTextPaths(workspaceAuth: WorkspaceAuthManager, text: string | undefined): void {
  if (!text) return;
  for (const candidate of extractAbsFilePathsFromText(text)) {
    workspaceAuth.authorizeReadOnlyPreviewPath(candidate);
  }
}

/** 将用户点击的一键授权外部文件路径加入当前会话只读预览白名单（严禁绕过敏感路径校验或升级为写权限） */
export function authorizeReadOnlyTarget(
  workspaceAuth: WorkspaceAuthManager,
  targetPath: string
): { ok: boolean; authorizedPath: string | null } {
  const authorizedPath = workspaceAuth.authorizeReadOnlyPreviewPath(targetPath);
  return { ok: Boolean(authorizedPath), authorizedPath };
}

/** 从历史会话消息的工具调用、附件与正文链接中提取并注册只读外部预览白名单 */
export function registerReadOnlyPathsFromMessages(
  workspaceAuth: WorkspaceAuthManager,
  messages: readonly P.ChatMessage[] | undefined
): void {
  if (!Array.isArray(messages) || messages.length === 0) return;
  for (const msg of messages) {
    if (Array.isArray(msg.tools)) {
      for (const tool of msg.tools) {
        registerCandidateTextPaths(workspaceAuth, tool.filePath);
        registerCandidateTextPaths(workspaceAuth, tool.argsSummary);
        registerCandidateTextPaths(workspaceAuth, tool.output);
      }
    }
    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (att.path && isAbsolutePathLike(att.path)) {
          workspaceAuth.authorizeReadOnlyPreviewPath(att.path);
        }
      }
    }
    if (typeof msg.text === "string") {
      registerCandidateTextPaths(workspaceAuth, msg.text);
    }
  }
}

/** 从分段加载的历史会话及其持久化 JSONL 中的早期工具调用补充注册只读外部预览白名单 */
export function registerReadOnlyPathsFromSessionRange(
  workspaceAuth: WorkspaceAuthManager,
  page: P.SessionReadRangeResult | null | undefined
): void {
  if (!page) return;
  registerReadOnlyPathsFromMessages(workspaceAuth, page.messages);
  if (!page.hasMoreBefore || !page.sessionPath) return;

  try {
    const st = fs.statSync(page.sessionPath);
    if (!st.isFile() || st.size > SESSION_RANGE_SCAN_MAX_BYTES) return;
    let cache = scannedSessionMtime.get(workspaceAuth);
    if (!cache) {
      cache = new Map<string, number>();
      scannedSessionMtime.set(workspaceAuth, cache);
    }
    const cacheKey = normalizeCmp(page.sessionPath);
    if (cache.get(cacheKey) === st.mtimeMs) return;
    cache.set(cacheKey, st.mtimeMs);

    const raw = fs.readFileSync(page.sessionPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line || !line.includes('"toolCall"')) continue;
      registerCandidateTextPaths(workspaceAuth, line);
    }
  } catch {
    // catch-ok: 历史 JSONL 回溯扫描失败不影响会话分页展示
  }
}

/** 从实时流式事件提取工具调用触达的外部文件路径并加入只读预览白名单 */
export function registerReadOnlyPathsFromEvent(
  workspaceAuth: WorkspaceAuthManager,
  event: P.AgentStreamEvent
): void {
  if (!event) return;
  if (event.type === "tool_start") {
    registerCandidateTextPaths(workspaceAuth, event.tool?.filePath);
    registerCandidateTextPaths(workspaceAuth, event.tool?.argsSummary);
    registerCandidateTextPaths(workspaceAuth, event.tool?.output);
    return;
  }
  if (event.type === "tool_update" || event.type === "tool_end") {
    registerCandidateTextPaths(workspaceAuth, event.output);
  }
}

function trySafeFileInsideDir(
  workspaceAuth: WorkspaceAuthManager,
  dir: string,
  relPath: string
): { canonical: string; resolvedRoot: string } | null {
  const canonDir = workspaceAuth.resolveCanonicalOrAbs(path.resolve(dir));
  const candidateCanon = workspaceAuth.resolveCanonicalOrAbs(path.resolve(dir, relPath));
  if (!isPathWithinCanonical(canonDir, candidateCanon)) return null;
  if (!workspaceAuth.isZenActive() && workspaceAuth.isSensitivePath(candidateCanon)) return null;
  try {
    const st = fs.statSync(candidateCanon);
    if (st.isFile()) {
      return { canonical: candidateCanon, resolvedRoot: path.resolve(dir) };
    }
  } catch {
    // catch-ok: 候选回退路径不存在时继续探测下一目录
  }
  return null;
}

function tryResolveFallbackFile(
  workspaceAuth: WorkspaceAuthManager,
  relPath: string,
  activeRootCanon: string
): { canonical: string; resolvedRoot: string } | null {
  const cleanRel = String(relPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
  if (!cleanRel || cleanRel.includes("\0") || isAbsolutePathLike(cleanRel)) return null;
  const segs = cleanRel.split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) return null;

  const dedupSeen = new Set<string>();
  const candidateRoots: string[] = [];
  const pushRoot = (dir: string | undefined) => {
    const trimmed = typeof dir === "string" ? dir.trim() : "";
    if (!trimmed) return;
    const key = normalizeCmp(trimmed);
    if (dedupSeen.has(key)) return;
    dedupSeen.add(key);
    candidateRoots.push(trimmed);
  };

  pushRoot(activeRootCanon);
  for (const dir of [...workspaceAuth.getReadOnlyPreviewDirs()].reverse()) {
    pushRoot(dir);
  }
  for (const dir of workspaceAuth.getAuthorizedWorkspaceRoots()) {
    pushRoot(dir);
  }

  for (const dir of candidateRoots) {
    const hit = trySafeFileInsideDir(workspaceAuth, dir, cleanRel);
    if (hit) return hit;
  }

  // 对无目录前缀或省略顶层子目录的相对简写，在只读白名单目录与当前工作区内做有界浅层 BFS
  const bfsSeen = new Set<string>();
  const bfsRoots: string[] = [];
  for (const dir of [...workspaceAuth.getReadOnlyPreviewDirs()].reverse()) {
    const key = normalizeCmp(dir);
    if (!bfsSeen.has(key)) {
      bfsSeen.add(key);
      bfsRoots.push(dir);
    }
  }
  if (activeRootCanon) {
    const key = normalizeCmp(activeRootCanon);
    if (!bfsSeen.has(key)) {
      bfsSeen.add(key);
      bfsRoots.push(activeRootCanon);
    }
  }

  for (const baseDir of bfsRoots) {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: baseDir, depth: 0 }];
    let visited = 0;
    while (queue.length > 0 && visited < FALLBACK_BFS_MAX_DIRS_PER_ROOT) {
      const current = queue.shift()!;
      visited += 1;
      if (current.depth > 0) {
        const hit = trySafeFileInsideDir(workspaceAuth, current.dir, cleanRel);
        if (hit) {
          return { canonical: hit.canonical, resolvedRoot: path.resolve(baseDir) };
        }
      }
      if (current.depth >= FALLBACK_BFS_MAX_DEPTH) continue;
      try {
        const entries = fs.readdirSync(current.dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const lowerName = entry.name.toLowerCase();
          if (FALLBACK_SKIP_DIRS.has(lowerName) || lowerName.startsWith(".")) continue;
          const childDir = path.join(current.dir, entry.name);
          const childCanon = workspaceAuth.resolveCanonicalOrAbs(childDir);
          if (!isPathWithinCanonical(workspaceAuth.resolveCanonicalOrAbs(baseDir), childCanon)) continue;
          if (workspaceAuth.isSensitivePath(childCanon)) continue;
          queue.push({ dir: childDir, depth: current.depth + 1 });
        }
      } catch {
        // catch-ok: 无权限或不可枚举子目录跳过
      }
    }
  }

  return null;
}

async function readCanonicalFile(
  workspaceAuth: WorkspaceAuthManager,
  nativeClient: NativeClient,
  canonical: string,
  outRelPath: string,
  resolvedRoot: string,
  readOnlyExternal: boolean,
  maxBytes?: number
): Promise<P.FileReadResult> {
  const mediaSpec = resolveMediaSpec(canonical);
  if (mediaSpec) {
    return readMediaFile(canonical, outRelPath, resolvedRoot, readOnlyExternal, mediaSpec);
  }
  const matchedAuthRoot = workspaceAuth.findMatchingAuthorizedRoot(canonical);
  if (matchedAuthRoot) {
    const matchedAuthCanon = workspaceAuth.resolveCanonicalOrAbs(matchedAuthRoot);
    const relToAuth = path.relative(matchedAuthCanon, canonical).replace(/\\/g, "/");
    const res = await nativeClient.fsRead({
      root: path.resolve(matchedAuthRoot),
      relPath: relToAuth,
      maxBytes
    });
    return { ...res, relPath: outRelPath, resolvedRoot, absPath: canonical, readOnlyExternal };
  }
  return readExternalTextFile(canonical, outRelPath, resolvedRoot, maxBytes ?? DEFAULT_TEXT_MAX_BYTES);
}

/** 统一读取工作区内或已获准跨工作区的文本/富媒体文件 */
export async function readWorkspaceOrExternalFile(
  workspaceAuth: WorkspaceAuthManager,
  nativeClient: NativeClient,
  params: { root: string; relPath: string; absPath?: string; maxBytes?: number }
): Promise<P.FileReadResult> {
  const relTrimmed = String(params.relPath ?? "").trim();
  const absTrimmed = typeof params.absPath === "string" ? params.absPath.trim() : "";
  const explicitAbs = absTrimmed || (isAbsolutePathLike(relTrimmed) ? relTrimmed : "");

  if (explicitAbs) {
    if (explicitAbs.includes("\0")) throw new Error("EXTERNAL_PATH_UNAUTHORIZED: NUL byte rejected");
    let canonical = workspaceAuth.resolveCanonicalOrAbs(path.resolve(explicitAbs));
    const matchedAuthRoot = workspaceAuth.findMatchingAuthorizedRoot(canonical);
    const allowed =
      workspaceAuth.isZenActive() ||
      Boolean(matchedAuthRoot) ||
      workspaceAuth.isReadOnlyPreviewPath(canonical);
    if (!allowed) {
      throw new Error(`EXTERNAL_PATH_UNAUTHORIZED: ${explicitAbs}`);
    }

    const activeRootRaw = String(params.root ?? "").trim();
    const activeRootCanon = activeRootRaw ? workspaceAuth.resolveCanonicalOrAbs(path.resolve(activeRootRaw)) : "";
    let fallbackRoot: string | null = null;
    let fileExists = false;
    try {
      fileExists = fs.statSync(canonical).isFile();
    } catch {
      // catch-ok: 目标文件不存在时尝试跨工作区只读目录回退
    }

    if (!fileExists && relTrimmed && !isAbsolutePathLike(relTrimmed)) {
      const hit = tryResolveFallbackFile(workspaceAuth, relTrimmed, activeRootCanon);
      if (hit) {
        canonical = hit.canonical;
        fallbackRoot = hit.resolvedRoot;
        fileExists = true;
      }
    }
    if (!fileExists) {
      throw new Error(`FILE_NOT_FOUND: ${explicitAbs}`);
    }

    const effectiveAuthRoot = fallbackRoot
      ? workspaceAuth.findMatchingAuthorizedRoot(canonical)
      : matchedAuthRoot;
    const insideActive = Boolean(activeRootCanon && isPathWithinCanonical(activeRootCanon, canonical));
    const readOnlyExternal = !insideActive;
    const matchedAuthCanon = effectiveAuthRoot ? workspaceAuth.resolveCanonicalOrAbs(effectiveAuthRoot) : "";
    const resolvedRoot = insideActive
      ? path.resolve(activeRootRaw)
      : fallbackRoot
        ? path.resolve(fallbackRoot)
        : effectiveAuthRoot
          ? path.resolve(effectiveAuthRoot)
          : path.dirname(canonical);
    const outRelPath = insideActive
      ? path.relative(activeRootCanon, canonical).replace(/\\/g, "/")
      : fallbackRoot && !isAbsolutePathLike(relTrimmed)
        ? path.relative(workspaceAuth.resolveCanonicalOrAbs(fallbackRoot), canonical).replace(/\\/g, "/")
        : relTrimmed && !isAbsolutePathLike(relTrimmed)
          ? relTrimmed.replace(/\\/g, "/")
          : matchedAuthCanon
            ? path.relative(matchedAuthCanon, canonical).replace(/\\/g, "/")
            : path.basename(canonical);

    return readCanonicalFile(
      workspaceAuth,
      nativeClient,
      canonical,
      outRelPath,
      resolvedRoot,
      readOnlyExternal,
      params.maxBytes
    );
  }

  const authRoot = workspaceAuth.assertAuthorizedWorkspace(params.root, "root");
  if (!relTrimmed || relTrimmed.includes("\0")) {
    throw new Error("FILE_NOT_FOUND: empty path");
  }
  const canonicalRoot = workspaceAuth.resolveCanonicalOrAbs(authRoot);
  const canonicalTarget = workspaceAuth.resolveCanonicalOrAbs(path.resolve(authRoot, relTrimmed));
  if (!isPathWithinCanonical(canonicalRoot, canonicalTarget)) {
    throw new Error(`EXTERNAL_PATH_UNAUTHORIZED: ${relTrimmed}`);
  }

  let fileExists = false;
  try {
    fileExists = fs.statSync(canonicalTarget).isFile();
  } catch {
    // catch-ok: 当前工作区缺失时继续尝试会话外部白名单目录回退
  }

  if (!fileExists) {
    const hit = tryResolveFallbackFile(workspaceAuth, relTrimmed, canonicalRoot);
    if (!hit) {
      throw new Error(`FILE_NOT_FOUND: ${relTrimmed}`);
    }
    const insideActive = isPathWithinCanonical(canonicalRoot, hit.canonical);
    const outRel = path
      .relative(workspaceAuth.resolveCanonicalOrAbs(hit.resolvedRoot), hit.canonical)
      .replace(/\\/g, "/");
    return readCanonicalFile(
      workspaceAuth,
      nativeClient,
      hit.canonical,
      outRel || relTrimmed.replace(/\\/g, "/"),
      hit.resolvedRoot,
      !insideActive,
      params.maxBytes
    );
  }

  const normalizedRel = path.relative(canonicalRoot, canonicalTarget).replace(/\\/g, "/");
  return readCanonicalFile(
    workspaceAuth,
    nativeClient,
    canonicalTarget,
    normalizedRel,
    authRoot,
    false,
    params.maxBytes
  );
}

const TREE_HEAVY_LAZY_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  ".fetchcontent-cache",
  "build",
  "dist",
  "__pycache__",
  ".venv",
  "venv"
]);
const TREE_MAX_ENTRIES_PER_DIR = 400;
const TREE_MAX_TOTAL_NODES = 1500;

function isTreeEntryDirectory(fullPath: string, entry: fs.Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(fullPath).isDirectory();
  } catch {
    // catch-ok: 损坏符号链接按非目录处理
    return false;
  }
}

/**
 * 读取工作区或跨工作区文件树：
 * - 普通模式下默认复用 Rust 原生树（尊重 `.gitignore` 并过滤重型目录）；
 * - 开启 `includeAll`、浏览只读外部目录或启用 Zen 模式时，全量枚举目录（含隐藏文件与被忽略目录，重型目录懒加载展开）。
 */
export async function readWorkspaceOrExternalTree(
  workspaceAuth: WorkspaceAuthManager,
  nativeClient: NativeClient,
  params: { root: string; relPath?: string; depth?: number; includeAll?: boolean }
): Promise<P.FileTreeNode[]> {
  const rootRaw = String(params.root ?? "").trim();
  if (!rootRaw || rootRaw.includes("\0")) {
    throw new Error("Missing or invalid workspace root");
  }
  const relArgRaw = typeof params.relPath === "string" ? params.relPath.trim() : "";
  if (relArgRaw.includes("\0")) {
    throw new Error("Invalid tree relPath: NUL byte rejected");
  }

  const isZen = workspaceAuth.isZenActive();
  const isAuthWs = workspaceAuth.isAuthorizedPath(rootRaw);
  const isReadOnlyDir = workspaceAuth.isReadOnlyPreviewPath(rootRaw);
  if (!isZen && !isAuthWs && !isReadOnlyDir) {
    workspaceAuth.assertAuthorizedWorkspace(rootRaw, "root");
  }

  if (!params.includeAll && isAuthWs) {
    const authRoot = workspaceAuth.assertAuthorizedWorkspace(rootRaw, "root");
    return await nativeClient.fsTree({
      root: authRoot,
      relPath: relArgRaw || undefined,
      depth: params.depth
    });
  }

  const rootResolved = path.resolve(rootRaw);
  const rootCanon = workspaceAuth.resolveCanonicalOrAbs(rootResolved);
  const cleanRel = relArgRaw.replace(/\\/g, "/").replace(/^\/+/, "");
  const baseDir = cleanRel ? path.resolve(rootResolved, cleanRel) : rootResolved;
  const baseCanon = workspaceAuth.resolveCanonicalOrAbs(baseDir);
  if (cleanRel && !isPathWithinCanonical(rootCanon, baseCanon)) {
    throw new Error(`EXTERNAL_PATH_UNAUTHORIZED: ${relArgRaw}`);
  }
  if (!isZen && !isAuthWs && workspaceAuth.isSensitivePath(baseCanon)) {
    throw new Error(`EXTERNAL_PATH_UNAUTHORIZED: ${relArgRaw || rootRaw}`);
  }
  let baseStat: fs.Stats;
  try {
    baseStat = fs.statSync(baseCanon);
  } catch {
    // catch-ok: 目标目录不存在时给出明确错误
    throw new Error(`FILE_NOT_FOUND: ${baseDir}`);
  }
  if (!baseStat.isDirectory()) {
    throw new Error(`FILE_NOT_FOUND: ${baseDir}`);
  }

  const maxDepth = Math.max(1, Math.min(Number(params.depth) || 3, 6));
  const visitedCanons = new Set<string>();
  let totalNodes = 0;

  const walkDir = (dirPath: string, prefixRel: string, depth: number): P.FileTreeNode[] => {
    if (totalNodes >= TREE_MAX_TOTAL_NODES) return [];
    const canon = workspaceAuth.resolveCanonicalOrAbs(dirPath);
    if (!isZen && !isPathWithinCanonical(rootCanon, canon)) return [];
    const canonKey = process.platform === "win32" ? canon.toLowerCase() : canon;
    if (visitedCanons.has(canonKey)) return [];
    visitedCanons.add(canonKey);

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      // catch-ok: 无权访问的系统目录或隐藏系统卷静默跳过
      return [];
    }

    const mapped: Array<{ entry: fs.Dirent; isDir: boolean; fullPath: string }> = [];
    for (const entry of dirents) {
      const fullPath = path.join(dirPath, entry.name);
      // 阻断工作区或只读外部目录内的软链 / NTFS Junction 逃逸至 rootCanon 之外，并过滤外部只读树中的敏感文件
      if (!isZen) {
        if (entry.isSymbolicLink()) {
          const childCanon = workspaceAuth.resolveCanonicalOrAbs(fullPath);
          if (!isPathWithinCanonical(rootCanon, childCanon)) continue;
        }
        if (!isAuthWs && workspaceAuth.isSensitivePath(fullPath)) continue;
      }
      const isDir = isTreeEntryDirectory(fullPath, entry);
      mapped.push({ entry, isDir, fullPath });
    }
    mapped.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.entry.name.localeCompare(b.entry.name, undefined, { sensitivity: "base" });
    });

    const nodes: P.FileTreeNode[] = [];
    const limit = Math.min(mapped.length, TREE_MAX_ENTRIES_PER_DIR);
    for (let i = 0; i < limit; i += 1) {
      if (totalNodes >= TREE_MAX_TOTAL_NODES) break;
      const { entry, isDir, fullPath } = mapped[i];
      const nodeRel = prefixRel ? `${prefixRel}/${entry.name}` : entry.name;
      totalNodes += 1;

      if (!isDir) {
        nodes.push({ name: entry.name, relPath: nodeRel, kind: "file" });
        continue;
      }

      const lower = entry.name.toLowerCase();
      const isHeavyLazy = TREE_HEAVY_LAZY_DIRS.has(lower);
      const shouldDescend = depth + 1 < maxDepth && !isHeavyLazy && totalNodes < TREE_MAX_TOTAL_NODES;
      nodes.push({
        name: entry.name,
        relPath: nodeRel,
        kind: "dir",
        ...(shouldDescend ? { children: walkDir(fullPath, nodeRel, depth + 1) } : {})
      });
    }
    return nodes;
  };

  return walkDir(baseDir, cleanRel, 0);
}
