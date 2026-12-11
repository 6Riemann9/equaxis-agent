import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  AtSign,
  Check,
  ChevronsDownUp,
  Code2,
  ExternalLink,
  Eye,
  FolderOpen,
  ListTree,
  MoreHorizontal,
  RefreshCw,
  Save,
  Search
} from "lucide-react";
import type { FileTreeNode } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { isHtmlFilePath, joinWorkspaceAbsPath } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { appendMentionAttachment } from "../lib/composer-attachments";
import { useT } from "../lib/i18n";
import { detectDualModePreviewKind, FileRichPreview } from "./files/FileRichPreview";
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
const FILES_EDITOR_PREFS_STORAGE_KEY = "equaxis.desktop.filesEditorPrefs.v1";

type FileTreePosition = "auto" | "left" | "right";

interface FilesEditorPrefs {
  showFileTree: boolean;
  fileTreePos: FileTreePosition;
  wordWrap: boolean;
  autoSave: boolean;
  tabSize: 2 | 4;
}

function readFilesEditorPrefs(): FilesEditorPrefs {
  const defaults: FilesEditorPrefs = {
    showFileTree: true,
    fileTreePos: "auto",
    wordWrap: false,
    autoSave: false,
    tabSize: 2
  };
  if (typeof localStorage === "undefined") return defaults;
  try {
    const raw = localStorage.getItem(FILES_EDITOR_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const p = JSON.parse(raw) as Partial<FilesEditorPrefs>;
    return {
      showFileTree: typeof p.showFileTree === "boolean" ? p.showFileTree : true,
      fileTreePos: p.fileTreePos === "left" || p.fileTreePos === "right" || p.fileTreePos === "auto" ? p.fileTreePos : "auto",
      wordWrap: Boolean(p.wordWrap),
      autoSave: Boolean(p.autoSave),
      tabSize: p.tabSize === 4 ? 4 : 2
    };
  } catch {
    return defaults;
  }
}

function writeFilesEditorPrefs(prefs: FilesEditorPrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(FILES_EDITOR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // catch-ok: 忽略 localStorage 存储配额或隐私模式受限异常，编辑器偏好仅保持内存生效
  }
}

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
  const shortcuts = useDesktopStore((s) => s.settings?.shortcuts);
  const cwd = useDesktopStore((s) => s.cwd);
  const fileTree = useDesktopStore((s) => s.fileTree);
  const treeLoading = useDesktopStore((s) => s.treeLoading);
  const activeEditorPath = useDesktopStore((s) => s.activeEditorPath);
  const activeEditorAbsPath = useDesktopStore((s) => s.activeEditorAbsPath);
  const activeEditorTargetLine = useDesktopStore((s) => s.activeEditorTargetLine);
  const activeEditorJumpEpoch = useDesktopStore((s) => s.activeEditorJumpEpoch);
  const previewFile = useDesktopStore((s) => s.previewFile);
  const previewFileLoading = useDesktopStore((s) => s.previewFileLoading);
  const editorDrafts = useDesktopStore((s) => s.editorDrafts);
  const editorDirty = useDesktopStore((s) => s.editorDirty);
  const editorSaving = useDesktopStore((s) => s.editorSaving);
  const editorLoadError = useDesktopStore((s) => s.editorLoadError);
  const editorLoadErrorKind = useDesktopStore((s) => s.editorLoadErrorKind);

  const refreshFileTree = useDesktopStore((s) => s.refreshFileTree);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const setEditorDraft = useDesktopStore((s) => s.setEditorDraft);
  const saveFileEditor = useDesktopStore((s) => s.saveFileEditor);
  const setComposerAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const initialPrefs = useMemo(() => readFilesEditorPrefs(), []);
  const [treeFilter, setTreeFilter] = useState("");
  const [showFileTree, setShowFileTree] = useState(initialPrefs.showFileTree);
  const [fileTreePos, setFileTreePos] = useState<FileTreePosition>(initialPrefs.fileTreePos);
  const [wordWrap, setWordWrap] = useState(initialPrefs.wordWrap);
  const [autoSave, setAutoSave] = useState(initialPrefs.autoSave);
  const [tabSize, setTabSize] = useState<2 | 4>(initialPrefs.tabSize);
  const [collapseEpoch, setCollapseEpoch] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [highlighterEpoch, setHighlighterEpoch] = useState(0);
  const [wrappedLineHeights, setWrappedLineHeights] = useState<number[] | null>(null);
  const [viewModeByPath, setViewModeByPath] = useState<Record<string, "preview" | "source">>({});

  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const wrapMeasureHostRef = useRef<HTMLDivElement | null>(null);
  const justSavedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    writeFilesEditorPrefs({ showFileTree, fileTreePos, wordWrap, autoSave, tabSize });
  }, [showFileTree, fileTreePos, wordWrap, autoSave, tabSize]);

  useEffect(() => () => {
    if (justSavedTimerRef.current !== null) {
      window.clearTimeout(justSavedTimerRef.current);
    }
    if (wrapMeasureHostRef.current && wrapMeasureHostRef.current.parentNode) {
      wrapMeasureHostRef.current.parentNode.removeChild(wrapMeasureHostRef.current);
      wrapMeasureHostRef.current = null;
    }
  }, []);

  const filteredTree = useMemo(
    () => filterTreeNodes(fileTree, treeFilter),
    [fileTree, treeFilter]
  );

  const currentRelPath = activeEditorPath;
  const hasMemoryDraft = Boolean(currentRelPath && typeof editorDrafts[currentRelPath] === "string");
  const hasLoadFailure = Boolean(
    currentRelPath &&
      !previewFileLoading &&
      !hasMemoryDraft &&
      (editorLoadError || previewFile?.relPath !== currentRelPath)
  );
  const currentDraft = hasMemoryDraft && currentRelPath
    ? editorDrafts[currentRelPath]
    : previewFile && previewFile.relPath === currentRelPath
      ? previewFile.content
      : "";

  const isDirty = Boolean(currentRelPath && editorDirty[currentRelPath]);
  const isBinary = Boolean(previewFile && previewFile.relPath === currentRelPath && previewFile.binary);
  const isTruncated = Boolean(
    previewFile && previewFile.relPath === currentRelPath && previewFile.truncated
  );
  const isReadOnlyExternal = Boolean(
    previewFile && previewFile.relPath === currentRelPath && previewFile.readOnlyExternal
  );
  const hasRichMedia = Boolean(
    previewFile && previewFile.relPath === currentRelPath && previewFile.mediaKind
  );
  const dualModeKind = useMemo(
    () => (hasRichMedia || isBinary ? null : detectDualModePreviewKind(currentRelPath)),
    [hasRichMedia, isBinary, currentRelPath]
  );
  const viewMode: "preview" | "source" =
    currentRelPath && viewModeByPath[currentRelPath]
      ? viewModeByPath[currentRelPath]
      : dualModeKind
        ? "preview"
        : "source";
  const isReadOnlyFile = isBinary || isTruncated || isReadOnlyExternal || hasRichMedia;
  const currentAbsPath =
    (previewFile?.relPath === currentRelPath ? previewFile?.absPath : null) ||
    activeEditorAbsPath ||
    (cwd && currentRelPath ? joinWorkspaceAbsPath(cwd, currentRelPath) : null);
  const mentionTarget = isReadOnlyExternal && currentAbsPath ? currentAbsPath : currentRelPath;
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
  const canPreviewHtml = Boolean(isCurrentHtml && !isReadOnlyExternal);

  useEffect(() => {
    if (!currentLang || isBinary || hasRichMedia) return;
    let cancelled = false;
    void ensureHighlighterReady(currentLang, theme, selectedCodeTheme).then((ready) => {
      if (!cancelled && ready) {
        setHighlighterEpoch((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentLang, hasRichMedia, isBinary, theme, selectedCodeTheme]);

  useEffect(() => {
    if (previewFileLoading) return;
    let targetTop = 0;
    if (
      typeof activeEditorTargetLine === "number" &&
      activeEditorTargetLine > 1 &&
      editorRef.current &&
      typeof window !== "undefined"
    ) {
      const lhRaw = Number.parseFloat(window.getComputedStyle(editorRef.current).lineHeight || "");
      const lh = Number.isFinite(lhRaw) && lhRaw > 0 ? lhRaw : 20;
      targetTop = Math.max(0, (activeEditorTargetLine - 4) * lh);
    }
    if (editorRef.current) {
      editorRef.current.scrollTop = targetTop;
      editorRef.current.scrollLeft = 0;
    }
    if (gutterRef.current) gutterRef.current.scrollTop = targetTop;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = targetTop;
      highlightRef.current.scrollLeft = 0;
    }
  }, [currentRelPath, previewFileLoading, activeEditorTargetLine, activeEditorJumpEpoch]);

  const highlightedHtml = useMemo(() => {
    void highlighterEpoch;
    if (!currentRelPath || isBinary || !currentDraft || currentDraft.length > MAX_HIGHLIGHT_CHARS) {
      return null;
    }
    const renderCode = currentDraft.endsWith("\n") ? `${currentDraft} ` : currentDraft;
    return highlightCodeToHtmlSync(renderCode, currentLang, theme, selectedCodeTheme);
  }, [currentRelPath, isBinary, currentDraft, currentLang, theme, selectedCodeTheme, highlighterEpoch]);

  useEffect(() => {
    if (!wordWrap || !editorRef.current || typeof document === "undefined" || hasLoadFailure) {
      setWrappedLineHeights(null);
      return;
    }
    const editorEl = editorRef.current;
    const measure = () => {
      const width = editorEl.clientWidth;
      if (width <= 0) return;
      const cs = window.getComputedStyle(editorEl);
      let host = wrapMeasureHostRef.current;
      if (!host) {
        host = document.createElement("div");
        host.setAttribute("aria-hidden", "true");
        host.style.cssText =
          "position:fixed;left:-99999px;top:0;visibility:hidden;pointer-events:none;box-sizing:border-box;white-space:pre-wrap;overflow-wrap:break-word;word-break:normal;";
        document.body.appendChild(host);
        wrapMeasureHostRef.current = host;
      }
      host.style.width = `${width}px`;
      host.style.paddingLeft = cs.paddingLeft;
      host.style.paddingRight = cs.paddingRight;
      host.style.fontFamily = cs.fontFamily;
      host.style.fontSize = cs.fontSize;
      host.style.lineHeight = cs.lineHeight;
      host.style.letterSpacing = cs.letterSpacing;
      host.style.wordSpacing = cs.wordSpacing;
      host.style.fontVariantLigatures = cs.fontVariantLigatures;
      host.style.tabSize = cs.tabSize;
      const lines = currentDraft ? currentDraft.split("\n") : [""];
      if (lines.length > 3000) {
        setWrappedLineHeights(null);
        return;
      }
      const frag = document.createDocumentFragment();
      const rows: HTMLDivElement[] = [];
      for (const line of lines) {
        const row = document.createElement("div");
        row.textContent = line.length > 0 ? line : "\u00a0";
        frag.appendChild(row);
        rows.push(row);
      }
      host.textContent = "";
      host.appendChild(frag);
      setWrappedLineHeights(rows.map((r) => r.getBoundingClientRect().height));
    };
    const raf = window.requestAnimationFrame(measure);
    const ro = new ResizeObserver(measure);
    ro.observe(editorEl);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [wordWrap, currentDraft, tabSize, currentRelPath, hasLoadFailure]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!menuRef.current?.contains(target) && !menuPopoverRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    const onResize = () => {
      if (moreBtnRef.current) {
        const rect = moreBtnRef.current.getBoundingClientRect();
        setMenuPos({
          top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 260)),
          left: Math.max(8, Math.min(rect.right - 240, window.innerWidth - 248))
        });
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [menuOpen]);

  // 自动保存防抖（开启 Auto save 时生效）
  useEffect(() => {
    if (!autoSave || !currentRelPath || !isDirty || isReadOnlyFile || editorSaving) {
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
  }, [autoSave, currentDraft, currentRelPath, editorSaving, isDirty, isReadOnlyFile, saveFileEditor]);

  const handleSave = async () => {
    if (!currentRelPath || isReadOnlyFile || editorSaving) return;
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
    if (!currentRelPath || !canPreviewHtml) return;
    if (isDirty && !isReadOnlyFile && !editorSaving) {
      await saveFileEditor(currentRelPath);
    }
    await openPreviewTarget(currentRelPath).catch(() => undefined);
  };

  const handleRevealInFolder = () => {
    const target = currentAbsPath || currentRelPath;
    if (!target) return;
    void getDesktopClient().openPath?.(target, { mode: "reveal" })?.catch(() => undefined);
  };

  const handleOpenSystemDefault = () => {
    const target = currentAbsPath || currentRelPath;
    if (!target) return;
    void getDesktopClient().openPath?.(target, { mode: "open" })?.catch(() => undefined);
  };

  const handleOneClickAuthorizeAndOpen = async () => {
    if (!currentRelPath || !activeEditorAbsPath) return;
    const res = await getDesktopClient()
      .fsAuthorizeReadOnly?.({ targetPath: activeEditorAbsPath })
      .catch(() => null);
    if (res?.ok) {
      await openFileEditor(currentRelPath, { absPath: res.authorizedPath || activeEditorAbsPath });
      return;
    }
    useDesktopStore.setState({ permissionNotice: t("ccs.files.authorizeFailedNotice") });
  };

  const handlePickFolderAndOpen = async () => {
    if (!currentRelPath) return;
    const picked = await getDesktopClient().pickDirectory?.().catch(() => null);
    if (!picked) return;
    const pickedSlash = picked.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    const absSlash = (activeEditorAbsPath || "").trim().replace(/\\/g, "/");
    const isWinPicked = /^[A-Za-z]:\//.test(pickedSlash);
    const absInsidePicked = Boolean(
      absSlash &&
        (isWinPicked
          ? absSlash.toLowerCase().startsWith(`${pickedSlash.toLowerCase()}/`)
          : absSlash.startsWith(`${pickedSlash}/`))
    );
    if (absInsidePicked && activeEditorAbsPath) {
      await openFileEditor(currentRelPath, { absPath: activeEditorAbsPath });
      return;
    }
    const cleanRel = currentRelPath.replace(/^[\\/]+/, "");
    const isAbsRel = /^[A-Za-z]:[/\\]/.test(currentRelPath) || currentRelPath.startsWith("/");
    const effectiveRel = isAbsRel ? cleanRel.split(/[/\\]/).filter(Boolean).pop() || cleanRel : cleanRel;
    await openFileEditor(effectiveRel, {
      absPath: joinWorkspaceAbsPath(picked, effectiveRel)
    });
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave();
      return;
    }

    if (e.key === "Tab" && currentRelPath && !isReadOnlyFile) {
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
          {t("filesTitle")}
        </span>
        <button
          type="button"
          onClick={() => void refreshFileTree()}
          aria-label={t("refreshTree")}
          title={t("refreshTree")}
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
            placeholder={t("ccs.files.filterPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {filteredTree.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-[var(--text-muted)]">
            {t("emptyTree")}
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
                  {autoSave ? t("ccs.files.autoSaving") : t("ccs.files.unsaved")}
                </span>
              )}
              <span className="hidden tabular-nums font-mono text-[10px] text-[var(--text-muted)] md:inline">
                {inferLanguageFromPath(currentRelPath)} · {lineCount}{" "}
                {t("fileLines")} · {draftSizeKb} KB
              </span>
            </>
          ) : (
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              {t("ccs.files.workspaceFiles")}
            </span>
          )}
        </div>

        <div ref={menuRef} className="relative flex shrink-0 items-center gap-1">
          {currentRelPath && (
            <>
              <button
                type="button"
                onClick={() => {
                  if (mentionTarget) {
                    setComposerAttachments((prev) => appendMentionAttachment(prev, mentionTarget));
                  }
                }}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
              >
                <AtSign className="h-3 w-3 text-[var(--accent-primary)]" />
                <span>{t("fileInsertRef")}</span>
              </button>

              {dualModeKind && !hasLoadFailure && (
                <div
                  data-testid="files-preview-mode-toggle"
                  className="inline-flex h-6 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] p-0.5 text-[10.5px]"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setViewModeByPath((prev) => ({ ...prev, [currentRelPath]: "preview" }))
                    }
                    className={`inline-flex h-5 items-center gap-1 rounded px-1.5 font-medium transition-colors ${
                      viewMode === "preview"
                        ? "bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Eye className="h-3 w-3" />
                    <span>{t("ccs.files.modePreview")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setViewModeByPath((prev) => ({ ...prev, [currentRelPath]: "source" }))
                    }
                    className={`inline-flex h-5 items-center gap-1 rounded px-1.5 font-medium transition-colors ${
                      viewMode === "source"
                        ? "bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Code2 className="h-3 w-3" />
                    <span>{t("ccs.files.modeSource")}</span>
                  </button>
                </div>
              )}

              {canPreviewHtml && (
                <button
                  type="button"
                  data-testid="files-preview-html-btn"
                  onClick={() => void handlePreviewHtml()}
                  title={t("ccs.files.previewHtmlTitle")}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
                >
                  <NerdPreviewGlobeIcon className="h-3 w-3" />
                  <span>{t("ccs.files.previewBtn")}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={!isDirty || editorSaving || isReadOnlyFile || hasLoadFailure}
                title={formatShortcutForDisplay("Mod+S")}
                className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 text-[10.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {justSaved ? (
                  <>
                    <Check className="h-3 w-3" />
                    <span>{t("ccs.files.saved")}</span>
                  </>
                ) : (
                  <>
                    <Save className="h-3 w-3" />
                    <span>{editorSaving ? t("ccs.files.saving") : t("ccs.files.save")}</span>
                  </>
                )}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setCollapseEpoch((c) => c + 1)}
            aria-label={t("a11y.collapseAllFolders")}
            title={t("a11y.collapseAllFolders")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronsDownUp className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setShowFileTree((v) => !v)}
            aria-label={t("a11y.showFileTree")}
            title={t("a11y.showFileTree")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              showFileTree
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
          </button>

          <button
            ref={moreBtnRef}
            type="button"
            data-testid="files-more-menu-btn"
            onClick={(e) => {
              if (menuOpen) {
                setMenuOpen(false);
              } else {
                const rect = e.currentTarget.getBoundingClientRect();
                const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
                const winH = typeof window !== "undefined" ? window.innerHeight : 800;
                setMenuPos({
                  top: Math.max(8, Math.min(rect.bottom + 6, winH - 260)),
                  left: Math.max(8, Math.min(rect.right - 240, winW - 248))
                });
                setMenuOpen(true);
              }
            }}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("a11y.moreEditorOptions")}
            title={t("a11y.moreEditorOptions")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              menuOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {menuOpen && (() => {
            const menuNode = (
            <div
              ref={menuPopoverRef}
              role="menu"
              aria-label={t("ccs.files.optionsAria")}
              className={
                menuPos && typeof document !== "undefined"
                  ? "fixed z-[60] max-h-[calc(100vh-24px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                  : "absolute right-0 top-full z-[60] mt-1.5 max-h-[calc(100vh-80px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
              }
              style={
                menuPos && typeof document !== "undefined"
                  ? { top: menuPos.top, left: menuPos.left, boxShadow: "var(--shadow-popover)" }
                  : { boxShadow: "var(--shadow-popover)" }
              }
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
                <span>{t("ccs.files.gotoFile")}</span>
                <kbd className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  {formatShortcutForDisplay(shortcuts?.commandPalette || "Mod+K")}
                </kbd>
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showFileTree}
                onClick={() => setShowFileTree((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.files.showFileTree")}</span>
                {showFileTree && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={cycleTreePos}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.files.treePosition")}</span>
                <span className="font-mono text-[11px] capitalize text-[var(--text-muted)]">
                  {fileTreePos === "auto"
                    ? t("ccs.files.posAuto")
                    : fileTreePos === "left"
                      ? t("ccs.files.posLeft")
                      : t("ccs.files.posRight")}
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
                <span>{t("ccs.files.collapseAll")}</span>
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
                <span>{t("ccs.files.wordWrap")}</span>
                {wordWrap && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={autoSave}
                onClick={() => setAutoSave((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.files.autoSave")}</span>
                {autoSave && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => setTabSize((s) => (s === 2 ? 4 : 2))}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.files.tabSize")}</span>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {tabSize} {t("ccs.files.spacesUnit")}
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
                <span>{t("ccs.files.moreSettings")}</span>
                <NerdChevronIcon direction="right" className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>
            </div>
            );
            return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
          })()}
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
                {t("ccs.files.emptyTitle")}
              </div>
              <p className="mt-1 max-w-xs text-[12px] leading-relaxed text-[var(--text-muted)]">
                {t("ccs.files.emptyDesc")}
              </p>
            </div>
          ) : previewFileLoading ? (
            <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-muted)]">
              {t("common.loading")}
            </div>
          ) : hasLoadFailure ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="max-w-md rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-3 text-[12px] text-[var(--status-danger)]">
                <div className="font-medium">{t("ccs.files.loadFailed")}</div>
                {editorLoadError && <div className="mt-1 font-mono text-[11px]">{editorLoadError}</div>}
                {editorLoadErrorKind === "unauthorized" ? (
                  <div className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
                    {t("ccs.files.errorUnauthorizedHint")}
                  </div>
                ) : editorLoadErrorKind === "not_found" ? (
                  <div className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
                    {t("ccs.files.errorNotFoundHint")}
                  </div>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void openFileEditor(
                      currentRelPath,
                      activeEditorAbsPath ? { absPath: activeEditorAbsPath } : undefined
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>{t("ccs.files.retry")}</span>
                </button>
                {editorLoadErrorKind === "unauthorized" && (
                  <>
                    {activeEditorAbsPath && (
                      <button
                        type="button"
                        data-testid="files-authorize-folder-btn"
                        onClick={() => void handleOneClickAuthorizeAndOpen()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>{t("ccs.files.authorizeFolderBtn")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="files-pick-folder-btn"
                      onClick={() => void handlePickFolderAndOpen()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>{t("ccs.files.pickFolderBtn")}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {isReadOnlyExternal && (
                <div
                  data-testid="files-external-readonly-banner"
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] px-3 py-1.5 text-[11px]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 rounded border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                      {t("ccs.files.externalReadOnlyBanner")}
                    </span>
                    {currentAbsPath && (
                      <span
                        className="truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                        title={currentAbsPath}
                      >
                        {currentAbsPath}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleRevealInFolder}
                      className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <FolderOpen className="h-3 w-3" />
                      <span>{t("ccs.files.revealInFolder")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleOpenSystemDefault}
                      className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>{t("ccs.files.openSystemDefault")}</span>
                    </button>
                  </div>
                </div>
              )}

              {hasRichMedia || (dualModeKind && viewMode === "preview") ? (
                <FileRichPreview
                  previewFile={previewFile}
                  relPath={currentRelPath}
                  draftContent={currentDraft}
                  dualModeKind={dualModeKind}
                  onOpenSystemDefault={handleOpenSystemDefault}
                />
              ) : isBinary ? (
                <div className="flex flex-col items-start gap-3 p-4">
                  <div className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-[12px] text-[var(--text-muted)]">
                    {t("fileBinary")}
                  </div>
                  <button
                    type="button"
                    onClick={handleOpenSystemDefault}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>{t("ccs.files.openSystemDefault")}</span>
                  </button>
                </div>
              ) : (
                <>
                  {isTruncated && (
                    <div className="flex items-center gap-2 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {t("fileTruncated")} — {t("ccs.files.truncatedReadOnly")}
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
                    <div
                      key={idx}
                      style={
                        wordWrap && wrappedLineHeights && wrappedLineHeights[idx]
                          ? { height: wrappedLineHeights[idx] }
                          : undefined
                      }
                    >
                      {idx + 1}
                    </div>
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
                    readOnly={isTruncated || isReadOnlyExternal}
                    spellCheck={false}
                    wrap={wordWrap ? "soft" : "off"}
                    onChange={(e) => {
                      if (!isTruncated && !isReadOnlyExternal) {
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
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
