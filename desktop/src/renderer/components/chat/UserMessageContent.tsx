import React, { useState } from "react";
import { ChevronDown, ChevronUp, Quote } from "lucide-react";
import type { ChatMessageAttachment } from "@shared/protocol";
import {
  extractLeadingMarkdownQuote,
  stripPromptInstruction
} from "../../../shared/prompt-instruction";
import { type Locale, useT } from "../../lib/i18n";
import { extractLeadingSlashCommands } from "../composer/ComposerSlashMenu";
import { MessageAttachmentsList } from "../composer/ComposerAttachments";
import { FileMentionPill, SlashCommandPill } from "../composer/SlashCommandPill";
import { HighlightedText } from "./ChatMessageShared";

/** 提取用户气泡内展示与复制用的干净正文（剥离任何残留 `<equaxis_*>` 内部控制块） */
export function getCleanUserMessageText(text: string): string {
  return stripPromptInstruction(text);
}

const FILE_MENTION_IN_TEXT_RE =
  /(^|[\s(（【[])@((?:[A-Za-z0-9_.\-/\\]*\.[A-Za-z0-9_-]+)|(?:[A-Za-z0-9_.-]+[/\\][A-Za-z0-9_.\-/\\]*))(?=$|[\s,，。.;；:：)）】\]])/g;

function renderTextWithFileMentions(
  text: string,
  highlightQuery: string,
  isActiveFindMatch: boolean
): React.ReactNode {
  if (!text) return null;
  FILE_MENTION_IN_TEXT_RE.lastIndex = 0;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = FILE_MENTION_IN_TEXT_RE.exec(text)) !== null) {
    const leadingSep = match[1] ?? "";
    const mentionPath = match[2] ?? "";
    const tokenStart = match.index + leadingSep.length;
    if (tokenStart > lastIndex) {
      nodes.push(
        <HighlightedText
          key={`txt-${keyIdx++}`}
          text={text.slice(lastIndex, tokenStart)}
          query={highlightQuery}
          active={isActiveFindMatch}
        />
      );
    }
    nodes.push(
      <FileMentionPill key={`mention-${keyIdx++}`} path={mentionPath} variant="message">
        <HighlightedText text={mentionPath} query={highlightQuery} active={isActiveFindMatch} />
      </FileMentionPill>
    );
    lastIndex = match.index + match[0].length;
  }

  if (nodes.length === 0) {
    return <HighlightedText text={text} query={highlightQuery} active={isActiveFindMatch} />;
  }

  if (lastIndex < text.length) {
    nodes.push(
      <HighlightedText
        key={`txt-${keyIdx++}`}
        text={text.slice(lastIndex)}
        query={highlightQuery}
        active={isActiveFindMatch}
      />
    );
  }
  return <>{nodes}</>;
}

const QuoteSnippetCard: React.FC<{
  content: string;
  locale: Locale;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
}> = ({ content, locale, highlightQuery = "", isActiveFindMatch = false }) => {
  const t = useT(locale);
  const [expanded, setExpanded] = useState(false);
  const lineCount = content.split("\n").length;
  const collapsible = lineCount > 3 || content.length > 220;

  return (
    <div
      data-testid="message-quote-card"
      className="rounded-lg border-l-2 border-[var(--accent-primary)] bg-[var(--bg-elevated)]/75 px-2.5 py-1.5 text-[12px] leading-[1.55] text-[var(--text-secondary)]"
    >
      <div className="mb-0.5 flex items-center justify-between gap-2 text-[10px]">
        <span className="inline-flex items-center gap-1 font-medium text-[var(--accent-primary)]">
          <Quote className="h-3 w-3 shrink-0" />
          <span>{t("ccs.chat.quoteLabel")}</span>
          {lineCount > 1 && (
            <span className="font-normal text-[var(--text-muted)]">
              · {t("ccs.chat.quoteLines", { count: lineCount })}
            </span>
          )}
        </span>
        {collapsible && (
          <button
            type="button"
            data-testid="message-quote-toggle-btn"
            onClick={() => setExpanded((prev) => !prev)}
            className="shrink-0 text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            {expanded ? t("ccs.chat.collapseQuote") : t("ccs.chat.expandQuote")}
          </button>
        )}
      </div>
      <div className={`whitespace-pre-wrap break-words ${expanded ? "" : "line-clamp-3"}`}>
        <HighlightedText text={content} query={highlightQuery} active={isActiveFindMatch} />
      </div>
    </div>
  );
};

/** 单行等效视觉列宽（按半角字符计；宽字符/CJK 计 2 列） */
const USER_MSG_VISUAL_LINE_COLS = 76;
/** 触发用户长消息折叠的等效视觉行数阈值（折叠态约展示 6 行，多出 >=3 行才折叠） */
const USER_MSG_COLLAPSE_MIN_LINES = 9;

/** 判断字符是否按双倍视觉列宽估算（CJK/全角标点/Emoji 等） */
function getCharVisualWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    codePoint >= 0x1f300
  ) {
    return 2;
  }
  return 1;
}

/** 估算用户消息正文等效视觉行数（同时覆盖多换行文本与无换行超长中文/英文段落） */
export function estimateUserMessageVisualLines(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  let totalLines = 0;
  for (const line of lines) {
    let cols = 0;
    for (const ch of line) {
      cols += getCharVisualWidth(ch.codePointAt(0) ?? 0);
    }
    totalLines += Math.max(1, Math.ceil(cols / USER_MSG_VISUAL_LINE_COLS));
    if (totalLines >= USER_MSG_COLLAPSE_MIN_LINES) {
      return totalLines;
    }
  }
  return totalLines;
}

