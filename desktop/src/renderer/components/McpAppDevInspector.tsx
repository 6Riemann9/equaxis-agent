import React, { useState } from "react";
import { Bug, Check, ChevronDown, ChevronUp, RefreshCw, ShieldAlert, Trash2, X } from "lucide-react";
import { createTranslator, type Locale } from "../lib/i18n";
import type { McpAppDevAppState } from "../lib/mcp-apps";

export interface McpAppPendingConfirmation {
  id: string;
  action: string;
  origin: string;
  params?: Record<string, unknown>;
}

export interface McpAppDevInspectorProps {
  locale: Locale;
  reloadEpoch: number;
  nonce: string;
  enableActionBridge: boolean;
  devMode: boolean;
  devState: McpAppDevAppState;
  pendingConfirmation: McpAppPendingConfirmation | null;
  onResolveConfirmation: (approved: boolean) => void;
  onClearLogs: () => void;
}

export const McpAppDevInspector: React.FC<McpAppDevInspectorProps> = ({
  locale,
  reloadEpoch,
  nonce,
  enableActionBridge,
  devMode,
  devState,
  pendingConfirmation,
  onResolveConfirmation,
  onClearLogs
}) => {
  const t = createTranslator(locale);
  const [expanded, setExpanded] = useState(devMode);

  if (!devMode && !pendingConfirmation) return null;

  return (
    <div data-testid="mcp-app-dev-inspector-root" className="border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/85 text-[11px]">
      {pendingConfirmation && (
        <div
          data-testid="mcp-app-action-confirm-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-3 py-2 text-[var(--status-warn)]"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-1.5 font-semibold">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{t("m19.mcpDev.confirmPrompt", { action: pendingConfirmation.action })}</span>
            </div>
            <div className="font-mono text-[10px] opacity-85">
              {t("m19.mcpDev.confirmOrigin", { origin: pendingConfirmation.origin })}
              {pendingConfirmation.params ? ` · ${JSON.stringify(pendingConfirmation.params).slice(0, 140)}` : ""}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="mcp-app-confirm-approve"
              onClick={() => onResolveConfirmation(true)}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--status-ok)] px-2 py-1 text-[10.5px] font-semibold text-white transition hover:opacity-90"
            >
              <Check className="h-3 w-3" />
              <span>{t("m19.mcpDev.approveBtn")}</span>
            </button>
            <button
              type="button"
              data-testid="mcp-app-confirm-deny"
              onClick={() => onResolveConfirmation(false)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--status-danger)]/40 bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-semibold text-[var(--status-danger)] transition hover:opacity-90"
            >
              <X className="h-3 w-3" />
              <span>{t("m19.mcpDev.denyBtn")}</span>
            </button>
          </div>
        </div>
      )}

      {devMode && (
        <div data-testid="mcp-app-dev-inspector">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Bug className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span className="font-semibold text-[var(--text-primary)]">{t("m19.mcpDev.inspectorTitle")}</span>
              <span
                data-testid="mcp-app-dev-reload-epoch"
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                {t("m19.mcpDev.reloadEpoch", { epoch: reloadEpoch })}
              </span>
              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                nonce:{nonce.slice(0, 8)}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  enableActionBridge ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]" : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                }`}
              >
                {enableActionBridge ? t("m19.mcpDev.bridgeActive") : t("m19.mcpDev.bridgeReadOnly")}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="mcp-app-dev-clear-logs"
                onClick={onClearLogs}
                aria-label={t("m19.mcpDev.clearLogsAria")}
                title={t("m19.mcpDev.clearLogs")}
                className="rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                <Trash2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                data-testid="mcp-app-dev-toggle"
                onClick={() => setExpanded((prev) => !prev)}
                aria-label={t("m19.mcpDev.collapseAria")}
                title={t("m19.mcpDev.inspectorToggle")}
                className="rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {expanded && (
            <div className="grid gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3 sm:grid-cols-2">
              <div className="space-y-1">
                <div className="text-[10.5px] font-semibold text-[var(--text-secondary)]">{t("m19.mcpDev.snapshotTitle")}</div>
                <pre
                  data-testid="mcp-app-dev-snapshot"
                  className="max-h-32 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[10px] text-[var(--text-primary)]"
                >
                  {devState.stateSnapshot ? JSON.stringify(devState.stateSnapshot, null, 2) : t("m19.mcpDev.snapshotEmpty")}
                </pre>
              </div>
              <div className="space-y-1">
                <div className="text-[10.5px] font-semibold text-[var(--text-secondary)]">{t("m19.mcpDev.logsTitle", { count: devState.logs.length })}</div>
                <div
                  data-testid="mcp-app-dev-logs"
                  className="max-h-32 space-y-1 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[10px]"
                >
                  {devState.logs.length === 0 ? (
                    <div className="text-[var(--text-muted)]">{t("m19.mcpDev.logsEmpty")}</div>
                  ) : (
                    devState.logs.slice(0, 25).map((entry) => (
                      <div key={entry.id} className="flex items-start justify-between gap-2 text-[var(--text-secondary)]">
                        <span className="truncate">[#{entry.reloadEpoch} {entry.kind}] {entry.summary}</span>
                        {entry.code && <span className="shrink-0 text-[9.5px] text-[var(--text-muted)]">{entry.code}</span>}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
