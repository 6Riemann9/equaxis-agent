import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Eye, RefreshCw } from "lucide-react";
import { EqIcon } from "../EquaxisIcons";
import type { FileTreeNode } from "@shared/protocol";
import { type Locale, useT } from "../../lib/i18n";
import { NerdChevronIcon, NerdFileIcon, NerdFolderIcon } from "../NerdIcons";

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
  unsavedLabel: string;
  onSelectFile: (relPath: string) => void;
  onExpandDir?: (relPath: string) => void;
}> = ({
  node,
  depth,
  selectedPath,
  editorDirty,
  forceExpand,
  collapseEpoch,
  unsavedLabel,
  onSelectFile,
  onExpandDir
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
            const nextOpen = !open;
            setOpen(nextOpen);
            if (nextOpen && node.children === undefined && onExpandDir) {
              onExpandDir(node.relPath);
            }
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
            title={unsavedLabel}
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
              unsavedLabel={unsavedLabel}
              onSelectFile={onSelectFile}
              onExpandDir={onExpandDir}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export interface FilesTreeSidebarProps {
  locale: Locale;
  nodes: FileTreeNode[];
  treeFilter: string;
  onTreeFilterChange: (next: string) => void;
  fileTreePos: "auto" | "left" | "right";
  selectedPath: string | null;
  editorDirty: Record<string, boolean>;
  collapseEpoch: number;
  isLoading: boolean;
  isZenMode: boolean;
  effectiveShowAll: boolean;
  activeTreeRoot: string;
  treeRootBaseName: string;
  parentTreeDir: string | null;
  browseRoot: string | null;
  externalTreeTargetRoot: string | null;
  externalTreeBaseName: string;
  onGoUp: () => void;
  onToggleShowAll: () => void;
  onRefresh: () => void;
  onLocateExternal: () => void;
  onResetWorkspace: () => void;
  onSelectFile: (relPath: string) => void;
  onExpandDir: (relPath: string) => void;
}

/**
 * 右侧文件面板的文件树侧栏：支持过滤、上一级/跨工作区根目录切换、全量显示（Zen 默认开启）与懒展开。
 */
export const FilesTreeSidebar: React.FC<FilesTreeSidebarProps> = ({
  locale,
  nodes,
  treeFilter,
  onTreeFilterChange,
  fileTreePos,
  selectedPath,
  editorDirty,
  collapseEpoch,
  isLoading,
  isZenMode,
  effectiveShowAll,
  activeTreeRoot,
  treeRootBaseName,
  parentTreeDir,
  browseRoot,
  externalTreeTargetRoot,
  externalTreeBaseName,
  onGoUp,
  onToggleShowAll,
  onRefresh,
  onLocateExternal,
  onResetWorkspace,
  onSelectFile,
  onExpandDir
}) => {
  const t = useT(locale);
  const filteredNodes = useMemo(() => filterTreeNodes(nodes, treeFilter), [nodes, treeFilter]);
  const unsavedLabel = t("ccs.files.unsaved");

  return (
    <div
      className={`flex w-44 shrink-0 flex-col bg-[var(--bg-sidebar)] ${
        fileTreePos === "right"
          ? "border-l border-[var(--border-subtle)]"
          : "border-r border-[var(--border-subtle)]"
      }`}
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-2.5 py-2">
        <span className="truncate text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {t("filesTitle")}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {parentTreeDir && (isZenMode || Boolean(browseRoot)) && (
            <button
              type="button"
              data-testid="files-tree-up-btn"
              onClick={onGoUp}
              aria-label={t("ccs.files.treeParentDir")}
              title={t("ccs.files.treeParentDir")}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowUp className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            data-testid="files-tree-show-all-btn"
            onClick={onToggleShowAll}
            aria-label={t("ccs.files.treeShowAll")}
            title={t("ccs.files.treeShowAll")}
            className={`flex h-5 w-5 items-center justify-center rounded transition-colors ${
              effectiveShowAll
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Eye className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onRefresh}
            aria-label={t("refreshTree")}
            title={t("refreshTree")}
            className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3 w-3 ${isLoading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {(Boolean(browseRoot) || isZenMode || Boolean(externalTreeTargetRoot)) && (
        <div
          data-testid="files-tree-root-bar"
          className="flex flex-wrap items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-muted)]/60 px-2 py-1 text-[10px]"
        >
          <span
            title={isZenMode ? `${t("ccs.files.treeZenFullTip")} (${activeTreeRoot})` : activeTreeRoot}
            className="min-w-0 flex-1 truncate font-mono text-[var(--text-muted)]"
          >
            {treeRootBaseName || activeTreeRoot}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {externalTreeTargetRoot && (
              <button
                type="button"
                data-testid="files-tree-locate-external-btn"
                onClick={onLocateExternal}
                className="rounded border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20"
              >
                {t("ccs.files.treeLocateExternal", { name: externalTreeBaseName })}
              </button>
            )}
            {browseRoot && (
              <button
                type="button"
                data-testid="files-tree-reset-cwd-btn"
                onClick={onResetWorkspace}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                {t("ccs.files.treeBackWorkspace")}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="border-b border-[var(--border-subtle)] px-2 py-1.5">
        <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1">
          <EqIcon name="search" size={12} className="h-3 w-3 text-[var(--text-muted)]" />
          <input
            value={treeFilter}
            onChange={(e) => onTreeFilterChange(e.target.value)}
            placeholder={t("ccs.files.filterPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {filteredNodes.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-[var(--text-muted)]">
            {t("emptyTree")}
          </div>
        ) : (
          filteredNodes.map((node) => (
            <TreeItem
              key={node.relPath}
              node={node}
              depth={0}
              selectedPath={selectedPath}
              editorDirty={editorDirty}
              forceExpand={Boolean(treeFilter.trim())}
              collapseEpoch={collapseEpoch}
              unsavedLabel={unsavedLabel}
              onSelectFile={onSelectFile}
              onExpandDir={onExpandDir}
            />
          ))
        )}
      </div>
    </div>
  );
};
