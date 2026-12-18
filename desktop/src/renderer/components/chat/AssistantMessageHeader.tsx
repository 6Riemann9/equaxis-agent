import React from "react";
import { Pin } from "lucide-react";
import { formatCompactMessageDate } from "../../lib/chat-interactions";
import { translate, useT, type Locale } from "../../lib/i18n";
import { formatReadableModelLabel } from "../../lib/model-identity";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisMark } from "../EquaxisMark";

export interface AssistantMessageHeaderProps {
  locale: Locale;
  timestamp: number;
  modelLabel?: string | null;
  sameModelAsPrevious?: boolean;
  showMark?: boolean;
  isPinned?: boolean;
  isAborted?: boolean;
  isActive?: boolean;
  activeLabel?: string;
  inlineFoldSlot?: React.ReactNode;
  className?: string;
}

/**
 * 统一助手消息头部（供 ChatThreadPane / ChatMessageRow / ChatModeView 复用）：
 * - 左侧仅保留轻量品牌标识、状态徽章与可选的内联轻思考折叠开关；
 * - 右侧展示去路由前缀的可读模型短名（连续同模型时默认隐身、hover 淡入）与统一 `HH:mm` 紧凑时间；
 * - 不再重复渲染与底部操作栏冲突的复制按钮。
 */
export const AssistantMessageHeader: React.FC<AssistantMessageHeaderProps> = ({
  locale,
  timestamp,
  modelLabel,
  sameModelAsPrevious = false,
  showMark = true,
  isPinned = false,
  isAborted = false,
  isActive = false,
  activeLabel,
  inlineFoldSlot,
  className = "mb-1.5"
}) => {
  const t = useT(locale);
  const models = useDesktopStore((s) => s.models);
  const readableModel = formatReadableModelLabel(modelLabel, models);
  const rawModel = typeof modelLabel === "string" ? modelLabel.trim() : "";
  const compactTime = formatCompactMessageDate(timestamp, locale);
  const fullTime = Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toLocaleString() : "";
  const hideModelUntilHover = sameModelAsPrevious && !isActive;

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

      {(readableModel || compactTime) && (
        <div className="flex min-w-0 shrink-0 items-center gap-2 text-[11px] text-[var(--text-muted)]">
          {readableModel && (
            <span
              data-testid="assistant-msg-model-label"
              title={rawModel || readableModel}
              className={`max-w-[180px] truncate transition-[color,opacity] duration-150 group-hover:text-[var(--text-secondary)] ${
                hideModelUntilHover
                  ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                  : "opacity-100"
              }`}
            >
              {readableModel}
            </span>
          )}
          {compactTime && (
            <span
              data-testid="assistant-msg-timestamp"
              title={fullTime || undefined}
              className="shrink-0 tabular-nums transition-colors duration-150 group-hover:text-[var(--text-secondary)]"
            >
              {compactTime}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
