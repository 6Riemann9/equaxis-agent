import type {
  ChatMessage,
  ChatMessageAttachment,
  InlineReviewComment,
  PromptImageAttachment
} from "../../shared/protocol";
import {
  buildQuoteSummaryTitle,
  serializeQuotePromptBlock
} from "../../shared/prompt-instruction";
import { createTranslator } from "./i18n";
import {
  appendCommandAttachment,
  createCommandAttachment,
  makeAttachmentId,
  MAX_COMPOSER_COMMANDS,
  type ComposerCommandAttachment
} from "./composer-command-attachments";

export {
  appendCommandAttachment,
  createCommandAttachment,
  MAX_COMPOSER_COMMANDS,
  type ComposerCommandAttachment
};

export const MAX_COMPOSER_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_FILE_BYTES = MAX_ATTACHMENT_FILE_BYTES;
export const MAX_TEXT_FILE_BYTES = MAX_ATTACHMENT_FILE_BYTES;
export const MAX_TEXT_FILE_CHARS = 48_000;
export const MAX_TOTAL_ATTACHMENT_BYTES = MAX_ATTACHMENT_FILE_BYTES;

export interface ComposerImageAttachment {
  id: string;
  kind: "image";
  name: string;
  mimeType: string;
  size: number;
  data: string;
  previewUrl: string;
  path?: string;
}

export interface ComposerFileAttachment {
  id: string;
  kind: "file";
  name: string;
  mimeType: string;
  size: number;
  content: string;
  truncated?: boolean;
  path?: string;
}

export interface ComposerFileRefAttachment {
  id: string;
  kind: "file-ref";
  name: string;
  mimeType: string;
  size: number;
  path: string;
  reason: "size-limit" | "binary";
}

export interface ComposerFolderAttachment {
  id: string;
  kind: "folder";
  name: string;
  path: string;
}

export interface ComposerQuoteAttachment {
  id: string;
  kind: "quote";
  name: string;
  content: string;
}

export interface ComposerMentionAttachment {
  id: string;
  kind: "mention";
  path: string;
  name: string;
}

export type ComposerAttachment =
  | ComposerImageAttachment
  | ComposerFileAttachment
  | ComposerFileRefAttachment
  | ComposerFolderAttachment
  | ComposerQuoteAttachment
  | ComposerCommandAttachment
  | ComposerMentionAttachment;

export const MAX_COMPOSER_MENTIONS = 12;

const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "image/svg+xml"
]);

const KNOWN_BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".wav",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".wasm",
  ".sqlite",
  ".db",
  ".class",
  ".pyc",
  ".o",
  ".a",
  ".lib"
]);

const KNOWN_TEXT_EXTS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".markdown",
  ".json",
  ".jsonc",
  ".json5",
  ".jsonl",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".xml",
  ".svg",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".env",
  ".py",
  ".pyi",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".graphql",
  ".gql",
  ".prisma",
  ".proto",
  ".csv",
  ".tsv",
  ".log",
  ".vue",
  ".svelte",
  ".astro",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".dockerignore",
  ".npmrc",
  ".nvmrc"
]);

const KNOWN_TEXT_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "readme",
  "license",
  "changelog",
  "procfile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".dockerignore",
  ".env",
  ".env.local",
  ".env.example"
]);

export function isSupportedImageMime(mime: string): boolean {
  return SUPPORTED_IMAGE_MIMES.has(mime.trim().toLowerCase());
}

export function isLikelyTextFile(fileName: string, mime: string): boolean {
  const lowerMime = mime.trim().toLowerCase();
  if (lowerMime.startsWith("text/") || TEXT_MIME_EXACT.has(lowerMime)) {
    return true;
  }

  const base = fileName.trim().toLowerCase().split(/[/\\]/).pop() ?? "";
  if (!base) return false;
  if (KNOWN_TEXT_BASENAMES.has(base)) return true;

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) {
    // 无扩展名的文件在 MIME 为空时按文本容许常见工程配置
    return lowerMime === "" || lowerMime === "application/octet-stream";
  }
  const ext = base.slice(dotIdx);
  if (KNOWN_BINARY_EXTS.has(ext)) return false;
  if (KNOWN_TEXT_EXTS.has(ext)) return true;

  return lowerMime === "" && !KNOWN_BINARY_EXTS.has(ext);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function createQuoteAttachment(rawText: string): ComposerQuoteAttachment | null {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;
  return {
    id: makeAttachmentId(),
    kind: "quote",
    name: buildQuoteSummaryTitle(normalized),
    content: normalized
  };
}

