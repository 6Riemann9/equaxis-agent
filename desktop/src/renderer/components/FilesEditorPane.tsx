import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AtSign,
  Check,
  ChevronsDownUp,
  ListTree,
  MoreHorizontal,
  RefreshCw,
  Save,
  Search
} from "lucide-react";
import type { FileTreeNode } from "@shared/protocol";
import { isHtmlFilePath } from "../lib/chat-file-links";
import { translate } from "../lib/i18n";
import {
  ensureHighlighterReady,
  highlightCodeToHtmlSync,
  inferLanguageFromPath
} from "../lib/shiki";
import { useDesktopStore } from "../store/useDesktopStore";
import {
  NerdChevronIcon,
  NerdFileIcon,
  NerdFolderIcon,
  NerdPreviewGlobeIcon
} from "./NerdIcons";

const MAX_HIGHLIGHT_CHARS = 150_000;

type FileTreePosition = "auto" | "left" | "right";

function filterTreeNodes(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const result: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      if (node.name.toLowerCase().includes(q) || node.relPath.toLowerCase().includes(q)) {
        result.push(node);
      }
    } else {
      const children = node.children ? filterTreeNodes(node.children, q) : [];
      if (children.length > 0 || node.name.toLowerCase().includes(q)) {
        result.push({ ...node, children });
      }
    }
  }
  return result;
}

