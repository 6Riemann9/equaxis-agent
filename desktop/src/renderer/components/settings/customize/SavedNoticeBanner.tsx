import React from "react";
import { CheckCircle2 } from "lucide-react";
import { translate } from "../../../lib/i18n";

/**
 * 返回扩展配置保存后的下一条消息生效提示文案：
 * - 中文："配置已保存，运行中会话将在下一条消息自动应用新配置"
 * - 英文："Saved. Active sessions will apply the new config on the next message."
 */
export function getCustomizeNextMessageNotice(isZh: boolean): string {
  if (isZh) {
    return translate("zh", "sx.customize.nextMessageNotice");
  }
  return translate("en", "sx.customize.nextMessageNotice");
}

export const SavedNoticeBanner: React.FC<{ message: string | null; testId: string }> = ({
  message,
  testId
}) => {
  if (!message) return null;
  return (
    <div
      data-testid={testId}
      className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]"
    >
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
      <span>{message}</span>
    </div>
  );
};