export function countRealAttachments(existing: readonly ComposerAttachment[]): number {
  return existing.filter((item) => item.kind !== "command" && item.kind !== "mention").length;
}

export function appendFolderAttachments(
  existing: ComposerAttachment[],
  rawPaths: readonly string[],
  locale: "zh" | "en" = "zh",
  resolveName: (rawPath: string) => string = (raw) => raw.split(/[/\\]/).filter(Boolean).pop() || raw
): { next: ComposerAttachment[]; added: ComposerAttachment[]; errors: string[] } {
  const t = createTranslator(locale);
  const next = [...existing];
  const added: ComposerAttachment[] = [];
  const errors: string[] = [];
  let currentCount = countRealAttachments(next);

  for (const rawPath of rawPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    if (next.some((a) => a.kind === "folder" && a.path.toLowerCase() === trimmed.toLowerCase())) {
      continue;
    }
    if (currentCount >= MAX_COMPOSER_ATTACHMENTS) {
      errors.push(t("ccs.att.tooMany", { max: MAX_COMPOSER_ATTACHMENTS }));
      break;
    }
    const folderAtt: ComposerFolderAttachment = {
      id: makeAttachmentId(),
      kind: "folder",
      name: resolveName(trimmed),
      path: trimmed
    };
    next.push(folderAtt);
    added.push(folderAtt);
    currentCount += 1;
  }

  return { next, added, errors };
}

export function appendQuoteAttachment(
  existing: ComposerAttachment[],
  rawText: string
): ComposerAttachment[] {
  const quote = createQuoteAttachment(rawText);
  if (!quote) return existing;
  if (existing.some((item) => item.kind === "quote" && item.content === quote.content)) {
    return existing;
  }
  if (countRealAttachments(existing) >= MAX_COMPOSER_ATTACHMENTS) {
    return existing;
  }
  return [...existing, quote];
}

export function createMentionAttachment(rawPath: string): ComposerMentionAttachment | null {
  const cleaned = rawPath.trim().replace(/^@+/, "").trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/[/\\]/).filter(Boolean);
  const name = parts[parts.length - 1] ?? cleaned;
  return {
    id: makeAttachmentId(),
    kind: "mention",
    path: cleaned,
    name
  };
}

export function appendMentionAttachment(
  existing: ComposerAttachment[],
  rawPath: string
): ComposerAttachment[] {
  const mention = createMentionAttachment(rawPath);
  if (!mention) return existing;
  const targetLower = mention.path.toLowerCase();
  if (existing.some((item) => item.kind === "mention" && item.path.toLowerCase() === targetLower)) {
    return existing;
  }
  const mentionCount = existing.filter((item) => item.kind === "mention").length;
  if (mentionCount >= MAX_COMPOSER_MENTIONS) {
    return existing;
  }
  return [...existing, mention];
}

export function removeLastInlineTokenAttachment(existing: ComposerAttachment[]): ComposerAttachment[] {
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    const kind = existing[i]?.kind;
    if (kind === "command" || kind === "mention") {
      return [...existing.slice(0, i), ...existing.slice(i + 1)];
    }
  }
  return existing;
}

export function removeLastCommandAttachment(existing: ComposerAttachment[]): ComposerAttachment[] {
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    if (existing[i]?.kind === "command") {
      return [...existing.slice(0, i), ...existing.slice(i + 1)];
    }
  }
  return existing;
}

export function formatAttachmentPromptPrefix(attachments: ComposerAttachment[]): string {
  if (attachments.length === 0) return "";
  const blocks: string[] = [];

  for (const item of attachments) {
    if (item.kind === "command" || item.kind === "mention") {
      continue;
    } else if (item.kind === "quote") {
      const serialized = serializeQuotePromptBlock(item.content);
      if (serialized) blocks.push(serialized);
    } else if (item.kind === "folder") {
      blocks.push(`<attached_folder path="${escapeXmlAttr(item.path)}" />`);
    } else if (item.kind === "file-ref") {
      const sizeAttr = escapeXmlAttr(formatByteSize(item.size));
      const mimeAttr = item.mimeType ? ` mime="${escapeXmlAttr(item.mimeType)}"` : "";
      blocks.push(
        `<attached_file name="${escapeXmlAttr(item.name)}" path="${escapeXmlAttr(item.path)}" size="${sizeAttr}"${mimeAttr} reference="local_path" />`
      );
    } else if (item.kind === "file") {
      const sizeAttr = escapeXmlAttr(formatByteSize(item.size));
      const pathAttr = item.path ? ` path="${escapeXmlAttr(item.path)}"` : "";
      const truncatedAttr = item.truncated ? ' truncated="true"' : "";
      blocks.push(
        `<attached_file name="${escapeXmlAttr(item.name)}"${pathAttr} size="${sizeAttr}"${truncatedAttr}>\n${item.content}\n</attached_file>`
      );
    }
  }

  return blocks.join("\n\n");
}

