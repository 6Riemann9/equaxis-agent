import React from "react";
import { Eye, GitBranch, RefreshCw, X } from "lucide-react";
import type { PaRemoteDiffFileEntry } from "@shared/protocol";
import { selectByLocale, type Locale, type TranslatorFn } from "../../../lib/i18n";
import type { PaRemoteDiffPatchState, PaRemoteDiffState } from "../../../store/slices/types";
import { RemoteFilesDrawer } from "../RemoteFilesDrawer";
import {
  resolveRemoteDiffLineClass,
  resolveRemoteDiffStatusClass
} from "./remote-workspace-helpers";

export interface RemoteSideDrawersProps {
  locale: Locale;
  t: TranslatorFn<Locale>;
  webMode: boolean;
  nodeId: string;
  activeCwd: string;
  isOnline: boolean;
  paDiffOpen: boolean;
  paFilesOpen: boolean;
  diffState: PaRemoteDiffState | null;
  diffFiles: PaRemoteDiffFileEntry[];
  selectedDiffFile: string | null;
  selectedPatch: PaRemoteDiffPatchState | null;
  onRefreshDiff: () => void;
  onCloseDiff: () => void;
  onSelectDiffFile: (filePath: string) => void;
  onPreviewFile: (filePath: string) => void;
}

/** 远程工作台右侧可折叠抽屉：Git Diff 审查抽屉与远程文件树抽屉 */
export const RemoteSideDrawers: React.FC<RemoteSideDrawersProps> = ({
  locale,
  t,
  webMode,
  nodeId,
  activeCwd,
  isOnline,
  paDiffOpen,
  paFilesOpen,
  diffState,
  diffFiles,
  selectedDiffFile,
  selectedPatch,
  onRefreshDiff,
  onCloseDiff,
  onSelectDiffFile,
  onPreviewFile
}) => {
  return (
    <>
      {paDiffOpen && (
        <aside
          data-testid="remote-diff-drawer"
          className={
            webMode
              ? "fixed inset-0 z-40 flex h-full w-full flex-col overflow-hidden bg-[var(--bg-sidebar)] pb-[env(safe-area-inset-bottom)] md:static md:w-[380px] md:shrink-0 md:border-l md:border-[var(--border-subtle)] md:pb-0 xl:w-[460px]"
              : "flex h-full w-[380px] shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-sidebar)] xl:w-[460px]"
          }
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <GitBranch className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
              <div className="min-w-0">
                <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                  {t("pa.workspace.diffTitle")}
                </div>
                {diffState?.overview?.branch && (
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {diffState.overview.branch}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                aria-label={t("pa.workspace.diffRefreshAria")}
                title={t("pa.workspace.diffRefreshAria")}
                disabled={Boolean(diffState?.loading) || !isOnline}
                onClick={onRefreshDiff}
                className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${diffState?.loading ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                aria-label={t("pa.workspace.diffCloseAria")}
                title={t("pa.workspace.diffCloseAria")}
                onClick={onCloseDiff}
                className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {diffState?.error && (
            <div className="border-b border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11px] text-[var(--status-danger)]">
              {diffState.error}
            </div>
          )}

          <div className="max-h-56 shrink-0 space-y-0.5 overflow-y-auto border-b border-[var(--border-subtle)] p-2">
            {diffState?.loading && diffFiles.length === 0 ? (
              <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                {t("pa.workspace.diffLoading")}
              </div>
            ) : diffFiles.length === 0 ? (
              <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                {t("pa.workspace.diffClean")}
              </div>
            ) : (
              diffFiles.map((file) => {
                const selected = file.path === selectedDiffFile;
                const statusColor = resolveRemoteDiffStatusClass(file.status);
                return (
                  <div
                    key={file.path}
                    className={`flex items-center gap-1 rounded-md px-2 py-1.5 transition-colors ${
                      selected
                        ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectDiffFile(file.path)}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-[11.5px]"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span
                          className={`shrink-0 rounded px-1 py-0.2 font-mono text-[10px] font-semibold ${statusColor}`}
                        >
                          {file.status}
                        </span>
                        <span className="truncate font-mono">{file.path}</span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums">
                        {file.added > 0 && (
                          <span className="text-[var(--diff-add-text)]">+{file.added} </span>
                        )}
                        {file.removed > 0 && (
                          <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid={`remote-diff-preview-file-${file.path}`}
                      aria-label={selectByLocale(locale, `预览 ${file.path}`, `Preview ${file.path}`)}
                      title={selectByLocale(locale, "打开完整文件预览", "Open full file preview")}
                      onClick={() => onPreviewFile(file.path)}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    >
                      <Eye className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-canvas)]">
            {!selectedDiffFile ? (
              <div className="p-4 text-[11.5px] text-[var(--text-muted)]">
                {t("pa.workspace.diffSelectFile")}
              </div>
            ) : !selectedPatch || selectedPatch.loading ? (
              <div className="p-4 text-[11.5px] text-[var(--text-muted)]">
                {t("pa.workspace.diffLoadingPatch")}
              </div>
            ) : selectedPatch.error ? (
              <div className="p-4 text-[11.5px] text-[var(--status-danger)]">
                {selectedPatch.error}
              </div>
            ) : (
              <div>
                {selectedPatch.truncated && (
                  <div className="border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
                    {t("pa.workspace.diffTruncated")}
                  </div>
                )}
                {selectedPatch.patch ? (
                  <div className="py-1 font-mono text-[11px] leading-[1.55]">
                    {selectedPatch.patch.split(/\r?\n/).map((line, idx) => (
                      <div
                        key={idx}
                        className={`whitespace-pre px-3 ${resolveRemoteDiffLineClass(line)}`}
                      >
                        {line || " "}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="p-4 text-[11.5px] text-[var(--text-muted)]">
                    {t("pa.workspace.diffNoText")}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {paFilesOpen && (
        <RemoteFilesDrawer
          nodeId={nodeId}
          cwd={activeCwd}
          isOnline={isOnline}
          webMode={webMode}
        />
      )}
    </>
  );
};
