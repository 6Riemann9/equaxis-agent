import React from "react";
import { Globe, Play, Radar, ShieldCheck } from "lucide-react";
import { useT } from "../../lib/i18n";

/**
 * Web Dev Server 未运行时的空状态与报错引导视图
 */
export const PreviewWebEmptyState: React.FC<{
  isError: boolean;
  errorMessage?: string | null;
  hasRawLogs: boolean;
  showLogs: boolean;
  hasScripts: boolean;
  selectedScript: string;
  isStarting: boolean;
  detecting: boolean;
  onShowLogs: () => void;
  onStart: () => void;
  onDetectServer: () => void;
  onOpenMcpApp: () => void;
}> = ({
  isError,
  errorMessage,
  hasRawLogs,
  showLogs,
  hasScripts,
  selectedScript,
  isStarting,
  detecting,
  onShowLogs,
  onStart,
  onDetectServer,
  onOpenMcpApp
}) => {
  const t = useT();

  return (
    <div className="mx-auto flex max-w-sm flex-col items-center text-center">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--accent-primary)]">
        <Globe className="h-5 w-5" />
      </div>
      <h3 className="text-sm font-semibold text-[var(--text-primary)]">
        {t("preview.emptyHeading")}
      </h3>
      <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
        {t("preview.emptyDescription")}
      </p>

      {isError && errorMessage ? (
        <div className="mt-3 w-full rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-3 py-2 text-left text-[11px] text-[var(--status-danger)]">
          <div className="font-medium">{errorMessage}</div>
          {hasRawLogs && !showLogs ? (
            <button
              type="button"
              onClick={onShowLogs}
              className="mt-1 text-[var(--accent-primary)] underline underline-offset-2"
            >
              {t("preview.expandErrorLogs")}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {hasScripts && !isStarting ? (
          <button
            type="button"
            onClick={onStart}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-ink)] transition hover:bg-[var(--accent-hover)]"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            <span>{t("preview.startSelectedScript", { script: selectedScript })}</span>
          </button>
        ) : null}
        <button
          type="button"
          data-testid="preview-detect-server-btn"
          onClick={onDetectServer}
          disabled={detecting}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <Radar className={`h-3.5 w-3.5 text-[var(--accent-primary)] ${detecting ? "animate-spin" : ""}`} />
          <span>{detecting ? t("preview.detecting") : t("preview.detectDevServer")}</span>
        </button>
        <button
          type="button"
          data-testid="preview-open-mcp-app-empty-btn"
          onClick={onOpenMcpApp}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("preview.mcpAppSandboxMenu")}</span>
        </button>
      </div>
    </div>
  );
};
