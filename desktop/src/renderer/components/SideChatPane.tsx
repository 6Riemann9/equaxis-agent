import React, { useEffect, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUp, Eraser, ImagePlus, Quote, Sparkles, StickyNote, X } from "lucide-react";
import {
  extractPromptImages,
  isSupportedImageMime,
  readBrowserFilesToAttachments,
  type ComposerImageAttachment
} from "../lib/composer-attachments";
import { translate, useT } from "../lib/i18n";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import type {
  AskSideChatFn,
  SideChatMessageWithImages
} from "../store/slices/session/side-chat-actions";
import { useDesktopStore } from "../store/useDesktopStore";
import { ChatMarkdownLink, ChatMarkdownTable } from "./ChatMarkdownContent";
import { CollapsibleUserMessageBody } from "./chat/UserMessageContent";
import { CodeBlock } from "./CodeBlock";

const SIDE_CHAT_REMARK_PLUGINS = [remarkGfm];

const SideChatCode: NonNullable<Components["code"]> = ({
  className,
  children,
  node: _node,
  ...rest
}) => {
  const raw = String(children ?? "").replace(/\n$/, "");
  const match = /language-([^\s]+)/.exec(className || "");
  const isBlock = Boolean(match) || raw.includes("\n");
  if (!isBlock) {
    return (
      <code
        {...rest}
        className="rounded-[5px] bg-[var(--bg-elevated)]/80 px-1.5 py-[1px] font-mono text-[11.5px] text-[var(--accent-primary)]"
      >
        {children}
      </code>
    );
  }
  return <CodeBlock code={raw} language={match?.[1] || "text"} className="my-2" />;
};

const SideChatPre: NonNullable<Components["pre"]> = ({ children }) => <>{children}</>;

const SIDE_CHAT_MARKDOWN_COMPONENTS: Components = {
  code: SideChatCode,
  pre: SideChatPre,
  a: ChatMarkdownLink as Components["a"],
  table: ChatMarkdownTable
};

