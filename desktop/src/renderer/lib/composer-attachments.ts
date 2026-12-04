import type {
  ChatMessage,
  ChatMessageAttachment,
  PromptImageAttachment
} from "@shared/protocol";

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

export type ComposerAttachment =
  | ComposerImageAttachment
  | ComposerFileAttachment
  | ComposerFileRefAttachment
  | ComposerFolderAttachment;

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

export function formatAttachmentPromptPrefix(attachments: ComposerAttachment[]): string {
  if (attachments.length === 0) return "";
  const blocks: string[] = [];

  for (const item of attachments) {
    if (item.kind === "folder") {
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
  return attachments.map((item) => {
    if (item.kind === "image") {
      return {
        kind: "image",
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        previewUrl: item.previewUrl,
        ...(item.path ? { path: item.path } : {})
      };
    }
    if (item.kind === "folder") {
      return {
        kind: "folder",
        name: item.name,
        path: item.path
      };
    }
    if (item.kind === "file-ref") {
      return {
        kind: "file",
        name: item.name,
        mimeType: item.mimeType || undefined,
        size: item.size,
        path: item.path,
        referenceOnly: true
      };
    }
    return {
      kind: "file",
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      ...(item.path ? { path: item.path } : {})
    };
  });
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
        messageTokens += att.kind === "image" ? 800 : estimateTokens(att.path ?? att.name) + 16;
      }
    }
  }

  const systemTokens =
    estimateTokens(input.globalInstructions) + estimateTokens(input.coworkInstructions);

  let draftTokens = estimateTokens(input.draft);
  for (const att of input.attachments ?? []) {
    if (att.kind === "image") {
      draftTokens += 1000;
    } else if (att.kind === "file") {
      draftTokens += estimateTokens(att.content) + 20;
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

function makeAttachmentId(): string {
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
  return item.kind === "folder" || item.kind === "file-ref" ? 0 : item.size;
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
      // 忽略路径解析异常，继续尝试 legacy File.path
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
  const isZh = locale === "zh";

  let currentCount = existing.length;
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
      errors.push(
        isZh
          ? `最多附加 ${MAX_COMPOSER_ATTACHMENTS} 个文件或图片`
          : `At most ${MAX_COMPOSER_ATTACHMENTS} attachments allowed`
      );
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
          isZh
            ? `${file.name} 超过 ${formatByteSize(MAX_ATTACHMENT_FILE_BYTES)} 上限且无法获取本地路径`
            : `${file.name} exceeds ${formatByteSize(MAX_ATTACHMENT_FILE_BYTES)} limit and has no local path`
        );
      } else {
        errors.push(
          isZh
            ? `${file.name} 超出总附件大小上限 (${formatByteSize(MAX_TOTAL_ATTACHMENT_BYTES)}) 且无法获取本地路径`
            : `${file.name} exceeds total attachment limit (${formatByteSize(MAX_TOTAL_ATTACHMENT_BYTES)}) and has no local path`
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
          errors.push(
            isZh ? `无法读取图片 ${file.name}` : `Failed to decode image ${file.name}`
          );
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
        errors.push(
          isZh ? `读取图片 ${file.name} 失败` : `Failed to read image ${file.name}`
        );
      }
      continue;
    }

    if (!isLikelyTextFile(file.name, file.type)) {
      if (localPath) {
        pushLocalPathRef(file, localPath, "binary");
        continue;
      }
      errors.push(
        isZh
          ? `不支持二进制或未知格式文件: ${file.name}`
          : `Unsupported binary or unknown file: ${file.name}`
      );
      continue;
    }

    try {
      const rawText = await file.text();
      if (rawText.includes("\u0000")) {
        if (localPath) {
          pushLocalPathRef(file, localPath, "binary");
          continue;
        }
        errors.push(
          isZh
            ? `跳过疑似二进制文件: ${file.name}`
            : `Skipped binary-looking file: ${file.name}`
        );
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
      errors.push(
        isZh ? `读取文件 ${file.name} 失败` : `Failed to read file ${file.name}`
      );
    }
  }

  return { added, errors };
}