const TreeItem: React.FC<{
  node: FileTreeNode;
  depth: number;
  selectedPath: string | null;
  editorDirty: Record<string, boolean>;
  forceExpand: boolean;
  collapseEpoch: number;
  onSelectFile: (relPath: string) => void;
}> = ({
  node,
  depth,
  selectedPath,
  editorDirty,
  forceExpand,
  collapseEpoch,
  onSelectFile
}) => {
  const [open, setOpen] = useState(depth < 1);
  const prevEpochRef = useRef(collapseEpoch);

  useEffect(() => {
    if (collapseEpoch !== prevEpochRef.current) {
      prevEpochRef.current = collapseEpoch;
      setOpen(false);
    }
  }, [collapseEpoch]);

  const isDir = node.kind === "dir";
  const isSelected = !isDir && selectedPath === node.relPath;
  const isDirty = !isDir && Boolean(editorDirty[node.relPath]);
  const isOpen = forceExpand || open;

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          if (isDir) {
            setOpen((v) => !v);
          } else {
            onSelectFile(node.relPath);
          }
        }}
        style={{ paddingLeft: `${8 + depth * 12}px` }}
        className={`flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[11.5px] transition-colors ${
          isSelected
            ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        {isDir ? (
          <>
            <NerdChevronIcon
              direction={isOpen ? "down" : "right"}
              className="h-3 w-3 text-[var(--text-muted)]"
            />
            <NerdFolderIcon open={isOpen} name={node.name} className="h-3.5 w-3.5" />
          </>
        ) : (
          <>
            <span className="w-3 shrink-0" />
            <NerdFileIcon fileName={node.name} className="h-3.5 w-3.5" />
          </>
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{node.name}</span>
        {isDirty && (
          <span
            title="Unsaved changes"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]"
          />
        )}
      </button>

      {isDir && isOpen && node.children && node.children.length > 0 && (
        <div>
          {node.children.map((child) => (
            <TreeItem
              key={child.relPath}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              editorDirty={editorDirty}
              forceExpand={forceExpand}
              collapseEpoch={collapseEpoch}
              onSelectFile={onSelectFile}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export const FilesEditorPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const theme = useDesktopStore((s) => s.theme);
  const darkCodeTheme = useDesktopStore((s) => s.settings.code.darkCodeTheme);
  const lightCodeTheme = useDesktopStore((s) => s.settings.code.lightCodeTheme);
  const fileTree = useDesktopStore((s) => s.fileTree);
  const treeLoading = useDesktopStore((s) => s.treeLoading);
  const activeEditorPath = useDesktopStore((s) => s.activeEditorPath);
  const previewFile = useDesktopStore((s) => s.previewFile);
  const previewFileLoading = useDesktopStore((s) => s.previewFileLoading);
  const editorDrafts = useDesktopStore((s) => s.editorDrafts);
  const editorDirty = useDesktopStore((s) => s.editorDirty);
  const editorSaving = useDesktopStore((s) => s.editorSaving);

  const refreshFileTree = useDesktopStore((s) => s.refreshFileTree);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const setEditorDraft = useDesktopStore((s) => s.setEditorDraft);
  const saveFileEditor = useDesktopStore((s) => s.saveFileEditor);
  const appendToComposer = useDesktopStore((s) => s.appendToComposer);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const isZh = locale === "zh";
  const [treeFilter, setTreeFilter] = useState("");
  const [showFileTree, setShowFileTree] = useState(true);
  const [fileTreePos, setFileTreePos] = useState<FileTreePosition>("auto");
  const [wordWrap, setWordWrap] = useState(false);
  const [autoSave, setAutoSave] = useState(false);
  const [tabSize, setTabSize] = useState<2 | 4>(2);
  const [collapseEpoch, setCollapseEpoch] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [highlighterEpoch, setHighlighterEpoch] = useState(0);

  const menuRef = useRef<HTMLDivElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const justSavedTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (justSavedTimerRef.current !== null) {
      window.clearTimeout(justSavedTimerRef.current);
    }
  }, []);

  const filteredTree = useMemo(
    () => filterTreeNodes(fileTree, treeFilter),
    [fileTree, treeFilter]
  );

  const currentRelPath = activeEditorPath;
  const currentDraft =
    currentRelPath && typeof editorDrafts[currentRelPath] === "string"
      ? editorDrafts[currentRelPath]
      : previewFile && previewFile.relPath === currentRelPath
        ? previewFile.content
        : "";

  const isDirty = Boolean(currentRelPath && editorDirty[currentRelPath]);
  const isBinary = Boolean(previewFile && previewFile.relPath === currentRelPath && previewFile.binary);
  const isTruncated = Boolean(
    previewFile && previewFile.relPath === currentRelPath && previewFile.truncated
  );
  const lineCount = useMemo(
    () => (currentDraft ? currentDraft.split("\n").length : 1),
    [currentDraft]
  );
  const draftSizeKb = useMemo(
    () => (new TextEncoder().encode(currentDraft).length / 1024).toFixed(1),
    [currentDraft]
  );

  const selectedCodeTheme = theme === "dark" ? darkCodeTheme : lightCodeTheme;
  const currentLang = currentRelPath ? inferLanguageFromPath(currentRelPath) : undefined;
  const isCurrentHtml = Boolean(currentRelPath && isHtmlFilePath(currentRelPath));

  useEffect(() => {
    if (!currentLang || isBinary) return;
    let cancelled = false;
    void ensureHighlighterReady(currentLang, theme, selectedCodeTheme).then((ready) => {
      if (!cancelled && ready) {
        setHighlighterEpoch((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentLang, isBinary, theme, selectedCodeTheme]);

  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.scrollTop = 0;
      editorRef.current.scrollLeft = 0;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = 0;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = 0;
      highlightRef.current.scrollLeft = 0;
    }
  }, [currentRelPath]);

  const highlightedHtml = useMemo(() => {
    void highlighterEpoch;
    if (!currentRelPath || isBinary || !currentDraft || currentDraft.length > MAX_HIGHLIGHT_CHARS) {
      return null;
    }
    const renderCode = currentDraft.endsWith("\n") ? `${currentDraft} ` : currentDraft;
    return highlightCodeToHtmlSync(renderCode, currentLang, theme, selectedCodeTheme);
  }, [currentRelPath, isBinary, currentDraft, currentLang, theme, selectedCodeTheme, highlighterEpoch]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  // 自动保存防抖（开启 Auto save 时生效）
  useEffect(() => {
    if (!autoSave || !currentRelPath || !isDirty || isBinary || isTruncated || editorSaving) {
      return;
    }
    const timer = window.setTimeout(() => {
      void saveFileEditor(currentRelPath).then((ok) => {
        if (ok) {
          setJustSaved(true);
          if (justSavedTimerRef.current !== null) {
            window.clearTimeout(justSavedTimerRef.current);
          }
          justSavedTimerRef.current = window.setTimeout(() => setJustSaved(false), 1200);
        }
      });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [autoSave, currentDraft, currentRelPath, editorSaving, isBinary, isDirty, isTruncated, saveFileEditor]);

  const handleSave = async () => {
    if (!currentRelPath || isBinary || isTruncated || editorSaving) return;
    const ok = await saveFileEditor(currentRelPath);
    if (ok) {
      setJustSaved(true);
      if (justSavedTimerRef.current !== null) {
        window.clearTimeout(justSavedTimerRef.current);
      }
      justSavedTimerRef.current = window.setTimeout(() => setJustSaved(false), 1400);
    }
  };

  const handlePreviewHtml = async () => {
    if (!currentRelPath || !isCurrentHtml) return;
    if (isDirty && !isBinary && !isTruncated && !editorSaving) {
      await saveFileEditor(currentRelPath);
    }
    await openPreviewTarget(currentRelPath).catch(() => undefined);
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave();
      return;
    }

    if (e.key === "Tab" && currentRelPath && !isBinary && !isTruncated) {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const indent = " ".repeat(tabSize);
      const next = `${currentDraft.slice(0, start)}${indent}${currentDraft.slice(end)}`;
      setEditorDraft(currentRelPath, next);
      window.requestAnimationFrame(() => {
        if (editorRef.current) {
          editorRef.current.selectionStart = start + tabSize;
          editorRef.current.selectionEnd = start + tabSize;
        }
      });
    }
  };

  const cycleTreePos = () => {
    setFileTreePos((prev) => (prev === "auto" ? "left" : prev === "left" ? "right" : "auto"));
  };

  const treeNode = showFileTree ? (
    <div
      className={`flex w-44 shrink-0 flex-col bg-[var(--bg-sidebar)] ${
        fileTreePos === "right"
          ? "border-l border-[var(--border-subtle)]"
          : "border-r border-[var(--border-subtle)]"
      }`}
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-2.5 py-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {translate(locale, "filesTitle")}
        </span>
        <button
          type="button"
          onClick={() => void refreshFileTree()}
          aria-label={translate(locale, "refreshTree")}
          title={translate(locale, "refreshTree")}
          className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <RefreshCw className={`h-3 w-3 ${treeLoading ? "animate-spin" : ""}`} />
        </button>
      </div>

      <div className="border-b border-[var(--border-subtle)] px-2 py-1.5">
        <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1">
          <Search className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          <input
            value={treeFilter}
            onChange={(e) => setTreeFilter(e.target.value)}
            placeholder={isZh ? "筛选文件..." : "Filter files..."}
            className="min-w-0 flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {filteredTree.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-[var(--text-muted)]">
            {translate(locale, "emptyTree")}
          </div>
        ) : (
          filteredTree.map((node) => (
            <TreeItem
              key={node.relPath}
              node={node}
              depth={0}
              selectedPath={currentRelPath}
              editorDirty={editorDirty}
              forceExpand={Boolean(treeFilter.trim())}
              collapseEpoch={collapseEpoch}
              onSelectFile={(relPath) => void openFileEditor(relPath)}
            />
          ))
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Slim Top Toolbar with Collapse, Tree Toggle & ... Options */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          {currentRelPath ? (
            <>
              <NerdFileIcon fileName={currentRelPath} className="h-3.5 w-3.5" />
              <span className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                {currentRelPath}
              </span>
              {isDirty && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
                  {autoSave ? (isZh ? "自动保存中" : "Auto-saving") : isZh ? "未保存" : "Unsaved"}
                </span>
              )}
              <span className="hidden tabular-nums font-mono text-[10px] text-[var(--text-muted)] md:inline">
                {inferLanguageFromPath(currentRelPath)} · {lineCount}{" "}
                {translate(locale, "fileLines")} · {draftSizeKb} KB
              </span>
            </>
          ) : (
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              {isZh ? "工作区文件" : "Workspace files"}
            </span>
          )}
        </div>

        <div ref={menuRef} className="relative flex shrink-0 items-center gap-1">
          {currentRelPath && (
            <>
              <button
                type="button"
                onClick={() => appendToComposer(`@${currentRelPath} `)}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
              >
                <AtSign className="h-3 w-3 text-[var(--accent-primary)]" />
                <span>{translate(locale, "fileInsertRef")}</span>
              </button>

              {isCurrentHtml && (
                <button
                  type="button"
                  data-testid="files-preview-html-btn"
                  onClick={() => void handlePreviewHtml()}
                  title={isZh ? "在 Preview 中预览此 HTML 页面" : "Preview this HTML file"}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
                >
                  <NerdPreviewGlobeIcon className="h-3 w-3" />
                  <span>{isZh ? "预览" : "Preview"}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={!isDirty || editorSaving || isBinary || isTruncated}
                title="Ctrl+S"
                className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 text-[10.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {justSaved ? (
                  <>
                    <Check className="h-3 w-3" />
                    <span>{isZh ? "已保存" : "Saved"}</span>
                  </>
                ) : (
                  <>
                    <Save className="h-3 w-3" />
                    <span>{editorSaving ? (isZh ? "保存中" : "Saving") : isZh ? "保存" : "Save"}</span>
                  </>
                )}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setCollapseEpoch((c) => c + 1)}
            aria-label={translate(locale, "a11y.collapseAllFolders")}
            title={translate(locale, "a11y.collapseAllFolders")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronsDownUp className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setShowFileTree((v) => !v)}
            aria-label={translate(locale, "a11y.showFileTree")}
            title={translate(locale, "a11y.showFileTree")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              showFileTree
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-testid="files-more-menu-btn"
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={translate(locale, "a11y.moreEditorOptions")}
            title={translate(locale, "a11y.moreEditorOptions")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              menuOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {menuOpen && (
            <div
              role="menu"
              aria-label={isZh ? "Files 选项" : "Files options"}
              className="absolute right-0 top-full z-50 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
              style={{ boxShadow: "var(--shadow-popover)" }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setCommandPaletteOpen(true);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "跳转到文件或搜索" : "Go to file or search"}</span>
                <kbd className="font-mono text-[10.5px] text-[var(--text-muted)]">Ctrl+K</kbd>
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showFileTree}
                onClick={() => setShowFileTree((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "显示文件树" : "Show file tree"}</span>
                {showFileTree && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={cycleTreePos}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "文件树位置" : "File tree position"}</span>
                <span className="font-mono text-[11px] capitalize text-[var(--text-muted)]">
                  {fileTreePos === "auto"
                    ? isZh
                      ? "自动"
                      : "Automatic"
                    : fileTreePos === "left"
                      ? isZh
                        ? "左侧"
                        : "Left"
                      : isZh
                        ? "右侧"
                        : "Right"}
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setCollapseEpoch((c) => c + 1);
                  setMenuOpen(false);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "折叠全部文件夹" : "Collapse all folders"}</span>
                <ChevronsDownUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={wordWrap}
                onClick={() => setWordWrap((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "自动换行" : "Word wrap"}</span>
                {wordWrap && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={autoSave}
                onClick={() => setAutoSave((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "自动保存" : "Auto save"}</span>
                {autoSave && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => setTabSize((s) => (s === 2 ? 4 : 2))}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "缩进宽度" : "Tab size"}</span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {tabSize} {isZh ? "空格" : "spaces"}
                </span>
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  openSettingsAt("code");
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "更多代码设置" : "More settings"}</span>
                <NerdChevronIcon direction="right" className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main Split Body */}
      <div
        className={`flex min-h-0 flex-1 overflow-hidden ${
          fileTreePos === "right" ? "flex-row-reverse" : "flex-row"
        }`}
      >
        {treeNode}

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {!currentRelPath ? (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center">
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--bg-surface)] text-[var(--text-muted)]">
                <NerdFolderIcon open className="h-5 w-5" />
              </div>
              <div className="text-[13px] font-medium text-[var(--text-primary)]">
                {isZh ? "打开的文件将显示在这里" : "Open files appear here"}
              </div>
              <p className="mt-1 max-w-xs text-[12px] leading-relaxed text-[var(--text-muted)]">
                {isZh
                  ? "从文件树中选择文件，或直接点击对话消息中的文件路径。"
                  : "Pick a file in the tree, or click a file path in the conversation."}
              </p>
            </div>
          ) : previewFileLoading ? (
            <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-muted)]">
              Loading...
            </div>
          ) : isBinary ? (
            <div className="p-4">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-[12px] text-[var(--text-muted)]">
                {translate(locale, "fileBinary")}
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {isTruncated && (
                <div className="flex items-center gap-2 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {translate(locale, "fileTruncated")} —{" "}
                    {isZh
                      ? "已锁定为只读以防覆盖截断内容"
                      : "Locked to read-only to prevent truncating file on disk"}
                  </span>
                </div>
              )}

              <div className="flex min-h-0 flex-1 overflow-hidden bg-[var(--bg-input)]">
                {/* Line Numbers Gutter */}
                <div
                  ref={gutterRef}
                  aria-hidden="true"
                  className="equaxis-editor-code tabular-nums w-12 shrink-0 select-none overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-chrome)]/40 py-3 pr-2 text-right text-[var(--text-muted)]"
                >
                  {Array.from({ length: lineCount }, (_, idx) => (
                    <div key={idx}>{idx + 1}</div>
                  ))}
                </div>

                {/* Synchronized Shiki Highlight Layer + Transparent Editable Textarea */}
                <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
                  {highlightedHtml && (
                    <div
                      ref={highlightRef}
                      aria-hidden="true"
                      style={{ tabSize }}
                      className={`equaxis-editor-code equaxis-editor-highlight pointer-events-none absolute inset-0 ${
                        wordWrap
                          ? "equaxis-editor-wrap overflow-y-scroll overflow-x-hidden whitespace-pre-wrap break-words"
                          : "overflow-hidden whitespace-pre"
                      }`}
                      dangerouslySetInnerHTML={{ __html: highlightedHtml }}
                    />
                  )}

                  <textarea
                    ref={editorRef}
                    value={currentDraft}
                    readOnly={isTruncated}
                    spellCheck={false}
                    wrap={wordWrap ? "soft" : "off"}
                    onChange={(e) => {
                      if (!isTruncated) {
                        setEditorDraft(currentRelPath, e.target.value);
                      }
                    }}
                    onScroll={(e) => {
                      const target = e.currentTarget;
                      if (gutterRef.current) {
                        gutterRef.current.scrollTop = target.scrollTop;
                      }
                      if (highlightRef.current) {
                        highlightRef.current.scrollTop = target.scrollTop;
                        highlightRef.current.scrollLeft = target.scrollLeft;
                      }
                    }}
                    onKeyDown={handleEditorKeyDown}
                    style={{ tabSize }}
                    className={`equaxis-editor-code relative z-10 h-full w-full resize-none bg-transparent px-3.5 py-3 outline-none ${
                      highlightedHtml ? "equaxis-editor-textarea-hl" : "text-[var(--text-primary)]"
                    } ${
                      wordWrap
                        ? "overflow-y-scroll overflow-x-hidden whitespace-pre-wrap break-words"
                        : "overflow-auto whitespace-pre"
                    }`}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