export function extractPromptImages(
  attachments: ComposerAttachment[]
): PromptImageAttachment[] {
  const images: PromptImageAttachment[] = [];
  for (const item of attachments) {
    if (item.kind !== "image") continue;
    if (!isSupportedImageMime(item.mimeType) || !item.data) continue;
    images.push({
      type: "image",
      data: item.data,
      mimeType: item.mimeType,
      name: item.name
    });
  }
  return images;
}

export function toChatMessageAttachments(
  attachments: ComposerAttachment[]
): ChatMessageAttachment[] {
  const mapped: ChatMessageAttachment[] = [];
  for (const item of attachments) {
    if (item.kind === "command" || item.kind === "mention") {
      continue;
    }
    if (item.kind === "quote") {
      mapped.push({
        kind: "quote",
        name: item.name,
        content: item.content
      });
    } else if (item.kind === "image") {
      mapped.push({
        kind: "image",
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        previewUrl: item.previewUrl,
        ...(item.path ? { path: item.path } : {})
      });
    } else if (item.kind === "folder") {
      mapped.push({
        kind: "folder",
        name: item.name,
        path: item.path
      });
    } else if (item.kind === "file-ref") {
      mapped.push({
        kind: "file",
        name: item.name,
        mimeType: item.mimeType || undefined,
        size: item.size,
        path: item.path,
        referenceOnly: true
      });
    } else {
      mapped.push({
        kind: "file",
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        ...(item.path ? { path: item.path } : {})
      });
    }
  }
  return mapped;
}

function estimateTokens(text: string | undefined | null): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.4 + other / 3.8);
}

export interface SessionContextUsage {
  usedTokens: number;
  contextWindow: number;
  percent: number;
  messageTokens: number;
  systemTokens: number;
  draftTokens: number;
}

