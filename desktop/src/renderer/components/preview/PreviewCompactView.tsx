import React from "react";
import { ExternalLink, Globe, Play, Radar, RefreshCw, ShieldCheck } from "lucide-react";
import type { PreviewLogEntry, PreviewScriptOption, PreviewServerState } from "@shared/protocol";
import type { McpAppResourceInput } from "../../lib/mcp-apps";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { pickPreviewDevScripts } from "../../lib/mini-pane-layout";

export const PreviewCompactView: React.FC<{
  cwd: string | null;
  previewState: PreviewServerState | null;
  scripts: PreviewScriptOption[];
  rawLogs: PreviewLogEntry[];
  activePreviewMcpApp: McpAppResourceInput | null;
  isRunning: boolean;
  isStarting: boolean;
  status: string;
  reloadEpoch: number;
  miniScale: number;
  detecting: boolean;
  miniPreviewBoxRef: React.RefObject<HTMLDivElement | null>;
  onReload: () => void;
  onStart: (scriptName: string) => void;
  onDetectServer: () => void;
  onRestore?: () => void;
}> = ({
  cwd,
  previewState,
  scripts,
  rawLogs,
  activePreviewMcpApp,
  isRunning,
  isStarting,
  status,
  reloadEpoch,
  miniScale,
  detecting,
  miniPreviewBoxRef,
  onReload,
  onStart,
  onDetectServer,
  onRestore
}) => {
  const t = useT();

  if (isRunning && previewState?.url) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2.5 text-[10.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
            <span className="truncate font-mono text-[var(--text-secondary)]">
              {previewState.targetPath || previewState.url}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onReload}
              title={t("preview.reloadPreview")}
              aria-label={t("preview.reloadPreview")}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => void getDesktopClient().openExternal?.(previewState.url!)}
              title={t("preview.openExternalCompact")}
              aria-label={t("preview.openExternalCompact")}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
            {onRestore && (
              <button
                type="button"
                onClick={onRestore}
                className="pl-0.5 text-[10.5px] text-[var(--accent-primary)] hover:underline"
              >
                {t("preview.expand")}
              </button>
            )}
          </div>
        </div>
        <div ref={miniPreviewBoxRef} className="relative min-h-0 flex-1 overflow-hidden bg-white">
          <iframe
            key={`compact-${previewState.url}-${previewState.revision ?? 0}-${reloadEpoch}`}
            src={previewState.url}
            title="App Preview Mini"
            style={{
              width: 960,
              height: 580,
              transform: `scale(${miniScale})`,
              transformOrigin: "top left"
            }}
            className="pointer-events-none border-0 bg-white"
            sandbox="allow-scripts allow-forms allow-same-origin"
            allow=""
          />
        </div>
      </div>
    );
  }

  const devScripts = pickPreviewDevScripts(scripts);
  const primaryScript = devScripts[0] ?? null;
  const stderrCount = rawLogs.filter((entry) => entry.stream === "stderr").length;
  const hasActiveMcpPreview = Boolean(activePreviewMcpApp);

  return (
    <div className="flex h-full items-center justify-between gap-2.5 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--accent-primary)]">
          {hasActiveMcpPreview ? (
            <ShieldCheck className="h-4 w-4 text-[var(--status-ok)]" />
          ) : (
            <Globe className="h-4 w-4" />
          )}
        </div>
        <div className="min-w-0">
          <div className="truncate text-[11.5px] font-medium text-[var(--text-primary)]">
            {hasActiveMcpPreview
              ? activePreviewMcpApp?.title || activePreviewMcpApp?.uri
              : previewState?.targetPath || previewState?.url || t("preview.idleTitle")}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 truncate text-[10.5px] text-[var(--text-muted)]">
            <span className="truncate">
              {hasActiveMcpPreview
                ? `MCP App · ${activePreviewMcpApp?.mimeType}`
                : isStarting
                  ? t("preview.startingServer")
                  : status === "error"
                    ? t("preview.serverError")
                    : primaryScript
                      ? t("preview.readyScript", { name: primaryScript.name })
                      : t("preview.noDevScript")}
            </span>
            {!hasActiveMcpPreview && stderrCount > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--status-danger-soft)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--status-danger)]">
                {stderrCount} err
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!hasActiveMcpPreview && primaryScript && !isStarting ? (
          <button
            type="button"
            onClick={() => onStart(primaryScript.name)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2 py-1 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
          >
            <Play className="h-2.5 w-2.5 fill-current" />
            <span>{t("preview.runScript", { name: primaryScript.name })}</span>
          </button>
        ) : !hasActiveMcpPreview ? (
          <button
            type="button"
            onClick={onDetectServer}
            disabled={detecting || !cwd}
            title={t("preview.detectServerCompact")}
            aria-label={t("preview.detectServerCompact")}
            className="flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <Radar className="h-3 w-3" />
          </button>
        ) : null}
        {onRestore && (
          <button
            type="button"
            onClick={onRestore}
            className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            {t("preview.openCompact")}
          </button>
        )}
      </div>
    </div>
  );
};
