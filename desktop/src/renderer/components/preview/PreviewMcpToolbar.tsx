import React from "react";
import { Activity, RefreshCw } from "lucide-react";
import { useT } from "../../lib/i18n";

/**
 * MCP App 沙箱模式顶部工具栏，展示资源 URI、CSP 标识、视口切换与桥接事件开关
 */
export const PreviewMcpToolbar: React.FC<{
  activeUri: string;
  viewportSwitcher: React.ReactNode;
  showMcpEvents: boolean;
  mcpEventsCount: number;
  onReload: () => void;
  onToggleEvents: () => void;
}> = ({
  activeUri,
  viewportSwitcher,
  showMcpEvents,
  mcpEventsCount,
  onReload,
  onToggleEvents
}) => {
  const t = useT();

  return (
    <>
      <div className="order-3 flex h-7 w-full min-w-0 basis-full items-center justify-between gap-2 overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] @[780px]:order-2 @[780px]:w-auto @[780px]:basis-0 @[780px]:flex-1">
        <span className="truncate font-mono text-[var(--text-secondary)]">
          {activeUri || "ui://"}
        </span>
        <span className="hidden shrink-0 rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-ok)] @[420px]:inline">
          {t("preview.cspNonceBadge")}
        </span>
      </div>

      <div className="order-2 ml-auto flex shrink-0 items-center gap-1 @[780px]:order-3 @[780px]:ml-0">
        {viewportSwitcher}

        <button
          type="button"
          data-testid="mcp-app-reload-btn"
          onClick={onReload}
          title={t("preview.reloadSandboxTitle")}
          aria-label={t("preview.reloadSandboxTitle")}
          className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          data-testid="mcp-app-events-toggle-btn"
          onClick={onToggleEvents}
          title={t("preview.toggleBridgeLogTitle")}
          aria-label={t("preview.toggleBridgeLogTitle")}
          className={`flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
            showMcpEvents
              ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Activity className="h-3 w-3 shrink-0" />
          <span className="hidden @[540px]:inline">
            {t("preview.eventsCount", { count: mcpEventsCount })}
          </span>
        </button>
      </div>
    </>
  );
};
