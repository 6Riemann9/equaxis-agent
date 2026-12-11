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
  text = text.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:(\d+)(?::\d+)?$/, "");
  text = text.replace(/[.,;:'")\]}>]+$/, "").replace(/\/{2,}/g, "/").trim();
  if (!text || !isAbsolutePathLike(text)) return null;
  return text;
}

/** 从工具参数/输出或消息文本中提取候选磁盘绝对文件路径 */
export function extractAbsFilePathsFromText(text: string): string[] {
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
  for (const m of src.matchAll(/[A-Za-z]:[/\\][^\s"'`<>|*?()[\]{},;]+/g)) {
    add(m[0]);
  }
  for (const m of src.matchAll(/(?:^|[\s"'`(=\[:])(\/(?:Users|home|tmp|var|opt|srv|mnt|Volumes|workspace|app|root|etc|usr|private)\/[^\s"'`<>|*?()[\]{},;]+)/g)) {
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

/** 从历史会话消息的工具调用、附件与正文链接中提取并注册只读外部预览白名单 */
export function registerReadOnlyPathsFromMessages(
  workspaceAuth: WorkspaceAuthManager,
  messages: readonly P.ChatMessage[] | undefined
): void {
  if (!Array.isArray(messages) || messages.length === 0) return;
  for (const msg of messages) {
    if (Array.isArray(msg.tools)) {
      for (const tool of msg.tools) {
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

/** 从实时流式事件提取工具调用触达的外部文件路径并加入只读预览白名单 */
export function registerReadOnlyPathsFromEvent(
  workspaceAuth: WorkspaceAuthManager,
  event: P.AgentStreamEvent
): void {
  if (!event) return;
  if (event.type === "tool_start") {
    registerCandidateTextPaths(workspaceAuth, event.tool?.argsSummary);
    registerCandidateTextPaths(workspaceAuth, event.tool?.output);
    return;
  }
  if (event.type === "tool_update" || event.type === "tool_end") {
    registerCandidateTextPaths(workspaceAuth, event.output);
  }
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
    const canonical = workspaceAuth.resolveCanonicalOrAbs(path.resolve(explicitAbs));
    const matchedAuthRoot = workspaceAuth.findMatchingAuthorizedRoot(canonical);
    const allowed = Boolean(matchedAuthRoot) || workspaceAuth.isReadOnlyPreviewPath(canonical);
    if (!allowed) {
      throw new Error(`EXTERNAL_PATH_UNAUTHORIZED: ${explicitAbs}`);
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(canonical);
    } catch {
      // catch-ok: 目标文件不存在时转为语义化 FILE_NOT_FOUND 报错
      throw new Error(`FILE_NOT_FOUND: ${explicitAbs}`);
    }
    if (!st.isFile()) {
      throw new Error(`FILE_NOT_FOUND: ${explicitAbs}`);
    }

    const activeRootRaw = String(params.root ?? "").trim();
    const activeRootCanon = activeRootRaw ? workspaceAuth.resolveCanonicalOrAbs(path.resolve(activeRootRaw)) : "";
    const insideActive = Boolean(activeRootCanon && isPathWithinCanonical(activeRootCanon, canonical));
    const readOnlyExternal = !insideActive;
    const matchedAuthCanon = matchedAuthRoot ? workspaceAuth.resolveCanonicalOrAbs(matchedAuthRoot) : "";
    const outRelPath = insideActive
      ? path.relative(activeRootCanon, canonical).replace(/\\/g, "/")
      : relTrimmed && !isAbsolutePathLike(relTrimmed)
        ? relTrimmed.replace(/\\/g, "/")
        : matchedAuthCanon
          ? path.relative(matchedAuthCanon, canonical).replace(/\\/g, "/")
          : path.basename(canonical);
    const resolvedRoot = insideActive
      ? path.resolve(activeRootRaw)
      : matchedAuthRoot
        ? path.resolve(matchedAuthRoot)
        : path.dirname(canonical);

    const mediaSpec = resolveMediaSpec(canonical);
    if (mediaSpec) {
      return readMediaFile(canonical, outRelPath, resolvedRoot, readOnlyExternal, mediaSpec);
    }
    if (matchedAuthRoot) {
      const relToAuth = path.relative(matchedAuthCanon, canonical).replace(/\\/g, "/");
      const res = await nativeClient.fsRead({
        root: path.resolve(matchedAuthRoot),
        relPath: relToAuth,
        maxBytes: params.maxBytes
      });
      return { ...res, relPath: outRelPath, resolvedRoot, absPath: canonical, readOnlyExternal };
    }
    return readExternalTextFile(
      canonical,
      outRelPath,
      resolvedRoot,
      params.maxBytes ?? DEFAULT_TEXT_MAX_BYTES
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
  let targetStat: fs.Stats;
  try {
    targetStat = fs.statSync(canonicalTarget);
  } catch {
    // catch-ok: 目标文件不存在时转为语义化 FILE_NOT_FOUND 报错
    throw new Error(`FILE_NOT_FOUND: ${relTrimmed}`);
  }
  if (!targetStat.isFile()) {
    throw new Error(`FILE_NOT_FOUND: ${relTrimmed}`);
  }

  const normalizedRel = path.relative(canonicalRoot, canonicalTarget).replace(/\\/g, "/");
  const mediaSpec = resolveMediaSpec(canonicalTarget);
  if (mediaSpec) {
    return readMediaFile(canonicalTarget, normalizedRel, authRoot, false, mediaSpec);
  }
  const res = await nativeClient.fsRead({ root: authRoot, relPath: relTrimmed, maxBytes: params.maxBytes });
  return { ...res, resolvedRoot: authRoot, absPath: canonicalTarget, readOnlyExternal: false };
}
