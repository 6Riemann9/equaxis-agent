import React from "react";
import { AlertCircle, History, Loader2 } from "lucide-react";
import type {
  DefaultTranscriptView,
  PaRemoteChatMessage,
  PaWarmPoolStatus,
  VerbosityMode
} from "@shared/protocol";
import type { Locale, TranslatorFn } from "../../../lib/i18n";
import type { PaRemoteThreadState } from "../../../store/slices/types";
import { ChatMarkdownContent } from "../../ChatMarkdownContent";
import { EquaxisMark } from "../../EquaxisMark";
import {
  CopyMessageButton,
  SharedThinkingFold,
  SharedToolCard
} from "../../chat/ChatMessageShared";
import { UserMessageContent } from "../../chat/UserMessageContent";
import { extractBasename, formatMessageTime } from "./remote-workspace-helpers";

export interface RemoteStarterItem {
  title: string;
  prompt: string;
}

export interface RemoteThreadTranscriptProps {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  locale: Locale;
  t: TranslatorFn<Locale>;
  widthClass: string;
  verbosity: VerbosityMode;
  defaultView: DefaultTranscriptView;
  thread: PaRemoteThreadState | null;
  messages: PaRemoteChatMessage[];
  showWelcome: boolean;
  nodeDisplayName: string;
  activeCwd: string;
  isOnline: boolean;
  isRunning: boolean;
  warmPool?: PaWarmPoolStatus;
  warmMatchesCwd: boolean;
  starters: RemoteStarterItem[];
  onLoadOlder: () => void;
  onPickStarter: (prompt: string) => void;
}

/** 远程节点对话消息流、欢迎页与历史翻页区域 */
export const RemoteThreadTranscript: React.FC<RemoteThreadTranscriptProps> = ({
  scrollRef,
  onScroll,
  locale,
  t,
  widthClass,
  verbosity,
  defaultView,
  thread,
  messages,
  showWelcome,
  nodeDisplayName,
  activeCwd,
  isOnline,
  isRunning,
  warmPool,
  warmMatchesCwd,
  starters,
  onLoadOlder,
  onPickStarter
}) => {
  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
    >
      {thread?.hasMore && (
        <div className={`mx-auto mb-4 flex w-full ${widthClass} justify-center`}>
          <button
            type="button"
            data-testid="remote-load-older-btn"
            disabled={thread.loadingOlder}
            onClick={onLoadOlder}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {thread.loadingOlder ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <History className="h-3 w-3" />
            )}
            <span>
              {thread.loadingOlder
                ? t("pa.workspace.loadingOlder")
                : t("pa.workspace.loadOlder")}
            </span>
          </button>
        </div>
      )}

      {thread?.loadingHistory && messages.length === 0 ? (
        <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-[12.5px] text-[var(--text-muted)]">
          <Loader2 className="h-5 w-5 animate-spin text-[var(--accent-primary)]" />
          <span>{t("pa.workspace.loadingHistory")}</span>
        </div>
      ) : showWelcome ? (
        <div className="mx-auto flex h-full min-h-[280px] max-w-2xl flex-col items-center justify-center px-4 text-center">
          <EquaxisMark
            className="mb-3 h-12 w-12"
            thinking={Boolean(warmPool?.warming || isRunning)}
          />
          <h2 className="font-display-equaxis text-[20px] font-semibold text-[var(--text-primary)]">
            {t("pa.workspace.welcomeTitle", { name: nodeDisplayName })}
            {activeCwd ? ` · ${extractBasename(activeCwd)}` : ""}
          </h2>
          <p className="mt-1.5 text-[13px] text-[var(--text-secondary)]">
            {!isOnline
              ? t("pa.workspace.welcomeOffline")
              : warmMatchesCwd
                ? t("pa.workspace.welcomeWarm", { hits: warmPool?.hits ?? 0 })
                : t("pa.workspace.welcomeOnline")}
          </p>

          <div className="mt-6 grid w-full grid-cols-1 gap-2 sm:grid-cols-3">
            {starters.map((st, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => onPickStarter(st.prompt)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 p-3 text-left transition-all hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-elevated)]"
              >
                <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                  {st.title}
                </div>
                <div className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {st.prompt}
                </div>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {messages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div
                  key={msg.id}
                  className={`mx-auto flex w-full ${widthClass} flex-col items-end`}
                >
                  <div
                    className="max-w-[82%] rounded-2xl border border-[var(--border-user-bubble)] bg-[var(--bg-user-bubble)] px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)]"
                    style={{ fontFamily: "var(--font-response)" }}
                  >
                    <UserMessageContent
                      text={msg.text}
                      locale={locale}
                      attachmentsSlot={null}
                    />
                  </div>
                  <span className="mt-1 px-1 text-[10.5px] text-[var(--text-muted)]">
                    {formatMessageTime(msg.timestamp)}
                  </span>
                </div>
              );
            }

            if (msg.role === "system") {
              return (
                <div key={msg.id} className={`mx-auto w-full ${widthClass}`}>
                  <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--accent-primary)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                    <div className="whitespace-pre-wrap leading-relaxed">{msg.text}</div>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                className={`group mx-auto w-full ${widthClass} space-y-2 py-1`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <EquaxisMark className="h-4.5 w-4.5" thinking={Boolean(msg.streaming)} />
                    <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      Equaxis
                    </span>
                    {msg.modelLabel && (
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-muted)]">
                        {msg.modelLabel}
                      </span>
                    )}
                    {msg.aborted && (
                      <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.2 text-[10.5px] font-medium text-[var(--status-warn)]">
                        {t("pa.workspace.abortedBadge")}
                      </span>
                    )}
                    {msg.planPending && (
                      <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.2 text-[10.5px] font-medium text-[var(--accent-primary)]">
                        {t("pa.workspace.planPendingBadge")}
                      </span>
                    )}
                    {msg.truncated && (
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 text-[10.5px] text-[var(--text-muted)]">
                        {t("pa.workspace.truncatedBadge")}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <CopyMessageButton text={msg.text} locale={locale} />
                    <span className="text-[10.5px] tabular-nums text-[var(--text-muted)]">
                      {formatMessageTime(msg.timestamp)}
                    </span>
                  </div>
                </div>

                {msg.thinking && (
                  <SharedThinkingFold
                    thinking={msg.thinking}
                    streaming={Boolean(msg.streaming)}
                    verbosity={verbosity}
                    defaultView={defaultView}
                  />
                )}

                {msg.tools && msg.tools.length > 0 && (
                  <div className="space-y-1">
                    {msg.tools.map((tool) => (
                      <SharedToolCard key={tool.id} tool={tool} verbosity={verbosity} />
                    ))}
                  </div>
                )}

                {msg.text ? (
                  <ChatMarkdownContent text={msg.text} />
                ) : msg.streaming && !msg.thinking && !msg.tools?.length ? (
                  <div className="text-[12.5px] text-[var(--text-muted)]">
                    {t("pa.workspace.emptyReply")}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