export const SideChatPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sideChatMessages = useDesktopStore((s) => s.sideChatMessages) as SideChatMessageWithImages[];
  const sideChatLoading = useDesktopStore((s) => s.sideChatLoading);
  const sideChatQuotedText = useDesktopStore((s) => s.sideChatQuotedText);
  const askSideChat = useDesktopStore((s) => s.askSideChat) as AskSideChatFn;
  const clearSideChat = useDesktopStore((s) => s.clearSideChat);
  const clearSideChatQuote = useDesktopStore((s) => s.clearSideChatQuote);
  const t = useT(locale);

  const [draft, setDraft] = useState("");
  const [pendingImages, setPendingImages] = useState<ComposerImageAttachment[]>([]);
  const [attachErrors, setAttachErrors] = useState<string[]>([]);
  const pendingImagesRef = useRef<ComposerImageAttachment[]>([]);
  pendingImagesRef.current = pendingImages;
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [sideChatMessages, sideChatLoading]);

  useEffect(() => {
    const onFocus = () => {
      window.requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener("equaxis:focus-sidechat", onFocus);
    return () => window.removeEventListener("equaxis:focus-sidechat", onFocus);
  }, []);

  const ingestImageFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const validImages: File[] = [];
    const preErrors: string[] = [];
    for (const file of files) {
      if (isSupportedImageMime(file.type)) {
        validImages.push(file);
      } else {
        preErrors.push(t("ccs.att.unsupportedBinary", { name: file.name || "file" }));
      }
    }
    if (validImages.length === 0) {
      setAttachErrors(preErrors);
      return;
    }
    const res = await readBrowserFilesToAttachments(validImages, pendingImagesRef.current, locale);
    const addedImages = res.added.filter(
      (item): item is ComposerImageAttachment => item.kind === "image"
    );
    if (addedImages.length > 0) {
      setPendingImages((prev) => {
        const ids = new Set(prev.map((img) => img.id));
        return [...prev, ...addedImages.filter((img) => !ids.has(img.id))];
      });
    }
    const combinedErrors = [...preErrors, ...res.errors];
    setAttachErrors(combinedErrors);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedImages: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && isSupportedImageMime(item.type)) {
        const f = item.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void ingestImageFiles(pastedImages);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (picked.length > 0) {
      void ingestImageFiles(picked);
    }
  };

  const removePendingImage = (id: string) => {
    setPendingImages((prev) => prev.filter((img) => img.id !== id));
  };

  const handleSubmit = async () => {
    const q = draft.trim();
    const imagesToSend = extractPromptImages(pendingImagesRef.current);
    if ((!q && imagesToSend.length === 0) || sideChatLoading) return;
    setDraft("");
    setPendingImages([]);
    setAttachErrors([]);
    await askSideChat(q, imagesToSend.length > 0 ? imagesToSend : undefined);
  };

  const quickChips =
    locale === "zh"
      ? [
          "概括当前分支与工作区现状",
          "把上面这段报错解释得更通俗一些",
          "帮我拟一条简洁的 Commit Message"
        ]
      : [
          "Summarize active workspace & branch",
          "Explain the latest error in plain words",
          "Draft a concise commit message"
        ];

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Context Isolation Banner */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 py-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
          <StickyNote className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span className="truncate">{translate(locale, "sideChatSubtitle")}</span>
        </div>
        {sideChatMessages.length > 0 && (
          <button
            type="button"
            onClick={clearSideChat}
            title={translate(locale, "clearAll")}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Eraser className="h-3 w-3" />
            <span>{translate(locale, "clearAll")}</span>
          </button>
        )}
      </div>

      {/* Messages Feed */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
        {sideChatMessages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
            </div>
            <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
              {translate(locale, "sideChatTitle")}
            </div>
            <div className="mt-4 flex w-full max-w-[260px] flex-col gap-1.5">
              {quickChips.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={sideChatLoading}
                  onClick={() => void askSideChat(chip)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/45 hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-50"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        ) : (
          sideChatMessages.map((msg) =>
            msg.role === "user" ? (
              <div key={msg.id} className="flex justify-end">
                <div
                  className="max-w-[88%] rounded-2xl border border-[var(--border-user-bubble)] bg-[var(--bg-user-bubble)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)]"
                  style={{ fontFamily: "var(--font-response)" }}
                >
                  {msg.quotedText && (
                    <div
                      data-testid="sidechat-user-quote-card"
                      className="mb-1.5 rounded-lg border-l-2 border-[var(--accent-primary)] bg-[var(--bg-elevated)]/75 px-2 py-1 text-[11px] leading-snug text-[var(--text-secondary)]"
                    >
                      <div className="mb-0.5 flex items-center gap-1 text-[10px] font-medium text-[var(--accent-primary)]">
                        <Quote className="h-2.5 w-2.5 shrink-0" />
                        <span>{t("ccs.chat.quoteLabel")}</span>
                      </div>
                      <div className="line-clamp-3 whitespace-pre-wrap break-words">
                        {msg.quotedText}
                      </div>
                    </div>
                  )}
                  {msg.images && msg.images.length > 0 && (
                    <div
                      data-testid="sidechat-user-images"
                      className="mb-1.5 flex flex-wrap gap-1.5"
                    >
                      {msg.images.map((img, idx) => (
                        <img
                          key={`${msg.id}-img-${idx}`}
                          src={`data:${img.mimeType};base64,${img.data}`}
                          alt={img.name || `image-${idx + 1}`}
                          title={img.name || `image-${idx + 1}`}
                          className="max-h-36 max-w-[160px] rounded-lg border border-[var(--border-subtle)] object-cover"
                        />
                      ))}
                    </div>
                  )}
                  {msg.text && (
                    <CollapsibleUserMessageBody plainText={msg.text} locale={locale}>
                      {msg.text}
                    </CollapsibleUserMessageBody>
                  )}
                </div>
              </div>
            ) : (
              <div key={msg.id} className="py-1">
                <div className="mb-1 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
                  <span className="font-medium text-[var(--text-secondary)]">Side Note</span>
                </div>
                <div className="equaxis-markdown text-[12.5px]">
                  <Markdown
                    remarkPlugins={SIDE_CHAT_REMARK_PLUGINS}
                    components={SIDE_CHAT_MARKDOWN_COMPONENTS}
                  >
                    {msg.text}
                  </Markdown>
                </div>
              </div>
            )
          )
        )}

        {sideChatLoading && (
          <div className="flex items-center gap-2 py-1 text-[11.5px] text-[var(--text-muted)]">
            <span className="animate-equaxis-pulse h-2 w-2 rounded-full bg-[var(--accent-primary)]" />
            <span>{locale === "zh" ? "正在查阅上下文..." : "Thinking..."}</span>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* Scratchpad Input */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 p-2.5">
        {sideChatQuotedText && (
          <div
            data-testid="sidechat-quote-banner"
            className="mb-2 flex items-start justify-between gap-2 rounded-lg border-l-2 border-[var(--accent-primary)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[10px] font-medium text-[var(--accent-primary)]">
                {t("ccs.chat.sideChatQuoteLabel")}
              </div>
              <div className="line-clamp-2 whitespace-pre-wrap text-[var(--text-secondary)]">
                {sideChatQuotedText}
              </div>
            </div>
            <button
              type="button"
              onClick={clearSideChatQuote}
              aria-label={t("ccs.chat.clearQuote")}
              title={t("ccs.chat.clearQuote")}
              className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        {attachErrors.length > 0 && (
          <div
            data-testid="sidechat-attach-errors"
            className="mb-2 flex items-start justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-400"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              {attachErrors.map((errText, idx) => (
                <div key={`sc-err-${idx}`} className="break-words">
                  {errText}
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setAttachErrors([])}
              aria-label={t("ccs.composer.dismissAttachError")}
              title={t("ccs.composer.dismissAttachError")}
              className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-red-500/20"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        {pendingImages.length > 0 && (
          <div
            data-testid="sidechat-pending-images"
            className="mb-2 flex flex-wrap gap-1.5"
          >
            {pendingImages.map((img) => (
              <div
                key={img.id}
                className="group relative h-12 w-12 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
              >
                <img
                  src={img.previewUrl}
                  alt={img.name}
                  title={img.name}
                  className="h-full w-full object-cover"
                />
                <button
                  type="button"
                  data-testid="sidechat-remove-image"
                  onClick={() => removePendingImage(img.id)}
                  aria-label={t("a11y.removeImage", { name: img.name })}
                  title={t("a11y.removeImage", { name: img.name })}
                  className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white opacity-90 transition-opacity hover:bg-black"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        <input
          ref={fileInputRef}
          data-testid="sidechat-image-input"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          onChange={handleFileChange}
          className="hidden"
        />
        <div className="flex items-end gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 py-2 focus-within:border-[var(--accent-primary)]/70">
          <button
            type="button"
            data-testid="sidechat-image-picker"
            disabled={sideChatLoading}
            onClick={() => fileInputRef.current?.click()}
            aria-label={t("ccs.composer.addFilesOrPhotos")}
            title={t("ccs.composer.addFilesOrPhotos")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-35"
          >
            <ImagePlus className="h-3.5 w-3.5" />
          </button>
          <textarea
            ref={inputRef}
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={translate(locale, "sideChatPlaceholder")}
            className="max-h-28 min-h-[38px] flex-1 resize-none bg-transparent text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <button
            type="button"
            disabled={(!draft.trim() && pendingImages.length === 0) || sideChatLoading}
            onClick={() => void handleSubmit()}
            aria-label={locale === "zh" ? "发送提问" : "Send message"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-35"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
