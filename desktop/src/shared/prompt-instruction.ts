import type { ChatMessageAttachment } from "./protocol.js";

/**
 * 隐藏指令块标记与持久化用户消息解析工具：
 * - 封装斜杠命令（`<equaxis_command_instruction>`）与结构化引用（`<equaxis_quote>`）发送格式；
 * - 从历史会话原文中提取结构化引用与附件芯片，并剥离 `<equaxis_user_preferences>` / `<equaxis_plan_mode>` /
 *   `<equaxis_command_instruction>` 等内部控制块，完整保留用户正文换行与代码缩进。
 */

const EQUAXIS_PAIRED_CONTROL_BLOCK_RE =
  /<(equaxis_[a-z0-9_]+)\b[^>]*>[\s\S]*?<\/\1>[ \t]*(?:\r?\n)*|<skill\b[^>]*\bname\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>[\s\S]*?<\/skill>[ \t]*(?:\r?\n)*/gi;
const SKILL_PAIRED_CONTROL_BLOCK_RE =
  /<skill\b([^>]*)>[\s\S]*?<\/skill>[ \t]*(?:\r?\n)*/gi;
const EQUAXIS_QUOTE_BLOCK_RE =
  /<equaxis_quote>([\s\S]*?)<\/equaxis_quote>[ \t]*(?:\r?\n)*/gi;
const ATTACHED_FOLDER_RE =
  /<attached_folder\s+path="([^"]*)"\s*\/>[ \t]*(?:\r?\n)*/gi;
const ATTACHED_FILE_SELF_CLOSING_RE =
  /<attached_file\s+([^>]*?)\s*\/>[ \t]*(?:\r?\n)*/gi;
const ATTACHED_FILE_PAIRED_RE =
  /<attached_file\s+([^>]*)>[\s\S]*?<\/attached_file>[ \t]*(?:\r?\n)*/gi;
