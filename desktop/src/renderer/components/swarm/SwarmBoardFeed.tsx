import React, { useMemo, useState } from "react";
import { ArrowUp, Filter, MessageSquare } from "lucide-react";
import type { SwarmBoardMessage, SwarmWorkerCard } from "@shared/protocol";
import type { Locale } from "../../lib/i18n";
import { useImeSafeEnter } from "../../lib/useImeSafeEnter";
import { PixelBeeAvatar } from "./PixelBeeAvatar";

export interface SwarmBoardFeedProps {
  messages: SwarmBoardMessage[];
  workers: SwarmWorkerCard[];
  headSeq: number;
  locale: Locale;
  sending?: boolean;
  draft: string;
  onChangeDraft: (text: string) => void;
  onSendMessage: (text: string) => void;
}

const MENTION_SPLIT_RE = /(@(?:[a-z0-9][a-z0-9_-]*|all)\b)/gi;
const MENTION_TOKEN_RE = /^@(?:[a-z0-9][a-z0-9_-]*|all)$/i;

function formatBoardTimestamp(raw: string | undefined): string {
  if (!raw) return "";
  const idx = raw.indexOf("T");
  if (idx !== -1) return raw.slice(idx + 1, idx + 9);
  const spaceIdx = raw.indexOf(" ");
  return spaceIdx !== -1 ? raw.slice(spaceIdx + 1, spaceIdx + 9) : raw.slice(0, 16);
}