export function estimateSessionContextUsage(input: {
  messages: ChatMessage[];
  globalInstructions?: string;
  coworkInstructions?: string;
  draft?: string;
  attachments?: ComposerAttachment[];
  contextWindow?: number;
}): SessionContextUsage {
  let messageTokens = 0;
  for (const msg of input.messages) {
    messageTokens += estimateTokens(msg.text);
    messageTokens += estimateTokens(msg.thinking);
    if (msg.tools) {
      for (const tool of msg.tools) {
        messageTokens += estimateTokens(tool.name);
        messageTokens += estimateTokens(tool.argsSummary);
        messageTokens += estimateTokens(tool.output);
      }
    }
    if (msg.reviewComments) {
      for (const rc of msg.reviewComments) {
        messageTokens += estimateTokens(rc.filePath) + estimateTokens(rc.body);
      }
    }
    if (msg.attachments) {
      for (const att of msg.attachments) {
        if (att.kind === "image") {
          messageTokens += 800;
        } else if (att.kind === "quote") {
          messageTokens += estimateTokens(att.content ?? att.name) + 12;
        } else {
          messageTokens += estimateTokens(att.path ?? att.name) + 16;
        }
      }
    }
  }

  const systemTokens =
    estimateTokens(input.globalInstructions) + estimateTokens(input.coworkInstructions);

  let draftTokens = estimateTokens(input.draft);
  for (const att of input.attachments ?? []) {
    if (att.kind === "image") {
      draftTokens += 1000;
    } else if (att.kind === "command") {
      draftTokens += estimateTokens(`/${att.name}`) + 2;
    } else if (att.kind === "mention") {
      draftTokens += estimateTokens(`@${att.path}`) + 2;
    } else if (att.kind === "file") {
      draftTokens += estimateTokens(att.content) + 20;
    } else if (att.kind === "quote") {
      draftTokens += estimateTokens(att.content) + 12;
    } else if (att.kind === "file-ref") {
      draftTokens += estimateTokens(att.path) + estimateTokens(att.name) + 16;
    } else {
      draftTokens += estimateTokens(att.path) + 12;
    }
  }

  const usedTokens = messageTokens + systemTokens + draftTokens;
  const contextWindow =
    input.contextWindow && input.contextWindow > 0 ? input.contextWindow : 128_000;
  const rawPercent = (usedTokens / contextWindow) * 100;
  const percent = Math.min(100, Math.max(0, Math.round(rawPercent * 10) / 10));

  return {
    usedTokens,
    contextWindow,
    percent,
    messageTokens,
    systemTokens,
    draftTokens
  };
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read file as DataURL"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

function getAttachmentSizeBytes(item: ComposerAttachment): number {
  return item.kind === "folder" ||
    item.kind === "file-ref" ||
    item.kind === "quote" ||
    item.kind === "command" ||
    item.kind === "mention"
    ? 0
    : item.size;
}

function getLocalFilePath(
  file: File,
  resolveFilePath?: (file: File) => string | null | undefined
): string | null {
  if (resolveFilePath) {
    try {
      const resolved = resolveFilePath(file);
      if (typeof resolved === "string" && resolved.trim()) {
        return resolved.trim();
      }
    } catch {
      // catch-ok: preload 路径解析异常时继续尝试读取 legacy File.path
    }
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  return typeof legacyPath === "string" && legacyPath.trim() ? legacyPath.trim() : null;
}

export async function readBrowserFilesToAttachments(
  files: File[],
  existing: ComposerAttachment[],
  locale: "zh" | "en" = "zh",
  options?: { resolveFilePath?: (file: File) => string | null | undefined }
): Promise<{ added: ComposerAttachment[]; errors: string[] }> {
  const added: ComposerAttachment[] = [];
  const errors: string[] = [];
  const t = createTranslator(locale);

  let currentCount = countRealAttachments(existing);
  let totalBytes = existing.reduce((sum, item) => sum + getAttachmentSizeBytes(item), 0);
  const existingRefPaths = new Set<string>();
  for (const item of existing) {
    if (item.kind === "file-ref" && item.path) {
      existingRefPaths.add(item.path.toLowerCase());
    }
  }

  const pushLocalPathRef = (
    file: File,
    localPath: string,
    reason: ComposerFileRefAttachment["reason"]
  ) => {
    const key = localPath.toLowerCase();
    if (existingRefPaths.has(key)) return;
    existingRefPaths.add(key);
    added.push({
      id: makeAttachmentId(),
      kind: "file-ref",
      name: file.name || localPath.split(/[/\\]/).pop() || "file",
      mimeType: file.type ? file.type.toLowerCase() : "",
      size: file.size,
      path: localPath,
      reason
    });
    currentCount += 1;
  };

  for (const file of files) {
    if (currentCount >= MAX_COMPOSER_ATTACHMENTS) {
      errors.push(t("ccs.att.tooMany", { max: MAX_COMPOSER_ATTACHMENTS }));
      break;
    }

    const localPath = getLocalFilePath(file, options?.resolveFilePath);
    const exceedsSingleLimit = file.size > MAX_ATTACHMENT_FILE_BYTES;
    const exceedsTotalLimit = totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES;

    if (exceedsSingleLimit || exceedsTotalLimit) {
      if (localPath) {
        // 超出内联上限时直接引用本地路径，避免将大文件读入渲染进程内存
        pushLocalPathRef(file, localPath, "size-limit");
        continue;
      }
      if (exceedsSingleLimit) {
        errors.push(
          t("ccs.att.exceedsSingle", { name: file.name, limit: formatByteSize(MAX_ATTACHMENT_FILE_BYTES) })
        );
      } else {
        errors.push(
          t("ccs.att.exceedsTotal", { name: file.name, limit: formatByteSize(MAX_TOTAL_ATTACHMENT_BYTES) })
        );
      }
      continue;
    }

    if (isSupportedImageMime(file.type)) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const commaIdx = dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
        if (!base64) {
          errors.push(t("ccs.att.decodeImageFailed", { name: file.name }));
          continue;
        }
        added.push({
          id: makeAttachmentId(),
          kind: "image",
          name: file.name || `image.${file.type.split("/")[1] || "png"}`,
          mimeType: file.type.toLowerCase(),
          size: file.size,
          data: base64,
          previewUrl: dataUrl,
          ...(localPath ? { path: localPath } : {})
        });
        currentCount += 1;
        totalBytes += file.size;
      } catch {
        errors.push(t("ccs.att.readImageFailed", { name: file.name }));
      }
      continue;
    }

    if (!isLikelyTextFile(file.name, file.type)) {
      if (localPath) {
        pushLocalPathRef(file, localPath, "binary");
        continue;
      }
      errors.push(t("ccs.att.unsupportedBinary", { name: file.name }));
      continue;
    }

    try {
      const rawText = await file.text();
      if (rawText.includes("\u0000")) {
        if (localPath) {
          pushLocalPathRef(file, localPath, "binary");
          continue;
        }
        errors.push(t("ccs.att.skippedBinary", { name: file.name }));
        continue;
      }
      const truncated = rawText.length > MAX_TEXT_FILE_CHARS;
      const content = truncated ? rawText.slice(0, MAX_TEXT_FILE_CHARS) : rawText;
      added.push({
        id: makeAttachmentId(),
        kind: "file",
        name: file.name,
        mimeType: file.type || "text/plain",
        size: file.size,
        content,
        truncated,
        ...(localPath ? { path: localPath } : {})
      });
      currentCount += 1;
      totalBytes += file.size;
    } catch {
      errors.push(t("ccs.att.readFileFailed", { name: file.name }));
    }
  }

  return { added, errors };
}

