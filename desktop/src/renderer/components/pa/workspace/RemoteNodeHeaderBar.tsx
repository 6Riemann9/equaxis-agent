import React from "react";
import {
  AlertCircle,
  ArrowLeft,
  FileDiff,
  FolderOpen,
  FolderTree,
  Menu,
  PanelLeftOpen,
  RefreshCw,
  X,
  Zap
} from "lucide-react";
import type { PaNodeSummary, PaWarmPoolStatus } from "@shared/protocol";
import { selectByLocale, type Locale, type TranslatorFn } from "../../../lib/i18n";
import { EquaxisMark } from "../../EquaxisMark";
import { EquaxisSelect } from "../../ui/EquaxisSelect";
import type { RemoteSelectOption } from "./remote-workspace-helpers";

export interface RemoteNodeHeaderBarProps {
  locale: Locale;
  t: TranslatorFn<Locale>;
  webMode: boolean;
  onOpenSidebar?: () => void;
  sidebarCollapsed: boolean;
  onExpandSidebar?: () => void;
  nodeId: string;
  activeNode: PaNodeSummary | null;
  isOnline: boolean;
  isRunning: boolean;
  warmPool?: PaWarmPoolStatus;
  warmMatchesCwd: boolean;
  activeCwd: string;
  projectOptions: RemoteSelectOption[];
  hasProjects: boolean;
  activeSessionFile: string;
  loadingHistory: boolean;
  paFilesOpen: boolean;
  paDiffOpen: boolean;
  diffCount: number;
  onSelectProject: (cwd: string) => void;
  onRefreshHistory: () => void;
  onToggleFilesDrawer: () => void;
  onToggleDiffDrawer: () => void;
  onBackToLocal: () => void;
}

/** 顶部控制栏：节点身份 / 项目 / 热池状态 / 文件与 Diff 抽屉开关 / 切回本机 */
export const RemoteNodeHeaderBar: React.FC<RemoteNodeHeaderBarProps> = ({
  locale,
  t,
  webMode,
  onOpenSidebar,
  sidebarCollapsed,
  onExpandSidebar,
  nodeId,
  activeNode,
  isOnline,
  isRunning,
  warmPool,
  warmMatchesCwd,
  activeCwd,
  projectOptions,
  hasProjects,
  activeSessionFile,
  loadingHistory,
  paFilesOpen,
  paDiffOpen,
  diffCount,
  onSelectProject,
  onRefreshHistory,
  onToggleFilesDrawer,
  onToggleDiffDrawer,
  onBackToLocal
}) => {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/80 px-3 py-2 sm:px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
        {webMode && onOpenSidebar && (
          <button
            type="button"
            data-testid="web-open-sidebar-btn"
            aria-label={selectByLocale(locale, "打开设备与会话侧栏", "Open devices and sessions sidebar")}
            onClick={onOpenSidebar}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] lg:hidden"
          >
            <Menu className="h-4 w-4" />
          </button>
        )}
        {webMode && sidebarCollapsed && onExpandSidebar && (
          <button
            type="button"
            data-testid="web-expand-sidebar-btn"
            aria-label={selectByLocale(locale, "展开侧边栏", "Expand sidebar")}
            title={selectByLocale(locale, "展开侧边栏 (Ctrl+B)", "Expand sidebar (Ctrl+B)")}
            onClick={onExpandSidebar}
            className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] lg:inline-flex"
          >
            <PanelLeftOpen className="h-3.5 w-3.5" />
          </button>
        )}
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          <EquaxisMark
            className="h-5 w-5 shrink-0"
            thinking={isRunning || Boolean(warmPool?.warming)}
          />
          <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
            {activeNode?.name || nodeId}
          </span>
          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
              isOnline
                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isOnline ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
              }`}
            />
            <span>{isOnline ? t("pa.node.online") : t("pa.node.offline")}</span>
          </span>
          {activeNode?.platform && (
            <span className="hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] sm:inline">
              {activeNode.platform}
            </span>
          )}
        </div>

        {hasProjects && (
          <div className={webMode ? "hidden min-w-0 items-center gap-1.5 sm:flex" : "flex items-center gap-1.5"}>
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <EquaxisSelect<string>
              size="sm"
              className="max-w-[220px]"
              ariaLabel={t("pa.sidebar.projectLabel")}
              value={activeCwd}
              options={projectOptions}
              onChange={onSelectProject}
            />
          </div>
        )}

        <span
          className={`hidden shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium sm:inline-flex ${
            !isOnline
              ? "bg-[var(--bg-surface)] text-[var(--text-muted)]"
              : warmMatchesCwd
                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : warmPool?.warming
                  ? "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                  : "bg-[var(--bg-surface)] text-[var(--text-secondary)]"
          }`}
        >
          <Zap className="h-3 w-3" />
          <span>
            {!isOnline
              ? t("pa.node.offline")
              : warmMatchesCwd
                ? t("pa.sidebar.warmReady")
                : warmPool?.warming
                  ? t("pa.sidebar.warmWarming")
                  : t("pa.sidebar.warmCold")}
          </span>
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {activeSessionFile && (
          <button
            type="button"
            aria-label={t("pa.workspace.loadingHistory")}
            title={t("pa.workspace.loadingHistory")}
            disabled={!isOnline || loadingHistory}
            onClick={onRefreshHistory}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingHistory ? "animate-spin" : ""}`} />
          </button>
        )}

        <button
          type="button"
          data-testid="remote-files-toggle-btn"
          aria-pressed={paFilesOpen}
          onClick={onToggleFilesDrawer}
          className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition-colors sm:px-2.5 ${
            paFilesOpen
              ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          }`}
        >
          <FolderTree className="h-3.5 w-3.5" />
          <span>{selectByLocale(locale, "文件", "Files")}</span>
        </button>

        <button
          type="button"
          data-testid="remote-diff-toggle-btn"
          aria-pressed={paDiffOpen}
          onClick={onToggleDiffDrawer}
          className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
            paDiffOpen
              ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          }`}
        >
          <FileDiff className="h-3.5 w-3.5" />
          <span>{t("pa.workspace.diffBtn")}</span>
          {diffCount > 0 && (
            <span className="rounded-full bg-[var(--accent-soft)] px-1.5 font-mono text-[10px] tabular-nums text-[var(--accent-primary)]">
              {diffCount}
            </span>
          )}
        </button>

        {!webMode && (
          <button
            type="button"
            data-testid="remote-back-local-btn"
            onClick={onBackToLocal}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{t("pa.topNav.backToLocal")}</span>
          </button>
        )}
      </div>
    </div>
  );
};

export interface RemoteNodeStatusBannerProps {
  t: TranslatorFn<Locale>;
  paError: string | null;
  offlineNotice: boolean;
  onDismiss: () => void;
}

/** 顶部全局错误或离线排队提醒条 */
export const RemoteNodeStatusBanner: React.FC<RemoteNodeStatusBannerProps> = ({
  t,
  paError,
  offlineNotice,
  onDismiss
}) => {
  if (!paError && !offlineNotice) return null;
  return (
    <div
      role="alert"
      className={`flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-[12px] ${
        paError
          ? "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
          : "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{paError || t("pa.workspace.queuedOfflineNotice")}</span>
      </div>
      <button
        type="button"
        aria-label={t("pa.workspace.dismissErrorAria")}
        onClick={onDismiss}
        className="rounded p-0.5 hover:bg-black/10"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
