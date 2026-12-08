import React from "react";
import { AlertTriangle, ArrowUp, FileText, Folder, Link2, Terminal } from "lucide-react";
import type { SshWorkspaceListFilesResult, SshWorkspaceStatus } from "@shared/protocol";
import { useT, type Locale } from "../../../lib/i18n";

function parentRemotePath(rawPath: string): string {
  const clean = rawPath.trim().replace(/\/+$/, "");
  if (!clean || clean === "/" || clean === "~") return clean || "~";
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return clean.startsWith("~/") ? "~" : "/";
  return clean.slice(0, idx) || "/";
}

/** 缺 `equaxis-native` 时展示明确降级提示与恢复步骤的诊断卡片。 */
export const SshDegradedNativeCard: React.FC<{
  locale: Locale;
  diagnosticHint?: string | null;
}> = ({ locale, diagnosticHint }) => {
  const t = useT(locale);
  return (
    <div
      data-testid="ssh-degraded-native-card"
      className="space-y-1 rounded-lg border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] p-3 text-[11.5px]"
    >
      <div className="flex items-center gap-1.5 font-semibold text-[var(--status-warn)]">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>{t("m18.ssh.degradedTitle")}</span>
      </div>
      <p className="text-[var(--text-secondary)]">{t("m18.ssh.degradedDesc")}</p>
      {diagnosticHint && (
        <p className="font-mono text-[11px] text-[var(--text-muted)]">{diagnosticHint}</p>
      )}
      <p className="text-[11px] text-[var(--text-muted)]">{t("m18.ssh.installNativeHint")}</p>
    </div>
  );
};

/** Loopback 隧道健康状态与远端 PTY 同步元信息卡片组。 */
export const SshWorkspaceTelemetryGrid: React.FC<{
  locale: Locale;
  status: SshWorkspaceStatus | null;
}> = ({ locale, status }) => {
  const t = useT(locale);
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/40 p-2.5">
        <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--text-primary)]">
          <span className="inline-flex items-center gap-1">
            <Link2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("m18.ssh.tunnelHealthTitle")}</span>
          </span>
          {status && status.tunnels.length > 0 && (
            <span className={status.tunnelHealthy ? "text-[var(--status-ok)]" : "text-[var(--status-warn)]"}>
              {status.tunnelHealthy ? t("m18.ssh.tunnelHealthy") : t("m18.ssh.tunnelUnhealthy")}
            </span>
          )}
        </div>
        {!status || status.tunnels.length === 0 ? (
          <div className="text-[11px] text-[var(--text-muted)]">{t("m18.ssh.tunnelEmpty")}</div>
        ) : (
          <div className="space-y-1 font-mono text-[11px]">
            {status.tunnels.map((tun) => (
              <div
                key={tun.id}
                className="flex items-center justify-between text-[var(--text-secondary)]"
              >
                <span>
                  {tun.channel}: {tun.localHost}:{tun.localPort} → :{tun.remotePort}
                </span>
                <span className={tun.healthy ? "text-[var(--status-ok)]" : "text-[var(--status-danger)]"}>
                  {tun.latencyMs !== null
                    ? t("m18.ssh.latencyMs", { ms: tun.latencyMs })
                    : tun.status}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/40 p-2.5">
        <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--text-primary)]">
          <span className="inline-flex items-center gap-1">
            <Terminal className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("m18.ssh.ptySyncTitle")}</span>
          </span>
          <span
            className={
              status?.ptySync.available ? "text-[var(--status-ok)]" : "text-[var(--text-muted)]"
            }
          >
            {status?.ptySync.available
              ? t("m18.ssh.ptySyncAvailable")
              : t("m18.ssh.ptySyncUnavailable")}
          </span>
        </div>
        <div className="font-mono text-[11px] text-[var(--text-secondary)]">
          {t("m18.ssh.ptyEndpoint", {
            transport: status?.ptySync.transport ?? "unavailable",
            endpoint: status?.ptySync.localEndpoint ?? "-"
          })}
        </div>
        {status && (status.reconnectAttempts > 0 || status.nextReconnectDelayMs !== null) && (
          <div className="text-[11px] text-[var(--text-muted)]">
            {t("m18.ssh.reconnectMeta", {
              attempts: status.reconnectAttempts,
              max: status.maxReconnectAttempts,
              delayMs: status.nextReconnectDelayMs ?? 0
            })}
          </div>
        )}
      </div>
    </div>
  );
};

/** 远端工作区目录文件浏览面板（自动标明 `native-tunnel` 与 `ssh-ls` 降级来源）。 */
export const SshRemoteFileBrowserPanel: React.FC<{
  locale: Locale;
  browsePath: string;
  onChangePath: (nextPath: string) => void;
  onBrowseFiles: (targetPath: string) => void | Promise<void>;
  disabled: boolean;
  filesResult: SshWorkspaceListFilesResult | null;
}> = ({ locale, browsePath, onChangePath, onBrowseFiles, disabled, filesResult }) => {
  const t = useT(locale);
  return (
    <div className="space-y-2 rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium text-[var(--text-primary)]">
          {t("m18.ssh.filesTitle")}
        </span>
        {filesResult && filesResult.source !== "unavailable" && (
          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
            {filesResult.source === "native-tunnel"
              ? t("m18.ssh.filesSourceNative")
              : t("m18.ssh.filesSourceSshLs")}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label={t("m18.ssh.filesUpBtn")}
          disabled={disabled}
          onClick={() => {
            const parent = parentRemotePath(browsePath);
            onChangePath(parent);
            void onBrowseFiles(parent);
          }}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] disabled:opacity-45"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <input
          aria-label={t("m18.ssh.filesTitle")}
          value={browsePath}
          onChange={(e) => onChangePath(e.target.value)}
          placeholder={t("m18.ssh.filesPathPlaceholder")}
          className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
        />
        <button
          type="button"
          data-testid="ssh-ws-browse-btn"
          disabled={disabled}
          onClick={() => void onBrowseFiles(browsePath.trim() || "~")}
          className="h-7 shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11.5px] text-[var(--text-primary)] disabled:opacity-45"
        >
          {t("m18.ssh.filesBrowseBtn")}
        </button>
      </div>
      {!filesResult || filesResult.entries.length === 0 ? (
        <div className="py-2 text-center text-[11px] text-[var(--text-muted)]">
          {t("m18.ssh.filesEmpty")}
        </div>
      ) : (
        <div className="max-h-44 space-y-0.5 overflow-y-auto font-mono text-[11.5px]">
          {filesResult.entries.map((entry) =>
            entry.type === "directory" ? (
              <button
                key={entry.path}
                type="button"
                disabled={disabled}
                onClick={() => {
                  onChangePath(entry.path);
                  void onBrowseFiles(entry.path);
                }}
                className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                <span className="truncate">{entry.name}/</span>
              </button>
            ) : (
              <div
                key={entry.path}
                className="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[var(--text-secondary)]"
              >
                <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{entry.name}</span>
              </div>
            )
          )}
          {filesResult.truncated && (
            <div className="pt-1 text-[10.5px] text-[var(--text-muted)]">
              {t("m18.ssh.filesTruncated", { count: filesResult.entries.length })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