/** 统一解析拖入的 DataTransfer（自动区分目录与普通文件并应用数量上限） */
export async function ingestDroppedDataTransfer(
  dataTransfer: DataTransfer | null | undefined,
  existing: ComposerAttachment[],
  locale: "zh" | "en" = "zh",
  options?: {
    resolveFilePath?: (file: File) => string | null | undefined;
    resolveFolderName?: (rawPath: string) => string;
  }
): Promise<{ added: ComposerAttachment[]; errors: string[] }> {
  const t = createTranslator(locale);
  const folderPaths: string[] = [];
  const regularFiles: File[] = [];
  const earlyErrors: string[] = [];

  const fileItems = Array.from(dataTransfer?.items ?? []).filter((item) => item.kind === "file");
  if (fileItems.length > 0) {
    for (const item of fileItems) {
      const entry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }
      ).webkitGetAsEntry?.();
      const file = item.getAsFile();
      if (entry?.isDirectory) {
        const localPath = file ? getLocalFilePath(file, options?.resolveFilePath) : null;
        if (localPath) {
          folderPaths.push(localPath);
        } else {
          earlyErrors.push(t("ccs.att.folderDropUnsupported", { name: file?.name || "folder" }));
        }
        continue;
      }
      if (file) {
        regularFiles.push(file);
      }
    }
  } else {
    regularFiles.push(...Array.from(dataTransfer?.files ?? []));
  }

  const folderRes =
    folderPaths.length > 0
      ? appendFolderAttachments(existing, folderPaths, locale, options?.resolveFolderName)
      : { next: existing, added: [] as ComposerAttachment[], errors: [] as string[] };
  const fileRes =
    regularFiles.length > 0
      ? await readBrowserFilesToAttachments(regularFiles, folderRes.next, locale, options)
      : { added: [] as ComposerAttachment[], errors: [] as string[] };

  return {
    added: [...folderRes.added, ...fileRes.added],
    errors: [...earlyErrors, ...folderRes.errors, ...fileRes.errors]
  };
}

export interface RewindReplayPayload {
  attachments?: readonly ChatMessageAttachment[];
  images?: readonly PromptImageAttachment[];
  reviewComments?: readonly InlineReviewComment[];
  promptPrefix?: string;
}

const REPLAY_XML_ATTR_RE = /([a-zA-Z_][\w-]*)=(?:"([^"]*)"|'([^']*)')/g;
const REPLAY_ATTACHED_FILE_PAIRED_RE = /<attached_file\s+([^>]*)>([\s\S]*?)<\/attached_file>/gi;
const REPLAY_ATTACHED_FILE_SELF_CLOSING_RE = /<attached_file\s+([^>]*?)\s*\/>/gi;
const REPLAY_ATTACHED_FOLDER_RE = /<attached_folder\s+path="([^"]*)"\s*\/>/gi;
const REPLAY_QUOTE_BLOCK_RE = /<equaxis_quote>([\s\S]*?)<\/equaxis_quote>/gi;

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  REPLAY_XML_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REPLAY_XML_ATTR_RE.exec(rawAttrs)) !== null) {
    attrs[match[1]] = unescapeXmlAttr(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function stripSingleEdgeNewlines(raw: string): string {
  let content = raw;
  if (content.startsWith("\r\n")) content = content.slice(2);
  else if (content.startsWith("\n")) content = content.slice(1);
  if (content.endsWith("\r\n")) content = content.slice(0, -2);
  else if (content.endsWith("\n")) content = content.slice(0, -1);
  return content;
}

function estimateBase64ByteSize(base64: string): number {
  const trimmed = base64.trim();
  if (!trimmed) return 0;
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length;
}

function parseFormattedByteSize(raw?: string): number | undefined {
  if (!raw) return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)\s*$/i.exec(raw);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num < 0) return undefined;
  const unit = match[2].toUpperCase();
  const mult =
    unit === "GB" ? 1024 ** 3 : unit === "MB" ? 1024 ** 2 : unit === "KB" ? 1024 : 1;
  return Math.round(num * mult);
}

