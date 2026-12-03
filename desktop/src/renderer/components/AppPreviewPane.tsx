import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  Globe,
  Monitor,
  Play,
  RefreshCw,
  Send,
  Smartphone,
  Square,
  Tablet
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

type ViewportKind = "desktop" | "tablet" | "mobile";

const VIEWPORT_WIDTHS: Record<ViewportKind, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px"
};

export const AppPreviewPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const previewState = useDesktopStore((s) => s.previewState);
  const startPreview = useDesktopStore((s) => s.startPreview);
  const stopPreview = useDesktopStore((s) => s.stopPreview);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);

  const scripts = previewState?.scripts ?? [];
  const [selectedScript, setSelectedScript] = useState<string>(
    previewState?.scriptName ?? scripts[0]?.name ?? ""
  );
  const [viewport, setViewport] = useState<ViewportKind>("desktop");
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (previewState?.scriptName) {
      setSelectedScript(previewState.scriptName);
    } else if (!selectedScript && scripts.length > 0) {
      setSelectedScript(scripts[0].name);
    }
  }, [previewState?.scriptName, scripts, selectedScript]);

  const isRunning = previewState?.status === "running" || previewState?.status === "starting";
  const logs = previewState?.logs ?? [];
  const errorLogs = logs.filter(
    (l) => l.stream === "stderr" || /error|exception|failed|uncaught/i.test(l.text)
  );

  const feedErrorsToAgent = async () => {
    const relevant = (errorLogs.length > 0 ? errorLogs : logs).slice(-20);
    if (relevant.length === 0) return;
    const formatted = relevant.map((l) => `[${l.stream}] ${l.text}`).join("\n");
    await sendPrompt(
      locale === "zh"
        ? `请诊断并修复预览 Dev Server 控制台输出中的错误：\n\`\`\`\n${formatted}\n\`\`\``
        : `Please diagnose and fix the following App Preview Dev Server errors:\n\`\`\`\n${formatted}\n\`\`\``
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <select
            value={selectedScript}
            onChange={(e) => setSelectedScript(e.target.value)}
            disabled={scripts.length === 0 || isRunning}
            className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          >
            {scripts.length === 0 ? (
              <option value="">{translate(locale, "previewNoScripts")}</option>
            ) : (
              scripts.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))
            )}
          </select>

          {isRunning ? (
            <button
              type="button"
              onClick={() => void stopPreview()}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-2.5 text-[11px] font-medium text-[var(--status-danger)] hover:opacity-90"
            >
              <Square className="h-3 w-3 fill-current" />
              {translate(locale, "previewStop")}
            </button>
          ) : (
            <button
              type="button"
              disabled={!selectedScript}
              onClick={() => void startPreview(selectedScript)}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              {translate(locale, "previewStart")}
            </button>
          )}
        </div>

        {/* Viewport Switcher */}
        <div className="flex items-center gap-1">
          <div className="flex overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {(
              [
                ["desktop", Monitor],
                ["tablet", Tablet],
                ["mobile", Smartphone]
              ] as const
            ).map(([kind, Icon]) => (
              <button
                key={kind}
                type="button"
                onClick={() => setViewport(kind)}
                title={kind}
                className={`flex h-7 w-7 items-center justify-center transition-colors ${
                  viewport === kind
                    ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setReloadTick((v) => v + 1)}
            disabled={!previewState?.url}
            title={translate(locale, "previewRefresh")}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          {previewState?.url && (
            <button
              type="button"
              onClick={() => void getDesktopClient().openExternal?.(previewState.url!)}
              title={translate(locale, "previewOpenExternal")}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* URL Address Bar */}
      <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[11px]">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            previewState?.status === "running"
              ? "bg-[var(--status-ok)]"
              : previewState?.status === "starting"
                ? "animate-pulse bg-[var(--status-warn)]"
                : previewState?.status === "error"
                  ? "bg-[var(--status-danger)]"
                  : "bg-[var(--text-muted)]"
          }`}
        />
        <Globe className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        <span className="truncate font-mono text-[var(--text-secondary)]">
          {previewState?.url || "http://localhost:..."}
        </span>
      </div>

      {/* Live iframe stage */}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[var(--bg-canvas)] p-2.5">
        {previewState?.url ? (
          <div
            style={{ width: VIEWPORT_WIDTHS[viewport] }}
            className="h-full max-w-full overflow-hidden rounded-xl border border-[var(--border-strong)] bg-white shadow-lg transition-[width] duration-200"
          >
            <iframe
              key={`${previewState.url}-${reloadTick}`}
              src={previewState.url}
              title="Equaxis App Preview"
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
              referrerPolicy="no-referrer"
              className="h-full w-full border-0"
            />
          </div>
        ) : (
          <div className="max-w-sm text-center">
            <Globe className="mx-auto mb-2.5 h-8 w-8 text-[var(--accent-primary)]/75" />
            <div className="text-[13px] font-semibold text-[var(--text-primary)]">
              {translate(locale, "previewEmptyTitle")}
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              {translate(locale, "previewEmptyDesc")}
            </p>
            {previewState?.error && (
              <div className="mt-3 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] p-2.5 text-[11px] text-[var(--status-danger)]">
                {previewState.error}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Console Logs Drawer */}
      <div className="flex h-40 shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1.5">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
            {errorLogs.length > 0 && (
              <AlertTriangle className="h-3 w-3 text-[var(--status-warn)]" />
            )}
            <span>{translate(locale, "previewLogsTitle")}</span>
            <span className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
              ({logs.length})
            </span>
          </span>
          <button
            type="button"
            disabled={logs.length === 0}
            onClick={() => void feedErrorsToAgent()}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50 disabled:opacity-40"
          >
            <Send className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>{translate(locale, "previewFeedErrors")}</span>
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg-input)] p-2 font-mono text-[10.5px] leading-relaxed">
          {logs.slice(-80).map((entry) => (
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
          ))}
        </div>
      </div>
    </div>
  );
};