/** 高亮共享消息板正文中 `@worker` / `@all` 唤醒门铃标签 */
export function renderHighlightedBoardText(text: string): React.ReactNode {
  const parts = text.split(MENTION_SPLIT_RE);
  return parts.map((part, idx) =>
    MENTION_TOKEN_RE.test(part) ? (
      <span
        key={`${idx}-${part}`}
        className="mx-0.5 inline-block rounded bg-[var(--accent-soft)] px-1 py-0.2 font-mono text-[11px] font-semibold text-[var(--accent-primary)]"
      >
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

/** Swarm 实时共享消息板：带 `#seq` 序列号、成员过滤、高亮 `@mention` 与人类直发介入输入框 */
export const SwarmBoardFeed: React.FC<SwarmBoardFeedProps> = ({
  messages,
  workers,
  headSeq,
  locale,
  sending = false,
  draft,
  onChangeDraft,
  onSendMessage
}) => {
  const isZh = locale === "zh";
  const [agentFilter, setAgentFilter] = useState<string>("__all__");

  const memberNames = useMemo(() => {
    const seen = new Set<string>(["coordinator"]);
    for (const w of workers) seen.add(w.name);
    for (const m of messages) seen.add(m.agent);
    return [...seen];
  }, [workers, messages]);

  const filteredMessages = useMemo(() => {
    const sorted = [...messages].sort((a, b) => a.seq - b.seq);
    if (agentFilter === "__all__") return sorted;
    return sorted.filter(
      (m) =>
        m.agent === agentFilter ||
        m.mentions?.includes(agentFilter) ||
        m.text.toLowerCase().includes(`@${agentFilter.toLowerCase()}`)
    );
  }, [messages, agentFilter]);

  const handleSubmit = () => {
    const clean = draft.trim();
    if (!clean || sending) return;
    onSendMessage(clean);
  };

  const imeEnter = useImeSafeEnter<HTMLTextAreaElement>({
    allowShiftEnter: true,
    onEnter: handleSubmit
  });

  const appendMentionChip = (target: string) => {
    const prefix = `@${target} `;
    if (draft.startsWith(prefix)) return;
    onChangeDraft(draft.trim() ? `${prefix}${draft.trimStart()}` : prefix);
  };

  return (
    <section
      data-testid="swarm-board-feed"
      className="flex min-h-[260px] flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75"
    >
      {/* 顶部栏：Head Seq 指示 + 成员过滤 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/55 px-3 py-2">
        <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-primary)]">
          <MessageSquare className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{isZh ? "共享消息板" : "Shared Board"}</span>
          <span
            data-testid="swarm-board-head-seq"
            className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]"
          >
            #{headSeq}
          </span>
        </div>

        <div className="flex items-center gap-1 overflow-x-auto">
          <Filter className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          <button
            type="button"
            onClick={() => setAgentFilter("__all__")}
            className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium transition-colors ${
              agentFilter === "__all__"
                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            {isZh ? "全部" : "All"}
          </button>
          {memberNames.map((name) => (
            <button
              key={name}
              type="button"
              data-testid={`swarm-board-filter-${name}`}
              onClick={() => setAgentFilter(agentFilter === name ? "__all__" : name)}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10.5px] transition-colors ${
                agentFilter === name
                  ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <PixelBeeAvatar name={name} size={13} />
              <span>@{name}</span>
            </button>
          ))}
        </div>
      </div>

      {/* 消息流 */}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {filteredMessages.length === 0 ? (
          <div className="flex h-full min-h-[120px] items-center justify-center text-center text-[11.5px] text-[var(--text-muted)]">
            {isZh ? "暂无消息记录，可通过下方输入框发送 @worker 指令" : "No board messages yet"}
          </div>
        ) : (
          filteredMessages.map((msg) => {
            const isHuman = msg.agent === "human" || msg.msgKind === "human";
            const isCoord = msg.agent === "coordinator";
            const senderTone = isHuman
              ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
              : isCoord
                ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]";
            return (
              <div
                key={`${msg.seq}-${msg.agent}`}
                data-testid={`swarm-board-msg-${msg.seq}`}
                className="rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/70 px-2.5 py-2 text-[12px]"
              >
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[10.5px] font-semibold text-[var(--text-muted)]">
                      #{msg.seq}
                    </span>
                    <button
                      type="button"
                      onClick={() => appendMentionChip(msg.agent)}
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.2 font-mono text-[10.5px] font-medium ${senderTone}`}
                    >
                      <PixelBeeAvatar name={msg.agent} size={14} />
                      <span>@{msg.agent}</span>
                    </button>
                    {msg.msgKind && (
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[9.5px] text-[var(--text-muted)]">
                        {msg.msgKind}
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {formatBoardTimestamp(msg.time || msg.createdAt)}
                  </span>
                </div>
                <div className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                  {renderHighlightedBoardText(msg.text)}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 人类直接介入输入框 */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 p-2.5">
        {workers.some((w) => w.state !== "killed") && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1 text-[10px]">
            <span className="text-[var(--text-muted)]">{isZh ? "快捷点名:" : "Mention:"}</span>
            {workers
              .filter((w) => w.state !== "killed")
              .slice(0, 6)
              .map((w) => (
                <button
                  key={w.name}
                  type="button"
                  onClick={() => appendMentionChip(w.name)}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[var(--text-secondary)] hover:border-[var(--accent-primary)]/45 hover:text-[var(--accent-primary)]"
                >
                  <PixelBeeAvatar name={w.name} state={w.state} size={13} />
                  <span>@{w.name}</span>
                </button>
              ))}
          </div>
        )}
        <div className="flex items-end gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 focus-within:border-[var(--accent-primary)]/70">
          <textarea
            rows={2}
            data-testid="swarm-board-input"
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
            onKeyDown={imeEnter.onKeyDown}
            placeholder={
              isZh
                ? "直接向 Swarm 发送 @worker 指令或反馈 (Enter 发送)..."
                : "Send @worker directive to the shared board (Enter to send)..."
            }
            className="max-h-24 min-h-[34px] flex-1 resize-none bg-transparent text-[12px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <button
            type="button"
            data-testid="swarm-board-send-btn"
            disabled={!draft.trim() || sending}
            onClick={handleSubmit}
            aria-label={isZh ? "发送到共享消息板" : "Post to shared board"}
            title={isZh ? "发送到共享消息板" : "Post to shared board"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-35"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </section>
  );
};