function extractBasename(rawPath: string): string {
  const parts = rawPath.trim().split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (rawPath.trim() || "item");
}

function parseDataUrlImage(previewUrl?: string): { mimeType: string; data: string } | null {
  if (!previewUrl) return null;
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(previewUrl.trim());
  if (!match) return null;
  return { mimeType: match[1].trim().toLowerCase(), data: match[2].trim() };
}

/**
 * 将历史消息回放载荷（attachments / images / promptPrefix）无损还原为 ComposerAttachment[]，
 * 用于回溯截断已生效但重发失败时找回原消息的全部附件与内联文件内容。
 */
export function restoreComposerAttachmentsFromReplayPayload(
  payload?: RewindReplayPayload | null
): ComposerAttachment[] {
  if (!payload) return [];
  const rawPrefix = payload.promptPrefix ?? "";

  const inlineFileBlocks: Array<{
    name: string;
    path?: string;
    mimeType?: string;
    sizeAttr?: string;
    truncated: boolean;
    content: string;
    used: boolean;
  }> = [];
  REPLAY_ATTACHED_FILE_PAIRED_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REPLAY_ATTACHED_FILE_PAIRED_RE.exec(rawPrefix)) !== null) {
    const attrs = parseXmlAttrs(match[1] ?? "");
    const filePath = attrs.path?.trim() || undefined;
    const name = attrs.name?.trim() || (filePath ? extractBasename(filePath) : "file");
    inlineFileBlocks.push({
      name,
      path: filePath,
      mimeType: attrs.mime?.trim() || undefined,
      sizeAttr: attrs.size?.trim() || undefined,
      truncated: attrs.truncated === "true",
      content: stripSingleEdgeNewlines(match[2] ?? ""),
      used: false
    });
  }

  const fileRefBlocks: Array<{
    name: string;
    path: string;
    mimeType?: string;
    sizeAttr?: string;
    used: boolean;
  }> = [];
  REPLAY_ATTACHED_FILE_SELF_CLOSING_RE.lastIndex = 0;
  while ((match = REPLAY_ATTACHED_FILE_SELF_CLOSING_RE.exec(rawPrefix)) !== null) {
    const attrs = parseXmlAttrs(match[1] ?? "");
    const filePath = attrs.path?.trim();
    if (!filePath) continue;
    fileRefBlocks.push({
      name: attrs.name?.trim() || extractBasename(filePath),
      path: filePath,
      mimeType: attrs.mime?.trim() || undefined,
      sizeAttr: attrs.size?.trim() || undefined,
      used: false
    });
  }

  const folderBlocks: Array<{ path: string; used: boolean }> = [];
  REPLAY_ATTACHED_FOLDER_RE.lastIndex = 0;
  while ((match = REPLAY_ATTACHED_FOLDER_RE.exec(rawPrefix)) !== null) {
    const folderPath = unescapeXmlAttr(match[1] ?? "").trim();
    if (folderPath) folderBlocks.push({ path: folderPath, used: false });
  }

  const quoteBlocks: Array<{ content: string; used: boolean }> = [];
  REPLAY_QUOTE_BLOCK_RE.lastIndex = 0;
  while ((match = REPLAY_QUOTE_BLOCK_RE.exec(rawPrefix)) !== null) {
    const content = (match[1] ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/<\\\/equaxis_quote>/gi, "</equaxis_quote>")
      .trim();
    if (content) quoteBlocks.push({ content, used: false });
  }

  const restored: ComposerAttachment[] = [];
  const replayImages = payload.images ?? [];
  const usedImageIndices = new Set<number>();

  const claimMatchingFileRef = (name: string, filePath?: string) => {
    const byPath = filePath
      ? fileRefBlocks.find(
          (b) => !b.used && b.path.toLowerCase() === filePath.toLowerCase()
        )
      : undefined;
    const found = byPath ?? fileRefBlocks.find((b) => !b.used && b.name === name);
    if (found) found.used = true;
    return found;
  };

  const claimMatchingInlineFile = (name: string, filePath?: string) => {
    const byPathAndName = filePath
      ? inlineFileBlocks.find(
          (b) =>
            !b.used &&
            b.name === name &&
            b.path?.toLowerCase() === filePath.toLowerCase()
        )
      : undefined;
    const found =
      byPathAndName ?? inlineFileBlocks.find((b) => !b.used && b.name === name);
    if (found) found.used = true;
    return found;
  };

  for (const att of payload.attachments ?? []) {
    if (att.kind === "quote") {
      let content = att.content?.trim() ?? "";
      const matchedQuote = content
        ? quoteBlocks.find((b) => !b.used && b.content === content)
        : quoteBlocks.find((b) => !b.used);
      if (matchedQuote) {
        matchedQuote.used = true;
        if (!content) content = matchedQuote.content;
      }
      if (content) {
        restored.push({
          id: makeAttachmentId(),
          kind: "quote",
          name: att.name || buildQuoteSummaryTitle(content),
          content
        });
      }
      continue;
    }

    if (att.kind === "folder") {
      const folderPath = att.path?.trim();
      if (!folderPath) continue;
      const matchedFolder = folderBlocks.find(
        (b) => !b.used && b.path.toLowerCase() === folderPath.toLowerCase()
      );
      if (matchedFolder) matchedFolder.used = true;
      restored.push({
        id: makeAttachmentId(),
        kind: "folder",
        name: att.name || extractBasename(folderPath),
        path: folderPath
      });
      continue;
    }

    if (att.kind === "image") {
      const parsed = parseDataUrlImage(att.previewUrl);
      let matchedIdx = -1;
      if (parsed) {
        matchedIdx = replayImages.findIndex(
          (img, idx) => !usedImageIndices.has(idx) && img.data === parsed.data
        );
      }
      if (matchedIdx < 0 && att.name) {
        matchedIdx = replayImages.findIndex(
          (img, idx) => !usedImageIndices.has(idx) && img.name === att.name
        );
      }
      if (matchedIdx < 0) {
        matchedIdx = replayImages.findIndex((_, idx) => !usedImageIndices.has(idx));
      }
      const matchedImg = matchedIdx >= 0 ? replayImages[matchedIdx] : undefined;
      if (matchedIdx >= 0) usedImageIndices.add(matchedIdx);

      const data = parsed?.data || matchedImg?.data?.trim() || "";
      if (!data) continue;
      const mimeType = (
        parsed?.mimeType ||
        matchedImg?.mimeType ||
        att.mimeType ||
        "image/png"
      )
        .trim()
        .toLowerCase();
      const previewUrl = att.previewUrl || `data:${mimeType};base64,${data}`;
      const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
      const name = att.name || matchedImg?.name || `image.${ext}`;
      const size =
        typeof att.size === "number" && Number.isFinite(att.size)
          ? att.size
          : estimateBase64ByteSize(data);
      restored.push({
        id: makeAttachmentId(),
        kind: "image",
        name,
        mimeType,
        size,
        data,
        previewUrl,
        ...(att.path ? { path: att.path } : {})
      });
      continue;
    }

    if (att.kind === "file") {
      if (att.referenceOnly && att.path) {
        const refBlock = claimMatchingFileRef(att.name, att.path);
        const mimeType = att.mimeType || refBlock?.mimeType || "";
        const size =
          typeof att.size === "number" && Number.isFinite(att.size)
            ? att.size
            : parseFormattedByteSize(refBlock?.sizeAttr) ?? 0;
        restored.push({
          id: makeAttachmentId(),
          kind: "file-ref",
          name: att.name || refBlock?.name || extractBasename(att.path),
          mimeType,
          size,
          path: att.path,
          reason: isLikelyTextFile(att.name, mimeType) ? "size-limit" : "binary"
        });
        continue;
      }

      const inlineBlock = claimMatchingInlineFile(att.name, att.path);
      if (inlineBlock) {
        const mimeType = att.mimeType || inlineBlock.mimeType || "text/plain";
        const contentBytes = utf8ByteLength(inlineBlock.content);
        const parsedSize = parseFormattedByteSize(inlineBlock.sizeAttr);
        const size =
          typeof att.size === "number" && Number.isFinite(att.size)
            ? att.size
            : inlineBlock.truncated && parsedSize !== undefined
              ? Math.max(parsedSize, contentBytes)
              : contentBytes;
        const resolvedPath = att.path || inlineBlock.path;
        restored.push({
          id: makeAttachmentId(),
          kind: "file",
          name: att.name || inlineBlock.name,
          mimeType,
          size,
          content: inlineBlock.content,
          ...(inlineBlock.truncated ? { truncated: true } : {}),
          ...(resolvedPath ? { path: resolvedPath } : {})
        });
        continue;
      }

      if (att.path) {
        const refBlock = claimMatchingFileRef(att.name, att.path);
        const mimeType = att.mimeType || refBlock?.mimeType || "";
        const size =
          typeof att.size === "number" && Number.isFinite(att.size)
            ? att.size
            : parseFormattedByteSize(refBlock?.sizeAttr) ?? 0;
        restored.push({
          id: makeAttachmentId(),
          kind: "file-ref",
          name: att.name || refBlock?.name || extractBasename(att.path),
          mimeType,
          size,
          path: att.path,
          reason: isLikelyTextFile(att.name, mimeType) ? "size-limit" : "binary"
        });
        continue;
      }

      restored.push({
        id: makeAttachmentId(),
        kind: "file",
        name: att.name || "file",
        mimeType: att.mimeType || "text/plain",
        size: typeof att.size === "number" && Number.isFinite(att.size) ? att.size : 0,
        content: ""
      });
    }
  }

  for (let i = 0; i < replayImages.length; i += 1) {
    if (usedImageIndices.has(i)) continue;
    const img = replayImages[i];
    const data = img?.data?.trim() ?? "";
    if (!data) continue;
    const mimeType = (img.mimeType || "image/png").trim().toLowerCase();
    const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
    restored.push({
      id: makeAttachmentId(),
      kind: "image",
      name: img.name || `image-${i + 1}.${ext}`,
      mimeType,
      size: estimateBase64ByteSize(data),
      data,
      previewUrl: `data:${mimeType};base64,${data}`
    });
  }

  for (const qb of quoteBlocks) {
    if (qb.used) continue;
    restored.push({
      id: makeAttachmentId(),
      kind: "quote",
      name: buildQuoteSummaryTitle(qb.content),
      content: qb.content
    });
  }

  for (const fb of folderBlocks) {
    if (fb.used) continue;
    restored.push({
      id: makeAttachmentId(),
      kind: "folder",
      name: extractBasename(fb.path),
      path: fb.path
    });
  }

  for (const ib of inlineFileBlocks) {
    if (ib.used) continue;
    const contentBytes = utf8ByteLength(ib.content);
    const parsedSize = parseFormattedByteSize(ib.sizeAttr);
    restored.push({
      id: makeAttachmentId(),
      kind: "file",
      name: ib.name,
      mimeType: ib.mimeType || "text/plain",
      size:
        ib.truncated && parsedSize !== undefined
          ? Math.max(parsedSize, contentBytes)
          : contentBytes,
      content: ib.content,
      ...(ib.truncated ? { truncated: true } : {}),
      ...(ib.path ? { path: ib.path } : {})
    });
  }

  for (const rb of fileRefBlocks) {
    if (rb.used) continue;
    const mimeType = rb.mimeType || "";
    restored.push({
      id: makeAttachmentId(),
      kind: "file-ref",
      name: rb.name,
      mimeType,
      size: parseFormattedByteSize(rb.sizeAttr) ?? 0,
      path: rb.path,
      reason: isLikelyTextFile(rb.name, mimeType) ? "size-limit" : "binary"
    });
  }

  return restored;
}

