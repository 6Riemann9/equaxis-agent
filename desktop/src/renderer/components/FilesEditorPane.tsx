import React, { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  RefreshCw,
  Save,
  Search
} from "lucide-react";
import type { FileTreeNode } from "@shared/protocol";
import { translate } from "../lib/i18n";
import { inferLanguageFromPath } from "../lib/shiki";
import { useDesktopStore } from "../store/useDesktopStore";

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
  onSelectFile: (relPath: string) => void;
}> = ({ node, depth, selectedPath, editorDirty, forceExpand, onSelectFile }) => {
  const [open, setOpen] = useState(depth < 1);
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
            {isOpen ? (
              <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
            )}
            {isOpen ? (
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            ) : (
              <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]/80" />
            )}
          </>
        ) : (
          <>
            <span className="w-3 shrink-0" />
            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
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
  const setEditorDraft = useDesktopStore((s) => s.setEditorDraft);
  const saveFileEditor = useDesktopStore((s) => s.saveFileEditor);
  const appendToComposer = useDesktopStore((s) => s.appendToComposer);

  const [treeFilter, setTreeFilter] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const gutterRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);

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

  const handleSave = async () => {
    if (!currentRelPath || isBinary || isTruncated || editorSaving) return;
    const ok = await saveFileEditor(currentRelPath);
    if (ok) {
      setJustSaved(true);
      window.setTimeout(() => setJustSaved(false), 1400);
    }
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
      const next = `${currentDraft.slice(0, start)}  ${currentDraft.slice(end)}`;
      setEditorDraft(currentRelPath, next);
      window.requestAnimationFrame(() => {
        if (editorRef.current) {
          editorRef.current.selectionStart = start + 2;
          editorRef.current.selectionEnd = start + 2;
        }
      });
    }
  };

  return (
    <div className="flex h-full overflow-hidden bg-[var(--bg-canvas)]">
      {/* Left Narrow Rust File Tree */}
      <div className="flex w-44 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-2.5 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            {translate(locale, "filesTitle")}
          </span>
          <button
            type="button"
            onClick={() => void refreshFileTree()}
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
              placeholder={locale === "zh" ? "筛选文件..." : "Filter files..."}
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
                onSelectFile={(relPath) => void openFileEditor(relPath)}
              />
            ))
          )}
        </div>
      </div>

      {/* Right Editable Code Editor */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {!currentRelPath ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <FileCode2 className="mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
            <p className="max-w-xs text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {translate(locale, "filePreviewEmpty")}
            </p>
          </div>
        ) : (
          <>
            {/* Editor Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                    {currentRelPath}
                  </span>
                  {isDirty && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                      <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
                      {locale === "zh" ? "未保存" : "Unsaved"}
                    </span>
                  )}
                </div>
                <div className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                  {inferLanguageFromPath(currentRelPath)} · {lineCount}{" "}
                  {translate(locale, "fileLines")} ·{" "}
                  {(new Blob([currentDraft]).size / 1024).toFixed(1)} KB
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => appendToComposer(`@${currentRelPath} `)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
                >
                  <AtSign className="h-3 w-3 text-[var(--accent-primary)]" />
                  <span>{translate(locale, "fileInsertRef")}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={!isDirty || editorSaving || isBinary || isTruncated}
                  title="Ctrl+S"
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {justSaved ? (
                    <>
                      <Check className="h-3 w-3" />
                      <span>{locale === "zh" ? "已保存" : "Saved"}</span>
                    </>
                  ) : (
                    <>
                      <Save className="h-3 w-3" />
                      <span>
                        {editorSaving
                          ? locale === "zh"
                            ? "保存中..."
                            : "Saving..."
                          : locale === "zh"
                            ? "保存 (Ctrl+S)"
                            : "Save"}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Editor Body */}
            {previewFileLoading ? (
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
                      {locale === "zh"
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
                    className="tabular-nums w-12 shrink-0 select-none overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-chrome)]/40 py-3 pr-2 text-right font-mono text-[11.5px] leading-[1.6] text-[var(--text-muted)]"
                  >
                    {Array.from({ length: lineCount }, (_, idx) => (
                      <div key={idx}>{idx + 1}</div>
                    ))}
                  </div>

                  {/* Editable Textarea */}
                  <textarea
                    ref={editorRef}
                    value={currentDraft}
                    readOnly={isTruncated}
                    spellCheck={false}
                    onChange={(e) => {
                      if (!isTruncated) {
                        setEditorDraft(currentRelPath, e.target.value);
                      }
                    }}
                    onScroll={(e) => {
                      if (gutterRef.current) {
                        gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                      }
                    }}
                    onKeyDown={handleEditorKeyDown}
                    className="min-h-0 flex-1 resize-none bg-transparent px-3.5 py-3 font-mono text-[12px] leading-[1.6] text-[var(--text-primary)] outline-none"
                  />
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
