import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Eye,
  FileWarning,
  FolderTree,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  X
} from "lucide-react";
import type { FileTreeNode } from "@shared/protocol";
import { selectByLocale } from "../../lib/i18n";
import {
  highlightCodeToHtml,
  highlightCodeToHtmlSync,
  inferLanguageFromPath
} from "../../lib/shiki";
import { makePaDiffKey } from "../../store/slices/pa-remote-runtime";
import { useDesktopStore } from "../../store/useDesktopStore";
import { NerdChevronIcon, NerdFileIcon, NerdFolderIcon } from "../NerdIcons";
import { detectDualModePreviewKind, FileRichPreview } from "../files/FileRichPreview";

function filterTreeNodes(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      if (node.name.toLowerCase().includes(q) || node.relPath.toLowerCase().includes(q)) {
        out.push(node);
      }
    } else {
      const children = node.children ? filterTreeNodes(node.children, q) : [];
      if (children.length > 0 || node.name.toLowerCase().includes(q)) {
        out.push({ ...node, children });
      }
    }
  }
  return out;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const RemoteTreeNodeItem: React.FC<{
  node: FileTreeNode;
  depth: number;
  selectedPath: string | null;
  forceExpand: boolean;
  onSelectFile: (relPath: string) => void;
  onExpandDir: (relPath: string) => void;
}> = ({ node, depth, selectedPath, forceExpand, onSelectFile, onExpandDir }) => {
  const [open, setOpen] = useState(depth < 1);
  const isDir = node.kind === "dir";
  const isSelected = !isDir && selectedPath === node.relPath;
  const isOpen = forceExpand || open;

  return (
    <div>
      <button
        type="button"
        data-testid={isDir ? `remote-tree-dir-${node.relPath}` : `remote-tree-file-${node.relPath}`}
        onClick={() => {
          if (isDir) {
            const next = !open;
            setOpen(next);
            if (next && node.children === undefined) {
              onExpandDir(node.relPath);
            }
          } else {
            onSelectFile(node.relPath);
          }
        }}
        style={{ paddingLeft: `${8 + depth * 12}px` }}
        className={`flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[12px] transition-colors sm:py-1 sm:text-[11.5px] ${
          isSelected
            ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        {isDir ? (
          <>
            <NerdChevronIcon
              direction={isOpen ? "down" : "right"}
              className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
            />
            <NerdFolderIcon open={isOpen} name={node.name} className="h-3.5 w-3.5 shrink-0" />
          </>
        ) : (
          <>
            <span className="w-3 shrink-0" />
            <NerdFileIcon fileName={node.name} className="h-3.5 w-3.5 shrink-0" />
          </>
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] sm:text-[11px]">
          {node.name}
        </span>
      </button>

      {isDir && isOpen && node.children && node.children.length > 0 && (
        <div>
          {node.children.map((child) => (
            <RemoteTreeNodeItem
              key={child.relPath}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              forceExpand={forceExpand}
              onSelectFile={onSelectFile}
              onExpandDir={onExpandDir}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export interface RemoteFilesDrawerProps {
  nodeId: string;
  cwd: string;
  isOnline: boolean;
  webMode?: boolean;
}

/** 远程节点工作区文件树与多格式文件预览抽屉（代码 Shiki、Markdown、SVG、CSV、图片、PDF） */
export const RemoteFilesDrawer: React.FC<RemoteFilesDrawerProps> = ({
  nodeId,
  cwd,
  isOnline,
  webMode = false
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const theme = useDesktopStore((s) => s.theme);
  const darkCodeTheme = useDesktopStore((s) => s.settings.code.darkCodeTheme);
  const lightCodeTheme = useDesktopStore((s) => s.settings.code.lightCodeTheme);
  const paFilesByKey = useDesktopStore((s) => s.paFilesByKey);
  const paSetFilesOpen = useDesktopStore((s) => s.paSetFilesOpen);
  const paLoadRemoteFiles = useDesktopStore((s) => s.paLoadRemoteFiles);
  const paOpenRemoteFile = useDesktopStore((s) => s.paOpenRemoteFile);

  const key = makePaDiffKey(nodeId, cwd);
  const filesState = paFilesByKey[key] ?? null;
  const nodes = useMemo(() => filesState?.nodes ?? [], [filesState?.nodes]);
  const selectedPath = filesState?.selectedPath ?? null;
  const targetLine = filesState?.targetLine ?? null;
  const activeFile = selectedPath ? filesState?.filesByPath[selectedPath] ?? null : null;

  const [treeFilter, setTreeFilter] = useState("");
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [mobileView, setMobileView] = useState<"tree" | "preview">(() =>
    selectedPath ? "preview" : "tree"
  );
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const [asyncHighlight, setAsyncHighlight] = useState<{ key: string; html: string } | null>(null);
  const codeScrollRef = useRef<HTMLDivElement>(null);

  const filteredNodes = useMemo(() => filterTreeNodes(nodes, treeFilter), [nodes, treeFilter]);
  const dualModeKind = useMemo(() => detectDualModePreviewKind(selectedPath), [selectedPath]);
  const isMedia = Boolean(activeFile?.mediaKind);
  const showRichPreview = Boolean(
    activeFile && (isMedia || (dualModeKind !== null && viewMode === "preview"))
  );

  // 选定新文件时自动切至移动端预览与默认视图模式
  useEffect(() => {
    if (selectedPath) {
      setMobileView("preview");
      setViewMode(dualModeKind ? "preview" : "source");
    }
  }, [selectedPath, dualModeKind]);

  const codeThemeOverride = theme === "dark" ? darkCodeTheme : lightCodeTheme;
  const inferredLang = useMemo(
    () => (selectedPath ? inferLanguageFromPath(selectedPath) : undefined),
    [selectedPath]
  );
  const sourceText = activeFile && !activeFile.binary ? activeFile.content ?? "" : "";
  const highlightKey = `${selectedPath ?? ""}:${theme}:${codeThemeOverride}:${sourceText.length}`;

  const syncHighlighted = useMemo(() => {
    if (!sourceText || showRichPreview || isMedia || activeFile?.binary) return null;
    if (sourceText.length > 150_000) return null;
    return highlightCodeToHtmlSync(sourceText, inferredLang, theme, codeThemeOverride);
  }, [sourceText, showRichPreview, isMedia, activeFile?.binary, inferredLang, theme, codeThemeOverride]);

  useEffect(() => {
    if (syncHighlighted !== null || !sourceText || showRichPreview || isMedia || activeFile?.binary) {
      return;
    }
    if (sourceText.length > 150_000) return;
    let cancelled = false;
    void highlightCodeToHtml(sourceText, inferredLang, theme, codeThemeOverride).then((html) => {
      if (!cancelled) {
        setAsyncHighlight({ key: highlightKey, html });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    syncHighlighted,
    sourceText,
    showRichPreview,
    isMedia,
    activeFile?.binary,
    inferredLang,
    theme,
    codeThemeOverride,
    highlightKey
  ]);

  const resolvedHtml =
    syncHighlighted ?? (asyncHighlight?.key === highlightKey ? asyncHighlight.html : null);
  const lineCount = useMemo(
    () => (sourceText ? sourceText.split(/\r?\n/).length : 0),
    [sourceText]
  );

  // 支持从聊天引用 pill 携带行号跳入并滚动定位到目标行
  useEffect(() => {
    if (!targetLine || showRichPreview || !codeScrollRef.current) return;
    const topPx = Math.max(0, (targetLine - 4) * 19.2);
    codeScrollRef.current.scrollTop = topPx;
  }, [targetLine, selectedPath, showRichPreview, resolvedHtml]);

  const handleSelectFile = (relPath: string) => {
    setMobileView("preview");
    void paOpenRemoteFile(nodeId, relPath, { cwd });
  };

  const handleExpandDir = (dirRelPath: string) => {
    if (!isOnline) return;
    void paLoadRemoteFiles(nodeId, cwd, dirRelPath);
  };

  const handleCopy = async () => {
    const payload = sourceText || selectedPath || "";
    if (!payload || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // catch-ok: 无剪贴板权限时忽略复制异常
    }
  };

  return (
    <aside
      data-testid="remote-files-drawer"
      className={
        webMode
          ? "fixed inset-0 z-40 flex h-full w-full flex-col overflow-hidden bg-[var(--bg-sidebar)] pb-[env(safe-area-inset-bottom)] md:static md:w-[500px] md:shrink-0 md:border-l md:border-[var(--border-subtle)] md:pb-0 xl:w-[580px]"
          : "flex h-full w-[500px] shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-sidebar)] xl:w-[580px]"
      }
    >
      {/* 抽屉顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/80 px-2.5 py-2 sm:gap-2 sm:px-3">
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          {webMode && mobileView === "preview" && (
            <button
              type="button"
              data-testid="remote-files-mobile-back-btn"
              aria-label={selectByLocale(locale, "返回文件列表", "Back to file tree")}
              onClick={() => setMobileView("tree")}
              className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] md:hidden"
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
              <span>{selectByLocale(locale, "列表", "Files")}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="remote-files-toggle-tree-btn"
            aria-label={selectByLocale(
              locale,
              treeCollapsed ? "展开文件树" : "收起文件树",
              treeCollapsed ? "Show file tree" : "Hide file tree"
            )}
            onClick={() => setTreeCollapsed((v) => !v)}
            className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] md:inline-flex"
          >
            {treeCollapsed ? (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftClose className="h-3.5 w-3.5" />
            )}
          </button>
          <FolderTree
            className={`h-4 w-4 shrink-0 text-[var(--accent-primary)] ${
              webMode && mobileView === "preview" ? "hidden sm:block" : ""
            }`}
          />
          <div className="min-w-0">
            <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
              {selectedPath || selectByLocale(locale, "远程文件预览", "Remote Files")}
            </div>
            {activeFile && (
              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                {formatByteSize(activeFile.bytes)}
                {!activeFile.binary ? ` · ${activeFile.lines} ${selectByLocale(locale, "行", "lines")}` : ""}
                {activeFile.truncated ? ` · ${selectByLocale(locale, "已截断", "truncated")}` : ""}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {dualModeKind && activeFile && !activeFile.binary && (
            <div
              role="group"
              aria-label={selectByLocale(locale, "切换预览与源码", "Toggle preview and source")}
              className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
            >
              <button
                type="button"
                data-testid="remote-files-mode-preview"
                aria-pressed={viewMode === "preview"}
                onClick={() => setViewMode("preview")}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium sm:px-2 ${
                  viewMode === "preview"
                    ? "bg-[var(--bg-active)] text-[var(--text-strong)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Eye className="hidden h-3 w-3 sm:block" />
                <span>{selectByLocale(locale, "预览", "Preview")}</span>
              </button>
              <button
                type="button"
                data-testid="remote-files-mode-source"
                aria-pressed={viewMode === "source"}
                onClick={() => setViewMode("source")}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium sm:px-2 ${
                  viewMode === "source"
                    ? "bg-[var(--bg-active)] text-[var(--text-strong)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Code2 className="hidden h-3 w-3 sm:block" />
                <span>{selectByLocale(locale, "源码", "Source")}</span>
              </button>
            </div>
          )}

          {selectedPath && (
            <button
              type="button"
              data-testid="remote-files-copy-btn"
              aria-label={selectByLocale(locale, "复制内容或路径", "Copy content or path")}
              title={selectByLocale(locale, "复制", "Copy")}
              onClick={() => void handleCopy()}
              className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          <button
            type="button"
            data-testid="remote-files-refresh-btn"
            aria-label={selectByLocale(locale, "刷新文件树与当前预览", "Refresh files")}
            disabled={!isOnline || Boolean(filesState?.loading || filesState?.loadingFile)}
            onClick={() => {
              void paLoadRemoteFiles(nodeId, cwd);
              if (selectedPath) {
                void paOpenRemoteFile(nodeId, selectedPath, { cwd });
              }
            }}
            className={`${
              webMode && mobileView === "preview" ? "hidden sm:flex" : "flex"
            } h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45`}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                filesState?.loading || filesState?.loadingFile ? "animate-spin" : ""
              }`}
            />
          </button>

          <button
            type="button"
            data-testid="remote-files-close-btn"
            aria-label={selectByLocale(locale, "关闭文件预览", "Close remote files")}
            onClick={() => paSetFilesOpen(false)}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 主体：桌面端分栏（左树右预览），移动端全屏切换（树 / 预览） */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧文件树面板 */}
        <div
          data-testid="remote-files-tree-pane"
          className={`${
            webMode
              ? mobileView === "tree"
                ? "flex w-full"
                : "hidden"
              : "flex"
          } ${
            treeCollapsed ? "md:hidden" : "md:flex md:w-44 md:shrink-0 md:border-r md:border-[var(--border-subtle)]"
          } min-h-0 flex-col overflow-hidden bg-[var(--bg-sidebar)]`}
        >
          <div className="shrink-0 border-b border-[var(--border-subtle)] p-2">
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                type="search"
                data-testid="remote-files-search-input"
                value={treeFilter}
                onChange={(e) => setTreeFilter(e.target.value)}
                placeholder={selectByLocale(locale, "过滤文件…", "Filter files…")}
                className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pl-8 pr-2 text-[16px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none sm:h-7 sm:text-[12px]"
              />
            </div>
          </div>

          {filesState?.error && (
            <div className="border-b border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-danger)]">
              {filesState.error}
            </div>
          )}

          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
            {filesState?.loading && nodes.length === 0 ? (
              <div className="flex items-center justify-center gap-1.5 py-8 text-[12px] text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{selectByLocale(locale, "正在扫描工作区…", "Loading files…")}</span>
              </div>
            ) : filteredNodes.length === 0 ? (
              <div className="px-2 py-8 text-center text-[11.5px] text-[var(--text-muted)]">
                {selectByLocale(locale, "暂无匹配文件", "No matching files")}
              </div>
            ) : (
              filteredNodes.map((node) => (
                <RemoteTreeNodeItem
                  key={node.relPath}
                  node={node}
                  depth={0}
                  selectedPath={selectedPath}
                  forceExpand={Boolean(treeFilter.trim())}
                  onSelectFile={handleSelectFile}
                  onExpandDir={handleExpandDir}
                />
              ))
            )}
          </div>
        </div>

        {/* 右侧文件内容预览区 */}
        <div
          data-testid="remote-files-preview-pane"
          className={`${
            webMode
              ? mobileView === "preview"
                ? "flex w-full flex-col"
                : "hidden md:flex md:flex-1 md:flex-col"
              : "flex flex-1 flex-col"
          } min-h-0 min-w-0 overflow-hidden bg-[var(--bg-canvas)]`}
        >
          {!selectedPath ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[12px] text-[var(--text-muted)]">
              <FolderTree className="h-7 w-7 text-[var(--text-muted)]/60" />
              <p>
                {selectByLocale(
                  locale,
                  "从左侧文件树选择文件，或直接点击对话中的文件链接在此预览（支持代码高亮、Markdown、SVG、CSV、图片与 PDF）。",
                  "Pick a file from the tree or click any file pill in chat to preview code, Markdown, SVG, CSV, images, or PDFs."
                )}
              </p>
            </div>
          ) : filesState?.loadingFile && !activeFile ? (
            <div className="flex flex-1 items-center justify-center gap-2 p-6 text-[12.5px] text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{selectByLocale(locale, "正在读取远程文件…", "Reading remote file…")}</span>
            </div>
          ) : filesState?.fileError && !activeFile ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <div className="max-w-sm rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-4 py-3 text-[12px] text-[var(--status-danger)]">
                {filesState.fileError}
              </div>
            </div>
          ) : showRichPreview && activeFile ? (
            <FileRichPreview
              previewFile={activeFile}
              relPath={selectedPath}
              dualModeKind={dualModeKind}
            />
          ) : activeFile?.binary ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
              <FileWarning className="h-7 w-7 text-[var(--text-muted)]" />
              <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                {selectByLocale(locale, "二进制文件暂不支持文本预览", "Binary file cannot be displayed as text")}
              </div>
              <div className="font-mono text-[11px] text-[var(--text-muted)]">
                {selectedPath} ({formatByteSize(activeFile.bytes)})
              </div>
            </div>
          ) : (
            <div ref={codeScrollRef} className="min-h-0 flex-1 overflow-auto bg-[var(--bg-canvas)]">
              <div className="flex min-w-max py-3">
                <div
                  aria-hidden="true"
                  className="sticky left-0 z-10 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-canvas)]/95 pr-2.5 pl-3 text-right font-mono text-[12px] leading-[1.6] text-[var(--text-muted)]"
                >
                  {Array.from({ length: lineCount }, (_, idx) => {
                    const lineNo = idx + 1;
                    const highlightedLine = targetLine === lineNo;
                    return (
                      <div
                        key={lineNo}
                        className={
                          highlightedLine
                            ? "rounded-sm bg-[var(--accent-soft)] px-1 font-semibold text-[var(--accent-primary)]"
                            : ""
                        }
                      >
                        {lineNo}
                      </div>
                    );
                  })}
                </div>

                {resolvedHtml ? (
                  <div
                    data-testid="remote-files-code-shiki"
                    className="min-w-0 flex-1 px-3 [&_code]:font-mono [&_code]:text-[12px] [&_code]:leading-[1.6] [&_pre]:!m-0 [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:font-mono [&_pre]:text-[12px] [&_pre]:leading-[1.6]"
                    dangerouslySetInnerHTML={{ __html: resolvedHtml }}
                  />
                ) : (
                  <pre className="min-w-0 flex-1 px-3 font-mono text-[12px] leading-[1.6] text-[var(--text-primary)]">
                    {sourceText}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