/** 判定用户消息正文是否达到默认折叠阈值 */
export function shouldCollapseUserMessageText(text: string): boolean {
  return estimateUserMessageVisualLines(text) >= USER_MSG_COLLAPSE_MIN_LINES;
}

export interface CollapsibleUserMessageBodyProps {
  /** 用于折叠阈值判定、字数展示与搜索命中自动展开的纯文本 */
  plainText: string;
  locale: Locale;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
  children: React.ReactNode;
}

/** 用户消息长正文折叠容器：默认收拢至约 6 行并带渐变淡出，支持一键展开/收起与搜索命中自动展开 */
export const CollapsibleUserMessageBody: React.FC<CollapsibleUserMessageBodyProps> = ({
  plainText,
  locale,
  highlightQuery = "",
  isActiveFindMatch = false,
  children
}) => {
  const t = useT(locale);
  const [expanded, setExpanded] = useState(false);
  const collapsible = shouldCollapseUserMessageText(plainText);
  const normalizedQuery = highlightQuery.trim().toLowerCase();
  const forceExpandedForFind =
    collapsible &&
    Boolean(normalizedQuery) &&
    (isActiveFindMatch || plainText.toLowerCase().includes(normalizedQuery));
  const isCollapsed = collapsible && !expanded && !forceExpandedForFind;
  const charCount = plainText.trim().length;

  return (
    <>
      <div
        className="relative"
        data-testid="user-message-body"
        data-collapsed={isCollapsed ? "true" : "false"}
      >
        <div
          className={
            isCollapsed
              ? "max-h-[10.2em] overflow-hidden whitespace-pre-wrap break-words"
              : "whitespace-pre-wrap break-words"
          }
        >
          {children}
        </div>
        {isCollapsed && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--bg-surface)] via-[var(--bg-surface)]/85 to-transparent"
          />
        )}
      </div>
      {collapsible && !forceExpandedForFind && (
        <div className="mt-1.5 flex items-center justify-end">
          <button
            type="button"
            data-testid="user-message-toggle-btn"
            aria-expanded={!isCollapsed}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--bg-hover)] active:scale-[0.985]"
          >
            {isCollapsed ? (
              <>
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                <span>{t("ccs.chat.expandMessage")}</span>
                <span className="tabular-nums font-normal text-[var(--text-muted)]">
                  · {t("ccs.chat.messageChars", { count: charCount.toLocaleString() })}
                </span>
              </>
            ) : (
              <>
                <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                <span>{t("ccs.chat.collapseMessage")}</span>
              </>
            )}
          </button>
        </div>
      )}
    </>
  );
};

export interface UserMessageContentProps {
  text: string;
  attachments?: ChatMessageAttachment[];
  locale: Locale;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
  /** 允许调用方传入已渲染的非引用附件节点，兼容 ComposerBox 导出契约 */
  attachmentsSlot?: React.ReactNode;
}

/** 渲染用户气泡内容：结构化引用卡片 + 前导命令胶囊 + @文件引用胶囊正文 + 非引用附件列表 */
export const UserMessageContent: React.FC<UserMessageContentProps> = ({
  text,
  attachments,
  locale,
  highlightQuery = "",
  isActiveFindMatch = false,
  attachmentsSlot
}) => {
  const cleanText = getCleanUserMessageText(text);
  const quoteAttachments = (attachments ?? []).filter(
    (att) => att.kind === "quote" && Boolean((att.content ?? att.name).trim())
  );
  const otherAttachments = (attachments ?? []).filter((att) => att.kind !== "quote");

  const legacyQuote =
    quoteAttachments.length === 0 ? extractLeadingMarkdownQuote(cleanText) : null;
  const quotes =
    quoteAttachments.length > 0
      ? quoteAttachments.map((att) => (att.content ?? att.name).trim())
      : legacyQuote
        ? [legacyQuote.quote]
        : [];
  const bodyText = legacyQuote ? legacyQuote.body : cleanText;
  const { commands, body: remainder } = extractLeadingSlashCommands(bodyText);

  return (
    <>
      {quotes.length > 0 && (
        <div className={bodyText ? "mb-2 space-y-1.5" : "space-y-1.5"}>
          {quotes.map((quoteText, idx) => (
            <QuoteSnippetCard
              key={idx}
              content={quoteText}
              locale={locale}
              highlightQuery={highlightQuery}
              isActiveFindMatch={isActiveFindMatch}
            />
          ))}
        </div>
      )}
      {(commands.length > 0 || remainder) && (
        <CollapsibleUserMessageBody
          plainText={bodyText}
          locale={locale}
          highlightQuery={highlightQuery}
          isActiveFindMatch={isActiveFindMatch}
        >
          {commands.length > 0 && (
            <span
              className={
                remainder
                  ? "mr-1.5 inline-flex flex-wrap items-center gap-1.5 align-middle"
                  : "inline-flex flex-wrap items-center gap-1.5 align-middle"
              }
            >
              {commands.map((cmd, idx) => (
                <SlashCommandPill key={`${cmd}-${idx}`} name={cmd} variant="message">
                  <HighlightedText text={cmd} query={highlightQuery} active={isActiveFindMatch} />
                </SlashCommandPill>
              ))}
            </span>
          )}
          {remainder && renderTextWithFileMentions(remainder, highlightQuery, isActiveFindMatch)}
        </CollapsibleUserMessageBody>
      )}
      {attachmentsSlot !== undefined ? (
        attachmentsSlot
      ) : (
        <MessageAttachmentsList attachments={otherAttachments} />
      )}
    </>
  );
};
