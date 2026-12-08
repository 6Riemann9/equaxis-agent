import React, { useState } from "react";
import { Quote } from "lucide-react";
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
  /(^|[\s(（【\[])@((?:[A-Za-z0-9_.\-/\\]*\.[A-Za-z0-9_-]+)|(?:[A-Za-z0-9_.-]+[\/\\][A-Za-z0-9_.\-/\\]*))(?=$|[\s,，。.;；:：)）】\]])/g;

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
        <div className="whitespace-pre-wrap break-words">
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
        </div>
      )}
      {attachmentsSlot !== undefined ? (
        attachmentsSlot
      ) : (
        <MessageAttachmentsList attachments={otherAttachments} />
      )}
    </>
  );
};
