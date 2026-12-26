import type { ChatMessage } from "@shared/protocol";
import { stripPromptInstruction } from "../../shared/prompt-instruction";

export type ChatFindSection = "text" | "thinking" | "toolArgs" | "toolOutput";

export interface ChatFindHit {
  messageIndex: number;
  messageId: string;
  section: ChatFindSection;
  count: number;
}

export interface TextHighlightSegment {
  text: string;
  match: boolean;
}

const ASCII_ONLY_RE = /^[\x00-\x7F]*$/;

interface LowercaseIndexMap {
  lower: string;
  origStarts: number[];
  origEnds: number[];
}

/**
 * 构建非 ASCII 文本到 `toLowerCase()` 的 UTF-16 索引映射，
 * 消除 `İ` -> `i\u0307` 等大小写折叠展开引发的下游切片错位，并避免撕裂代理对。
 */
function buildLowercaseIndexMap(text: string): LowercaseIndexMap {
  let lower = "";
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const unitLen = cp !== undefined && cp > 0xffff ? 2 : 1;
    const lowered = text.slice(i, i + unitLen).toLowerCase();
    lower += lowered;
    for (let k = 0; k < lowered.length; k += 1) {
      origStarts.push(i);
      origEnds.push(i + unitLen);
    }
    i += unitLen;
  }
  return { lower, origStarts, origEnds };
}

/** 统计文本中不区分大小写的非重叠匹配次数 */
export function countCaseInsensitiveMatches(haystack: string, needleLower: string): number {
  if (!haystack || !needleLower) return 0;
  if (ASCII_ONLY_RE.test(haystack)) {
    const hayLower = haystack.toLowerCase();
    let count = 0;
    let pos = 0;
    while (true) {
      const idx = hayLower.indexOf(needleLower, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + needleLower.length;
    }
    return count;
  }

  const { lower, origStarts, origEnds } = buildLowercaseIndexMap(haystack);
  let count = 0;
  let lowerPos = 0;
  let origCursor = 0;
  while (lowerPos < lower.length) {
    const idx = lower.indexOf(needleLower, lowerPos);
    if (idx === -1) break;
    const matchOrigStart = origStarts[idx];
    const matchOrigEnd = origEnds[idx + needleLower.length - 1];
    if (matchOrigStart < origCursor) {
      lowerPos = idx + 1;
      continue;
    }
    count += 1;
    origCursor = matchOrigEnd;
    lowerPos = idx + needleLower.length;
  }
  return count;
}

/** 在消息列表的正文、推理思考与工具摘要/输出中执行大小写不敏感检索 */
export function findMatchesInMessages(messages: readonly ChatMessage[], query: string): ChatFindHit[] {
  const needleLower = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!needleLower || !Array.isArray(messages) || messages.length === 0) return [];

  const hits: ChatFindHit[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    const searchableText =
      msg.role === "user" ? stripPromptInstruction(msg.text ?? "") : (msg.text ?? "");
    let textCount = countCaseInsensitiveMatches(searchableText, needleLower);
    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (att?.kind === "quote" && att.content) {
          textCount += countCaseInsensitiveMatches(att.content, needleLower);
        }
      }
    }
    if (textCount > 0) hits.push({ messageIndex: i, messageId: msg.id, section: "text", count: textCount });

    const thinkingCount = countCaseInsensitiveMatches(msg.thinking ?? "", needleLower);
    if (thinkingCount > 0) hits.push({ messageIndex: i, messageId: msg.id, section: "thinking", count: thinkingCount });

    if (Array.isArray(msg.tools) && msg.tools.length > 0) {
      let argsCount = 0;
      let outputCount = 0;
      for (const tool of msg.tools) {
        if (!tool) continue;
        argsCount += countCaseInsensitiveMatches(tool.argsSummary ?? "", needleLower);
        outputCount += countCaseInsensitiveMatches(tool.output ?? "", needleLower);
      }
      if (argsCount > 0) hits.push({ messageIndex: i, messageId: msg.id, section: "toolArgs", count: argsCount });
      if (outputCount > 0) hits.push({ messageIndex: i, messageId: msg.id, section: "toolOutput", count: outputCount });
    }
  }
  return hits;
}

