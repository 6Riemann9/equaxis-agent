import React from "react";
import type { PreviewLogEntry } from "@shared/protocol";
import { useT } from "../../lib/i18n";

export const PreviewLogsDrawer: React.FC<{
  visibleLogs: PreviewLogEntry[];
  onClear: () => void;
  onHide: () => void;
}> = ({ visibleLogs, onClear, onHide }) => {
  const t = useT();

  return (
    <div
      data-testid="preview-logs-drawer"
      className="flex h-36 shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1 text-[11px] text-[var(--text-muted)]">
        <span className="font-medium text-[var(--text-secondary)]">
          {t("preview.logsDrawerTitle", { count: visibleLogs.length })}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClear}
            className="hover:text-[var(--text-primary)]"
          >
            {t("preview.clearLogs")}
          </button>
          <button
            type="button"
            onClick={onHide}
            className="hover:text-[var(--text-primary)]"
          >
            {t("preview.hide")}
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed">
        {visibleLogs.length === 0 ? (
          <div className="text-[var(--text-muted)]">
            {t("preview.noLogsYet")}
          </div>
        ) : (
          visibleLogs.map((entry) => (
            <div
              key={entry.id}
              className={
                entry.stream === "stderr"
                  ? "text-[var(--status-danger)]"
                  : entry.stream === "system"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-secondary)]"
              }
            >
              {entry.text}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
