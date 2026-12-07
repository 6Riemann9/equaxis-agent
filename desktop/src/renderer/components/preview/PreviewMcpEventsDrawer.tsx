import React from "react";
import { useT } from "../../lib/i18n";
import type { McpBridgeEventEntry } from "./preview-constants";

export const PreviewMcpEventsDrawer: React.FC<{
  mcpEvents: McpBridgeEventEntry[];
  onClear: () => void;
  onHide: () => void;
}> = ({ mcpEvents, onClear, onHide }) => {
  const t = useT();

  return (
    <div
      data-testid="mcp-app-events-drawer"
      className="flex h-40 shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1 text-[11px] text-[var(--text-muted)]">
        <div className="flex items-center gap-2">
          <span className="font-medium text-[var(--text-secondary)]">
            {t("preview.bridgeEventsTitle", { count: mcpEvents.length })}
          </span>
          <span className="hidden rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[10px] text-[var(--status-ok)] sm:inline">
            {t("preview.nonceAllowlistBadge")}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClear}
            disabled={mcpEvents.length === 0}
            className="hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            {t("preview.clearEvents")}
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
        {mcpEvents.length === 0 ? (
          <div className="text-[var(--text-muted)]">
            {t("preview.noBridgeEvents")}
          </div>
        ) : (
          mcpEvents.map((entry) => {
            const timeStr = new Date(entry.timestamp).toLocaleTimeString();
            return (
              <div
                key={entry.id}
                className="flex items-baseline gap-2 border-b border-[var(--border-subtle)]/40 py-1 last:border-b-0"
              >
                <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                  {timeStr}
                </span>
                <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-primary)]">
                  {entry.message.type}
                </span>
                <span className="min-w-0 flex-1 break-all text-[10.5px] text-[var(--text-secondary)]">
                  {JSON.stringify(entry.message)}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