function composerAttachmentSemanticKey(att: ComposerAttachment): string {
  switch (att.kind) {
    case "image":
      return `image:${att.mimeType}:${att.name}:${att.data.length}:${att.data.slice(0, 64)}`;
    case "file":
      return `file:${att.name}:${(att.path ?? "").toLowerCase()}:${att.content.length}:${att.content.slice(0, 64)}`;
    case "file-ref":
      return `file-ref:${att.path.toLowerCase()}`;
    case "folder":
      return `folder:${att.path.toLowerCase()}`;
    case "quote":
      return `quote:${att.content}`;
    case "command":
      return `command:${att.name.toLowerCase()}`;
    case "mention":
      return `mention:${att.path.toLowerCase()}`;
  }
}

/**
 * 合并回滚恢复出的附件与用户原有的独立草稿附件：
 * 保留所有独立附件不被清空，仅对语义完全一致的已有条目去重。
 */
export function mergeRestoredComposerAttachments(
  restored: readonly ComposerAttachment[],
  existing: readonly ComposerAttachment[]
): ComposerAttachment[] {
  if (restored.length === 0) return [...existing];
  if (existing.length === 0) return [...restored];
  const seenKeys = new Set(restored.map(composerAttachmentSemanticKey));
  const seenIds = new Set(restored.map((item) => item.id));
  return [
    ...restored,
    ...existing.filter(
      (item) => !seenIds.has(item.id) && !seenKeys.has(composerAttachmentSemanticKey(item))
    )
  ];
}
