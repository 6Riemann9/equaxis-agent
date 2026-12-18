import React from "react";
import { ChevronsDownUp, ChevronsUpDown, Pin } from "lucide-react";
import { translate, useT, type Locale } from "../../lib/i18n";
import { EquaxisMark } from "../EquaxisMark";

export interface AssistantMessageHeaderProps {
  locale: Locale;
  timestamp?: number;
  modelLabel?: string | null;
  sameModelAsPrevious?: boolean;
  showMark?: boolean;
  isPinned?: boolean;
  isAborted?: boolean;
  isActive?: boolean;
  activeLabel?: string;
  inlineFoldSlot?: React.ReactNode;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  className?: string;
}

/**
 * 统一助手消息头部（供 ChatThreadPane / ChatMessageRow / ChatModeView 复用）：
 * - 左侧仅保留轻量品牌标识、状态徽章与可选的内联轻思考折叠开关；
 * - 右侧提供轻量的助手回复折叠/展开开关（展开态 hover 显露，折叠态常驻）；
 * - 模型名与时间统一收拢到消息底部操作栏，保持头部极致干净。
 */
export const AssistantMessageHeader: React.FC<AssistantMessageHeaderProps> = ({
  locale,
  showMark = true,
  isPinned = false,
  isAborted = false,
  isActive = false,
  activeLabel,
  inlineFoldSlot,
  collapsed = false,
  onToggleCollapse,
  className = "mb-1.5"
}) => {
  const t = useT(locale);

  return (
    <div
      className={`flex min-w-0 items-center justify-between gap-3 text-[11.5px] text-[var(--text-muted)] ${className}`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {showMark && <EquaxisMark className="h-4 w-4 shrink-0 opacity-85" thinking={isActive} />}
        <span className="shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Equaxis</span>
        {inlineFoldSlot}
        {isPinned && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
            <Pin className="h-2.5 w-2.5" />
            {t("ccs.chat.pinnedBadge")}
          </span>
        )}
        {isAborted && (
          <span
            data-testid="assistant-aborted-badge"
            className="shrink-0 rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]"
          >
            {translate(locale, "messageAborted")}
          </span>
        )}
        {isActive && activeLabel && (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] font-medium text-[var(--status-ok)]">
            <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            {activeLabel}
          </span>
        )}
      </div>

      {onToggleCollapse && !isActive && (
        <button
          type="button"
          data-testid="assistant-reply-collapse-btn"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t("ccs.chat.expandReply") : t("ccs.chat.collapseReply")}
          title={collapsed ? t("ccs.chat.expandReply") : t("ccs.chat.collapseReply")}
          onClick={onToggleCollapse}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-[color,background-color,opacity] duration-150 ${
            collapsed
              ? "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] opacity-100 hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              : "text-[var(--text-muted)] opacity-0 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100"
          }`}
        >
          {collapsed ? (
            <>
              <ChevronsUpDown className="h-3 w-3 shrink-0" />
              <span>{t("ccs.chat.expandReply")}</span>
            </>
          ) : (
            <>
              <ChevronsDownUp className="h-3 w-3 shrink-0" />
              <span>{t("ccs.chat.hide")}</span>
            </>
          )}
        </button>
      )}
    </div>
  );
};

/** 助手回复折叠态单行摘要预览条（点击整行可展开） */
export const AssistantCollapsedPreview: React.FC<{
  text: string;
  onExpand: () => void;
}> = ({ text, onExpand }) => {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#>*\-\d.\s`]+/, "").trim())
      .find(Boolean) ?? "";
  if (!firstLine) return null;
  return (
    <button
      type="button"
      data-testid="assistant-reply-collapsed-preview"
      onClick={onExpand}
      className="block w-full truncate rounded-md px-2 py-1 text-left text-[12.5px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-secondary)]"
    >
      {firstLine}
    </button>
  );
};