const XML_ATTR_RE = /([a-zA-Z_][\w-]*)=(?:"([^"]*)"|'([^']*)')/g;
const LEADING_SLASH_COMMAND_RE = /^\/([a-zA-Z][a-zA-Z0-9_.:-]*)(?=\s|$)\s*/;
const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9_.:-]+$/;

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  XML_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = XML_ATTR_RE.exec(rawAttrs)) !== null) {
    attrs[match[1]] = unescapeXmlAttr(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function extractPathBasename(targetPath: string): string {
  const parts = targetPath.trim().split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (targetPath.trim() || "item");
}

/** 将多行文本规整为简短单行标题（用于引用摘要展示） */
export function buildQuoteSummaryTitle(raw: string, maxChars = 48): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 将后台执行指令包裹为可识别剥离的隐藏指令块。
 */
export function wrapPromptInstruction(instruction: string): string {
  const trimmed = instruction.trim();
  if (!trimmed) return "";
  return `<equaxis_command_instruction>\n${trimmed}\n</equaxis_command_instruction>`;
}

/** 从前导指令前缀中剥离旧的斜杠命令控制块，保留附件、引用等用户内容前缀 */
export function stripCommandInstructionBlocks(rawPrefix: string): string {
  return rawPrefix
    .replace(/<equaxis_command_instruction\b[^>]*>[\s\S]*?<\/equaxis_command_instruction>[ \t]*(?:\r?\n)*/gi, "")
    .trim();
}

/**
 * 将选区引用文本序列化为可持久化识别与复原的 `<equaxis_quote>` 结构块。
 */
export function serializeQuotePromptBlock(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const escaped = normalized.replace(/<\/equaxis_quote>/gi, "<\\/equaxis_quote>");
  return `<equaxis_quote>\n${escaped}\n</equaxis_quote>`;
}

/**
 * 从原始或历史用户消息文本中剥离 `<equaxis_*>` 成对控制块及 `User request:` 引导前缀，
 * 完整保留用户正文内部的换行、空行与代码块格式。
 */
export function stripPromptInstruction(text: string): string {
  if (!text) return "";
  if (!/<(?:equaxis_[a-z0-9_]+|skill)\b/i.test(text)) return text;

  let current = text;
  let strippedEquaxisBlock = false;
  while (true) {
    EQUAXIS_PAIRED_CONTROL_BLOCK_RE.lastIndex = 0;
    const next = current.replace(EQUAXIS_PAIRED_CONTROL_BLOCK_RE, (_full, equaxisTag?: string) => {
      if (equaxisTag) strippedEquaxisBlock = true;
      return "";
    });
    if (next === current) break;
    current = next;
  }

  if (strippedEquaxisBlock) {
    current = current.replace(/^\s*User request:[ \t]*(?:\r?\n)*/i, "");
  }

  return current.trim();
}

/**
 * 解析持久化在会话日志中的完整用户消息：
 * 1. 先提取 `<equaxis_quote>` 引用块（避免被通用 `<equaxis_*>` 控制块清理逻辑抹除）；
 * 2. 提取 `<attached_folder>` / `<attached_file>` 附件元信息；
 * 3. 调用 `stripPromptInstruction` 剥离 `<equaxis_user_preferences>`、`<equaxis_plan_mode>`、
 *    `<equaxis_command_instruction>` 等内部控制块并保留用户原始提问换行。
 */
export function parsePersistedUserMessage(rawText: string): {
  text: string;
  attachments: ChatMessageAttachment[];
} {
  if (typeof rawText !== "string" || !rawText) {
    return { text: "", attachments: [] };
  }

  const attachments: ChatMessageAttachment[] = [];
  let working = rawText;

  working = working.replace(EQUAXIS_QUOTE_BLOCK_RE, (_full, inner: string) => {
    const content = String(inner ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/<\\\/equaxis_quote>/gi, "</equaxis_quote>")
      .trim();
    if (content) {
      attachments.push({
        kind: "quote",
        name: buildQuoteSummaryTitle(content),
        content
      });
    }
    return "";
  });

  // 剥离 Pi 展开的 <skill name="..." ...>...</skill> 块，并在未先解析出 /skill:<name> 时还原前导命令胶囊
  const extractedSkillNames: string[] = [];
  working = working.replace(SKILL_PAIRED_CONTROL_BLOCK_RE, (full, rawAttrs: string) => {
    const attrs = parseXmlAttrs(String(rawAttrs ?? ""));
    const skillName = attrs.name?.trim();
    if (!skillName) return full;
    if (VALID_SKILL_NAME_RE.test(skillName)) {
      extractedSkillNames.push(skillName);
    }
    return "";
  });

  working = working.replace(ATTACHED_FOLDER_RE, (_full, rawPath: string) => {
    const folderPath = unescapeXmlAttr(String(rawPath ?? "")).trim();
    if (folderPath) {
      attachments.push({
        kind: "folder",
        name: extractPathBasename(folderPath),
        path: folderPath
      });
    }
    return "";
  });

  const pushParsedFileAttr = (rawAttrs: string) => {
    const attrs = parseXmlAttrs(rawAttrs);
    const filePath = attrs.path?.trim() || undefined;
    const name = attrs.name?.trim() || (filePath ? extractPathBasename(filePath) : "file");
    const mimeType = attrs.mime?.trim() || undefined;
    const referenceOnly = attrs.reference === "local_path";
    attachments.push({
      kind: "file",
      name,
      ...(mimeType ? { mimeType } : {}),
      ...(filePath ? { path: filePath } : {}),
      ...(referenceOnly ? { referenceOnly: true } : {})
    });
  };

  working = working.replace(ATTACHED_FILE_SELF_CLOSING_RE, (_full, rawAttrs: string) => {
    pushParsedFileAttr(String(rawAttrs ?? ""));
    return "";
  });

  working = working.replace(ATTACHED_FILE_PAIRED_RE, (_full, rawAttrs: string) => {
    pushParsedFileAttr(String(rawAttrs ?? ""));
    return "";
  });

  const cleanedText = stripPromptInstruction(working);
  if (extractedSkillNames.length > 0) {
    const existingLower = new Set<string>();
    let scan = cleanedText.trimStart();
    while (scan) {
      const match = LEADING_SLASH_COMMAND_RE.exec(scan);
      if (!match) break;
      existingLower.add(match[1].toLowerCase());
      scan = scan.slice(match[0].length);
    }
    const restoredTokens: string[] = [];
    for (const skillName of extractedSkillNames) {
      const cmdName = skillName.toLowerCase().startsWith("skill:")
        ? skillName
        : `skill:${skillName}`;
      const lower = cmdName.toLowerCase();
      if (existingLower.has(lower)) continue;
      existingLower.add(lower);
      restoredTokens.push(`/${cmdName}`);
    }
    if (restoredTokens.length > 0) {
      return {
        text: cleanedText ? `${restoredTokens.join(" ")} ${cleanedText}` : restoredTokens.join(" "),
        attachments
      };
    }
  }
  return {
    text: cleanedText,
    attachments
  };
}

/**
 * 从持久化用户消息原文中提取可重放的前导指令/附件上下文块（含命令指令、引用、文件夹与文件附件），
 * 排除会由 agentSend 动态重新注入的偏好设定与 Plan 模式控制块。
 */
export function extractReplayPromptPrefix(rawText: string): string {
  if (typeof rawText !== "string" || !rawText) return "";
  const REPLAY_BLOCK_RE =
    /<equaxis_command_instruction\b[^>]*>[\s\S]*?<\/equaxis_command_instruction>|<equaxis_quote>[\s\S]*?<\/equaxis_quote>|<attached_folder\s+path="[^"]*"\s*\/>|<attached_file\s+[^>]*?\/>|<attached_file\s+[^>]*>[\s\S]*?<\/attached_file>/gi;
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = REPLAY_BLOCK_RE.exec(rawText)) !== null) {
    const chunk = match[0].trim();
    if (chunk) blocks.push(chunk);
  }
  return blocks.join("\n\n");
}

/**
 * 从兼容旧版的前导 Markdown blockquote (`> ...`) 文本中拆出结构化引文与正文，
 * 仅在首行明确以 `>` 开头且包含非空引文时触发，避免误伤正文中出现的比较符。
 */
export function extractLeadingMarkdownQuote(
  rawText: string
): { quote: string; body: string } | null {
  if (typeof rawText !== "string" || !rawText) return null;
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length === 0 || !/^>(?:[ \t]|$)/.test(lines[0])) {
    return null;
  }

  const quoteLines: string[] = [];
  let cursor = 0;
  while (cursor < lines.length && /^>/.test(lines[cursor])) {
    quoteLines.push(lines[cursor].replace(/^>[ \t]?/, ""));
    cursor += 1;
  }

  const quote = quoteLines.join("\n").trim();
  if (!quote) return null;

  while (cursor < lines.length && lines[cursor].trim() === "") {
    cursor += 1;
  }
  const body = lines.slice(cursor).join("\n").trim();
  return { quote, body };
}
