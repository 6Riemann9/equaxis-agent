import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  RotateCcw
} from "lucide-react";
import type {
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateInstallResult
} from "@shared/protocol";

export interface SystemUpdateSectionProps {
  isZh: boolean;
  updateStatus: UpdateCheckResult | null;
  downloadResult: UpdateDownloadResult | null;
  installResult: UpdateInstallResult | null;
  downloadingUpdate: boolean;
  installingUpdate: boolean;
  canOpenExternal: boolean;
  canOpenPath: boolean;
  formatBytes: (bytes: number) => string;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onOpenExternal: (url: string) => void;
  onOpenPath: (targetPath: string) => void;
}

/** 系统设置页更新检查、下载校验与一键安装重启状态面板 */
export const SystemUpdateSection: React.FC<SystemUpdateSectionProps> = ({
  isZh,
  updateStatus,
  downloadResult,
  installResult,
  downloadingUpdate,
  installingUpdate,
  canOpenExternal,
  canOpenPath,
  formatBytes,
  onDownloadUpdate,
  onInstallUpdate,
  onOpenExternal,
  onOpenPath
}) => {
  if (!updateStatus) return null;

  return (
    <div
      data-testid="system-update-status"
      className="space-y-2.5 bg-[var(--bg-canvas)]/45 px-4 py-3 text-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {updateStatus.ok ? (
          updateStatus.hasUpdate ? (
            <>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-[var(--accent-primary)]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="font-medium">
                    {isZh
                      ? `发现新版本 v${updateStatus.latestVersion}（当前 v${updateStatus.currentVersion}）`
                      : `New version v${updateStatus.latestVersion} available (current v${updateStatus.currentVersion})`}
                  </span>
                  {updateStatus.channel && (
                    <span className="rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px]">
                      {updateStatus.channel}
                    </span>
                  )}
                  {updateStatus.blockmapAvailable && (
                    <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {isZh ? "支持块差分" : "Delta blockmap"}
                    </span>
                  )}
                </div>
                {(updateStatus.artifactName || updateStatus.expectedSha256Hex) && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pl-6 font-mono text-[10.5px] text-[var(--text-muted)]">
                    {updateStatus.artifactName && <span>{updateStatus.artifactName}</span>}
                    {updateStatus.expectedSha256Hex && (
                      <span className="truncate">
                        SHA-256: {updateStatus.expectedSha256Hex.slice(0, 16)}…
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="system-download-update-btn"
                  disabled={downloadingUpdate || installingUpdate}
                  onClick={onDownloadUpdate}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {downloadingUpdate ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Download className="h-3 w-3" />
                  )}
                  <span>
                    {downloadingUpdate
                      ? isZh
                        ? "正在下载并校验..."
                        : "Downloading & verifying..."
                      : isZh
                        ? "下载并校验更新包"
                        : "Download & verify update"}
                  </span>
                </button>
                {updateStatus.releaseUrl && canOpenExternal && (
                  <button
                    type="button"
                    onClick={() => onOpenExternal(updateStatus.releaseUrl!)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15"
                  >
                    <span>{isZh ? "查看 Release" : "Open Release"}</span>
                    <ExternalLink className="h-3 w-3" />
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2 text-[var(--status-ok)]">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>
                {isZh
                  ? `当前已是最新版本 (v${updateStatus.currentVersion}${updateStatus.channel ? ` · ${updateStatus.channel}` : ""})`
                  : `You are up to date (v${updateStatus.currentVersion}${updateStatus.channel ? ` · ${updateStatus.channel}` : ""})`}
              </span>
            </div>
          )
        ) : (
          <div className="flex items-center gap-2 text-[var(--text-secondary)]">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--status-warn)]" />
            <span>
              {isZh
                ? `检查更新失败：${updateStatus.error ?? "网络不可达"}`
                : `Update check failed: ${updateStatus.error ?? "network error"}`}
            </span>
          </div>
        )}
      </div>

      {downloadResult &&
        (downloadResult.ok ? (
          <div
            data-testid="system-update-download-result"
            className="space-y-1.5 rounded-lg border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-3 py-2 text-[11.5px]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--status-ok)]">
                {isZh
                  ? `v${downloadResult.version} (${downloadResult.channel}) 更新包已通过双摘要校验并暂存，可直接一键安装并重启`
                  : `Verified v${downloadResult.version} (${downloadResult.channel}) update staged; ready to install & restart`}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="system-install-update-btn"
                  disabled={installingUpdate || downloadingUpdate}
                  onClick={onInstallUpdate}
                  className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {installingUpdate ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3 w-3" />
                  )}
                  <span>
                    {installingUpdate
                      ? isZh
                        ? "正在启动安装器..."
                        : "Starting installer..."
                      : isZh
                        ? "立即安装并重启"
                        : "Install & restart"}
                  </span>
                </button>
                {canOpenPath && (
                  <button
                    type="button"
                    onClick={() => onOpenPath(downloadResult.filePath)}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                  >
                    <FolderOpen className="h-3 w-3" />
                    <span>{isZh ? "打开暂存文件" : "Open staged file"}</span>
                  </button>
                )}
              </div>
            </div>
            <div className="space-y-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              <div className="break-all">SHA-256: {downloadResult.sha256Hex}</div>
              <div>
                {isZh ? "下载模式" : "Transfer"}:{" "}
                {downloadResult.differentialUsed
                  ? isZh
                    ? "块差分增量"
                    : "Differential delta"
                  : isZh
                    ? "全量校验下载"
                    : "Full verified download"}{" "}
                · {isZh ? "复用" : "reused"} {formatBytes(downloadResult.reusedBytes)} ·{" "}
                {isZh ? "实际下载" : "downloaded"} {formatBytes(downloadResult.downloadedBytes)} ·{" "}
                {isZh ? "总大小" : "total"} {formatBytes(downloadResult.byteLength)}
              </div>
              <div className="break-all">
                {isZh ? "暂存位置" : "Staged path"}: {downloadResult.filePath}
              </div>
            </div>
          </div>
        ) : (
          <div
            data-testid="system-update-download-error"
            className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]"
          >
            {isZh
              ? `更新包下载或校验失败：${downloadResult.error ?? "未知错误"}`
              : `Update download or verification failed: ${downloadResult.error ?? "unknown error"}`}
          </div>
        ))}

      {installResult &&
        (installResult.ok ? (
          <div
            data-testid="system-update-install-result"
            className="rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 py-2 text-[11.5px] text-[var(--accent-primary)]"
          >
            {isZh
              ? `已通过安全重验并启动 v${installResult.version} 安装程序${installResult.willQuit ? "，应用即将重启完成更新" : ""}`
              : `Verified and launched v${installResult.version} installer${installResult.willQuit ? "; restarting app to finish update" : ""}`}
          </div>
        ) : (
          <div
            data-testid="system-update-install-error"
            className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]"
          >
            {isZh
              ? `启动更新安装失败：${installResult.error ?? "未知错误"}`
              : `Failed to launch update installer: ${installResult.error ?? "unknown error"}`}
          </div>
        ))}
    </div>
  );
};
