import React from "react";
import type { AskUserToolData } from "@shared/protocol";
import { type Locale, useT } from "../../lib/i18n";

export interface AskUserSummaryCardProps {
  items: readonly AskUserToolData[];
  locale: Locale;
}

/**
 * 在助手回合消息流中渲染已完成的用户提问与选择记录摘要卡片。
 */
export const AskUserSummaryCard: React.FC<AskUserSummaryCardProps> = ({ items, locale }) => {
  const t = useT(locale);
  if (!items || items.length === 0) return null;

  return (
    <div
      data-testid="ask-user-summary-card"
      className="my-2.5 divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/55"
    >
      {items.map((item, idx) => (
        <div key={`${idx}-${item.question}`} className="px-3.5 py-2.5">
          <div className="text-[12.5px] font-medium leading-snug text-[var(--text-primary)]">
            {item.question}
          </div>
          <div className="mt-1 text-[12px] leading-snug text-[var(--text-muted)]">
            {item.answer ? item.answer : t("ccs.chat.askUserDismissed")}
          </div>
        </div>
      ))}
    </div>
  );
};