/** 将原始文本按查询词拆分为普通文本与命中高亮片段（保留原大小写） */
export function splitTextByFindQuery(text: string, query: string): TextHighlightSegment[] {
  if (!text) return [];
  const trimmed = typeof query === "string" ? query.trim() : "";
  if (!trimmed) return [{ text, match: false }];

  const needleLower = trimmed.toLowerCase();
  if (ASCII_ONLY_RE.test(text) && ASCII_ONLY_RE.test(trimmed)) {
    const hayLower = text.toLowerCase();
    const segments: TextHighlightSegment[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      const idx = hayLower.indexOf(needleLower, cursor);
      if (idx === -1) {
        segments.push({ text: text.slice(cursor), match: false });
        break;
      }
      if (idx > cursor) segments.push({ text: text.slice(cursor, idx), match: false });
      segments.push({ text: text.slice(idx, idx + trimmed.length), match: true });
      cursor = idx + trimmed.length;
    }
    return segments;
  }

  const { lower, origStarts, origEnds } = buildLowercaseIndexMap(text);
  const segments: TextHighlightSegment[] = [];
  let lowerPos = 0;
  let origCursor = 0;
  while (lowerPos < lower.length && origCursor < text.length) {
    const idx = lower.indexOf(needleLower, lowerPos);
    if (idx === -1) break;
    const matchOrigStart = origStarts[idx];
    const matchOrigEnd = origEnds[idx + needleLower.length - 1];
    if (matchOrigStart < origCursor) {
      lowerPos = idx + 1;
      continue;
    }
    if (matchOrigStart > origCursor) {
      segments.push({ text: text.slice(origCursor, matchOrigStart), match: false });
    }
    segments.push({ text: text.slice(matchOrigStart, matchOrigEnd), match: true });
    origCursor = matchOrigEnd;
    lowerPos = idx + needleLower.length;
  }
  if (origCursor < text.length) {
    segments.push({ text: text.slice(origCursor), match: false });
  }
  return segments;
}

/** 循环步进当前命中索引（支持上一条/下一条循环跳转） */
export function stepFindMatchIndex(currentIndex: number, totalHits: number, direction: 1 | -1): number {
  if (!Number.isFinite(totalHits) || totalHits <= 0) return 0;
  const normalized = Number.isFinite(currentIndex)
    ? ((Math.trunc(currentIndex) % totalHits) + totalHits) % totalHits
    : 0;
  return (normalized + direction + totalHits) % totalHits;
}

export interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export interface ChatFindShortcutContext {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  modalOpen?: boolean;
  hasMessages: boolean;
  isPrimaryPane: boolean;
  isLastActiveScope: boolean;
  hasAnyActiveScope: boolean;
  paneContainsActiveElement: boolean;
  activeElement: ElementLike | null;
}

/** 判断当前键盘事件是否应由指定对话面板接管 `Ctrl+F` / `Cmd+F` 页内搜索 */
export function shouldHandleChatFindShortcut(ctx: ChatFindShortcutContext): boolean {
  if (!ctx.hasMessages || ctx.modalOpen || ctx.defaultPrevented || ctx.isComposing) return false;
  if (!(ctx.ctrlKey || ctx.metaKey) || ctx.altKey || ctx.shiftKey) return false;
  if (ctx.key.toLowerCase() !== "f") return false;
  if (ctx.paneContainsActiveElement) return true;

  const el = ctx.activeElement;
  if (el) {
    if (el.closest?.('[data-chat-find-scope="true"]')) return false;
    const tag = String(el.tagName ?? "").toUpperCase();
    const isExternalInput =
      Boolean(el.isContentEditable) ||
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      Boolean(el.closest?.(".xterm"));
    if (isExternalInput) return false;
  }

  return ctx.isLastActiveScope || (!ctx.hasAnyActiveScope && ctx.isPrimaryPane);
}
