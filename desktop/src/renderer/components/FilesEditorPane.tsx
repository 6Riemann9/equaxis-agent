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
  Quote,
  RefreshCw,
  Save
} from "lucide-react";
import type { FileTreeNode } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { isHtmlFilePath, joinWorkspaceAbsPath } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import {
  canOpenInExternalIde,
  cyclePreferredExternalIde,
  openTargetInExternalIde,
  useExternalIdes
} from "../lib/external-ide";
import { appendMentionAttachment, appendQuoteAttachment } from "../lib/composer-attachments";
import { useT } from "../lib/i18n";
import {
  buildEditorSelectionQuote,
  buildRichPreviewSelectionQuote,
  EditorContextMenu,
  type EditorSelectionQuote,
  EditorSelectionPopover,
  getParentDirectoryPath,
  mergeTreeChildren
} from "./files/EditorSelectionActions";
import { FilesTreeSidebar } from "./files/FilesTreeSidebar";
import { contextMenuTrigger } from "../lib/useMenuNavigation";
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

export const FilesEditorPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const theme = useDesktopStore((s) => s.theme);
  const darkCodeTheme = useDesktopStore((s) => s.settings.code.darkCodeTheme);
  const lightCodeTheme = useDesktopStore((s) => s.settings.code.lightCodeTheme);
  const shortcuts = useDesktopStore((s) => s.settings?.shortcuts);
  const cwd = useDesktopStore((s) => s.cwd);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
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
  const editorConflicts = useDesktopStore((s) => s.editorConflicts);
  const editorSaving = useDesktopStore((s) => s.editorSaving);
  const editorLoadError = useDesktopStore((s) => s.editorLoadError);
  const editorLoadErrorKind = useDesktopStore((s) => s.editorLoadErrorKind);

  const refreshFileTree = useDesktopStore((s) => s.refreshFileTree);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const setEditorDraft = useDesktopStore((s) => s.setEditorDraft);
  const saveFileEditor = useDesktopStore((s) => s.saveFileEditor);
  const setComposerAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const openSideChatWithQuote = useDesktopStore((s) => s.openSideChatWithQuote);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const externalIdeSupported = canOpenInExternalIde();
  const {
    ides: detectedIdes,
    activeIde,
    preferredIde,
    setPreferredIde
  } = useExternalIdes(externalIdeSupported);
  const initialPrefs = useMemo(() => readFilesEditorPrefs(), []);
  const [treeFilter, setTreeFilter] = useState("");
  const [showFileTree, setShowFileTree] = useState(initialPrefs.showFileTree);
  const filesRoot = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [browseOnly, setBrowseOnly] = useState(false);
  useEffect(() => {
    const root = filesRoot.current;
    if (!root) return;
    const measure = () => setNarrow(root.clientWidth < 530);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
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
  const [browseRoot, setBrowseRoot] = useState<string | null>(null);
  const [showAllOverride, setShowAllOverride] = useState<boolean | null>(null);
  const [customTree, setCustomTree] = useState<FileTreeNode[] | null>(null);
  const [customTreeLoading, setCustomTreeLoading] = useState(false);
  const [editorSelection, setEditorSelection] = useState<EditorSelectionQuote | null>(null);
  const [selectionPopoverPos, setSelectionPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const [editorCtxMenu, setEditorCtxMenu] = useState<{ left: number; top: number } | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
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

  const isZenMode = permissionMode === "zen";
  const effectiveShowAll = showAllOverride ?? isZenMode;
  const activeTreeRoot = browseRoot || cwd;
  const usingCustomTree = Boolean(browseRoot || effectiveShowAll);
  const displayedTreeNodes = usingCustomTree ? (customTree ?? fileTree) : fileTree;
  const parentTreeDir = useMemo(() => getParentDirectoryPath(activeTreeRoot), [activeTreeRoot]);

  useEffect(() => {
    setBrowseRoot(null);
    setCustomTree(null);
  }, [cwd]);

  useEffect(() => {
    if (!usingCustomTree || !activeTreeRoot) {
      setCustomTree(null);
      setCustomTreeLoading(false);
      return;
    }
    const api = getDesktopClient();
    if (typeof api.fsTree !== "function") return;
    let cancelled = false;
    setCustomTreeLoading(true);
    void api
      .fsTree({
        root: activeTreeRoot,
        depth: 3,
        includeAll: effectiveShowAll
      })
      .then((nodes) => {
        if (!cancelled) {
          setCustomTree(nodes);
          setCustomTreeLoading(false);
        }
      })
      .catch(() => {
        // catch-ok: 全量或跨目录文件树枚举失败时恢复加载状态
        if (!cancelled) {
          setCustomTreeLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [usingCustomTree, activeTreeRoot, effectiveShowAll]);

  const currentRelPath = activeEditorPath;
  const treeVisible = narrow ? (!currentRelPath || browseOnly) : showFileTree;
  const toggleTree = () => narrow ? setBrowseOnly(v => !v) : setShowFileTree(v => !v);
  useEffect(() => { setBrowseOnly(false); }, [currentRelPath, narrow]);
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
  const hasConflict = Boolean(currentRelPath && editorConflicts?.[currentRelPath]);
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

  // 自动保存防抖（开启 Auto save 且未发生磁盘冲突时生效，避免冲突后每 800ms 死循环重试）
  useEffect(() => {
    if (!autoSave || !currentRelPath || !isDirty || isReadOnlyFile || editorSaving || hasConflict) {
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
  }, [autoSave, currentDraft, currentRelPath, editorSaving, hasConflict, isDirty, isReadOnlyFile, saveFileEditor]);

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

  const handleOpenInExternalIde = (explicitLine?: number) => {
    const target = currentAbsPath || currentRelPath;
    if (!target) return;
    let line = explicitLine ?? editorSelection?.startLine ?? activeEditorTargetLine ?? undefined;
    if (!line && editorRef.current) {
      const start = editorRef.current.selectionStart ?? 0;
      if (start > 0) {
        line = currentDraft.slice(0, start).split("\n").length;
      }
    }
    void openTargetInExternalIde({ path: target, line });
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

  useEffect(() => {
    setEditorSelection(null);
    setSelectionPopoverPos(null);
    setEditorCtxMenu(null);
  }, [currentRelPath]);

  const copyToClipboard = (text: string) => {
    if (!text) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
  };

  const quoteSelectionToChat = (sel: EditorSelectionQuote) => {
    setComposerAttachments((prev) => appendQuoteAttachment(prev, sel.quoteText));
    setSelectionPopoverPos(null);
  };

  const sideAskSelection = (sel: EditorSelectionQuote) => {
    openSideChatWithQuote?.(sel.quoteText);
    setSelectionPopoverPos(null);
  };

  const syncTextareaSelection = (clientX?: number, clientY?: number) => {
    const el = editorRef.current;
    if (!el || !currentRelPath) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (start === end) {
      setEditorSelection(null);
      setSelectionPopoverPos(null);
      return;
    }
    const next = buildEditorSelectionQuote({
      fullText: currentDraft,
      selectionStart: start,
      selectionEnd: end,
      filePath: mentionTarget || currentRelPath,
      lang: currentLang
    });
    if (!next) {
      setEditorSelection(null);
      setSelectionPopoverPos(null);
      return;
    }
    setEditorSelection(next);
    if (typeof clientX === "number" && typeof clientY === "number") {
      setSelectionPopoverPos({ left: clientX - 80, top: clientY + 14 });
    } else {
      const rect = el.getBoundingClientRect();
      setSelectionPopoverPos({ left: rect.left + 24, top: rect.top + 12 });
    }
  };

  const syncDomPreviewSelection = (clientX?: number, clientY?: number) => {
    if (typeof window === "undefined" || !currentRelPath) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !previewRef.current?.contains(sel.anchorNode) || !previewRef.current.contains(sel.focusNode)) {
      setEditorSelection(null);
      setSelectionPopoverPos(null);
      return;
    }
    const next = buildRichPreviewSelectionQuote(sel.toString(), mentionTarget || currentRelPath);
    if (!next) {
      setEditorSelection(null);
      setSelectionPopoverPos(null);
      return;
    }
    setEditorSelection(next);
    if (typeof clientX === "number" && typeof clientY === "number") {
      setSelectionPopoverPos({ left: clientX - 80, top: clientY + 14 });
    }
  };

  const handleExpandTreeDir = (relPath: string) => {
    if (!activeTreeRoot) return;
    const api = getDesktopClient();
    if (typeof api.fsTree !== "function") return;
    void api
      .fsTree({
        root: activeTreeRoot,
        relPath,
        depth: 2,
        includeAll: effectiveShowAll
      })
      .then((children) => {
        setCustomTree((prev) => mergeTreeChildren(prev ?? displayedTreeNodes, relPath, children));
      })
      .catch(() => {
        // catch-ok: 懒展开子目录失败时保持原有树节点不变
      });
  };

  const handleSelectTreeFile = (relPath: string) => {
    setBrowseOnly(false);
    if (browseRoot) {
      void openFileEditor(relPath, { absPath: joinWorkspaceAbsPath(browseRoot, relPath) });
    } else {
      void openFileEditor(relPath);
    }
  };

  const treeRootBaseName = useMemo(() => {
    const clean = String(activeTreeRoot ?? "").trim().replace(/[\\/]+$/, "");
    if (!clean) return "";
    const parts = clean.split(/[/\\]+/).filter(Boolean);
    return parts[parts.length - 1] || clean;
  }, [activeTreeRoot]);

  const externalTreeTargetRoot = useMemo(() => {
    if (!isReadOnlyExternal || !previewFile?.resolvedRoot) return null;
    const resolvedNorm = previewFile.resolvedRoot.replace(/[\\/]+$/, "").toLowerCase();
    const activeNorm = String(activeTreeRoot ?? "").replace(/[\\/]+$/, "").toLowerCase();
    return resolvedNorm && resolvedNorm !== activeNorm ? previewFile.resolvedRoot : null;
  }, [isReadOnlyExternal, previewFile?.resolvedRoot, activeTreeRoot]);

  const externalTreeBaseName = useMemo(() => {
    if (!externalTreeTargetRoot) return "";
    const clean = externalTreeTargetRoot.replace(/[\\/]+$/, "");
    const parts = clean.split(/[/\\]+/).filter(Boolean);
    return parts[parts.length - 1] || clean;
  }, [externalTreeTargetRoot]);

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      const lowerKey = e.key.toLowerCase();
      if (lowerKey === "s") {
        e.preventDefault();
        void handleSave();
        return;
      }
      if ((lowerKey === "l" || lowerKey === "e") && currentRelPath) {
        const target = e.currentTarget;
        const liveSel = buildEditorSelectionQuote({
          fullText: currentDraft,
          selectionStart: target.selectionStart ?? 0,
          selectionEnd: target.selectionEnd ?? 0,
          filePath: mentionTarget || currentRelPath,
          lang: currentLang
        });
        if (liveSel) {
          e.preventDefault();
          if (lowerKey === "l") quoteSelectionToChat(liveSel);
          else sideAskSelection(liveSel);
          return;
        }
      }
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

  const treeNode = treeVisible ? (
    <FilesTreeSidebar
      locale={locale}
      nodes={displayedTreeNodes}
      treeFilter={treeFilter}
      onTreeFilterChange={setTreeFilter}
      fileTreePos={fileTreePos}
      selectedPath={currentRelPath}
      editorDirty={editorDirty}
      collapseEpoch={collapseEpoch}
      isLoading={treeLoading || customTreeLoading}
      isZenMode={isZenMode}
      effectiveShowAll={effectiveShowAll}
      activeTreeRoot={activeTreeRoot}
      treeRootBaseName={treeRootBaseName}
      parentTreeDir={parentTreeDir}
      browseRoot={browseRoot}
      externalTreeTargetRoot={externalTreeTargetRoot}
      externalTreeBaseName={externalTreeBaseName}
      onGoUp={() => {
        if (parentTreeDir) setBrowseRoot(parentTreeDir);
      }}
      onToggleShowAll={() => setShowAllOverride(!effectiveShowAll)}
      onRefresh={() => {
        if (usingCustomTree && activeTreeRoot) {
          setCustomTreeLoading(true);
          void getDesktopClient()
            .fsTree?.({ root: activeTreeRoot, depth: 3, includeAll: effectiveShowAll })
            .then((nodes) => {
              setCustomTree(nodes);
              setCustomTreeLoading(false);
            })
            .catch(() => {
              // catch-ok: 刷新目录失败时清除加载中状态
              setCustomTreeLoading(false);
            });
        } else {
          void refreshFileTree();
        }
      }}
      onLocateExternal={() => {
        if (externalTreeTargetRoot) setBrowseRoot(externalTreeTargetRoot);
      }}
      onResetWorkspace={() => setBrowseRoot(null)}
      onSelectFile={handleSelectTreeFile}
      onExpandDir={handleExpandTreeDir}
    />
  ) : null;

  return (
    <div ref={filesRoot} className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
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

              {editorSelection && (
                <button
                  type="button"
                  data-testid="files-toolbar-quote-selection-btn"
                  onClick={() => quoteSelectionToChat(editorSelection)}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/50 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20"
                >
                  <Quote className="h-3 w-3" />
                  <span>
                    {editorSelection.lineRangeLabel
                      ? t("ccs.files.quoteSelectionLines", { range: editorSelection.lineRangeLabel })
                      : t("ccs.files.quoteSelection")}
                  </span>
                </button>
              )}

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

              {externalIdeSupported && (currentAbsPath || currentRelPath) && (
                <button
                  type="button"
                  data-testid="files-open-external-ide-btn"
                  onClick={() => handleOpenInExternalIde()}
                  title={
                    activeIde
                      ? t("ccs.files.openInIdeNamed", { ide: activeIde.label })
                      : t("ccs.files.openInIdeTitle")
                  }
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ExternalLink className="h-3 w-3 text-[var(--accent-primary)]" />
                  <span>{activeIde ? activeIde.label : t("ccs.files.openInIde")}</span>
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
            onClick={toggleTree} disabled={narrow && !currentRelPath}
            aria-label={t("a11y.showFileTree")}
            title={t("a11y.showFileTree")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              treeVisible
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
                aria-checked={treeVisible}
                onClick={toggleTree} disabled={narrow && !currentRelPath}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.files.showFileTree")}</span>
                {treeVisible && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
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

              {externalIdeSupported && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="files-menu-external-ide-pref"
                  onClick={() => {
                    const next = cyclePreferredExternalIde(detectedIdes, preferredIde);
                    void setPreferredIde(next);
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span>{t("ccs.files.externalIdePref")}</span>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    {preferredIde === "auto"
                      ? activeIde
                        ? `${t("ccs.files.externalIdeAuto")} (${activeIde.label})`
                        : t("ccs.files.externalIdeAuto")
                      : activeIde?.label ?? preferredIde}
                  </span>
                </button>
              )}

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
        {narrow && treeVisible ? <div className="flex min-w-0 flex-1 [&>*]:!w-full">{treeNode}</div> : treeNode}

        <div hidden={narrow && treeVisible} className={narrow && treeVisible ? "hidden" : "flex min-w-0 flex-1 flex-col overflow-hidden"}>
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
              {hasConflict && currentRelPath && (
                <div
                  role="alert"
                  data-testid="files-save-conflict-banner"
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--status-warn)]/40 bg-[var(--status-warn)]/12 px-3 py-1.5 text-[11px]"
                >
                  <div className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
                    <span>{t("ccs.files.conflictBanner")}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="files-conflict-reload-btn"
                      onClick={() =>
                        void openFileEditor(currentRelPath, {
                          ...(activeEditorAbsPath ? { absPath: activeEditorAbsPath } : {}),
                          discardDirty: true
                        })
                      }
                      className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>{t("ccs.files.conflictReload")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="files-conflict-overwrite-btn"
                      disabled={editorSaving}
                      onClick={() => void saveFileEditor(currentRelPath, { force: true })}
                      className="inline-flex h-6 items-center gap-1 rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 text-[10.5px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/20 disabled:opacity-40"
                    >
                      <Save className="h-3 w-3" />
                      <span>{t("ccs.files.conflictOverwrite")}</span>
                    </button>
                  </div>
                </div>
              )}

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
                    {externalIdeSupported && (
                      <button
                        type="button"
                        onClick={() => handleOpenInExternalIde()}
                        className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <Code2 className="h-3 w-3 text-[var(--accent-primary)]" />
                        <span>
                          {activeIde
                            ? t("ccs.files.openInIdeNamed", { ide: activeIde.label })
                            : t("ccs.files.openInIde")}
                        </span>
                      </button>
                    )}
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
                <div
                  ref={previewRef}
                  role="region"
                  aria-label={`${t("ccs.files.modePreview")} · ${currentRelPath}`}
                  className="flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]"
                  onPointerUp={(e) => syncDomPreviewSelection(e.clientX, e.clientY)}
                  {...contextMenuTrigger(({ clientX, clientY }) => {
                    syncDomPreviewSelection(clientX, clientY);
                    setSelectionPopoverPos(null);
                    setEditorCtxMenu({ left: clientX, top: clientY });
                  }, { focusable: true })}
                >
                  <FileRichPreview
                    previewFile={previewFile}
                    relPath={currentRelPath}
                    draftContent={currentDraft}
                    dualModeKind={dualModeKind}
                    onOpenSystemDefault={handleOpenSystemDefault}
                  />
                </div>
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
                    onMouseUp={(e) => syncTextareaSelection(e.clientX, e.clientY)}
                    onKeyUp={() => syncTextareaSelection()}
                    onSelect={() => {
                      if (editorRef.current && editorRef.current.selectionStart === editorRef.current.selectionEnd) {
                        setEditorSelection(null);
                        setSelectionPopoverPos(null);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      syncTextareaSelection(e.clientX, e.clientY);
                      setSelectionPopoverPos(null);
                      setEditorCtxMenu({ left: e.clientX, top: e.clientY });
                    }}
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

      {editorSelection && selectionPopoverPos && !editorCtxMenu && (
        <EditorSelectionPopover
          selection={editorSelection}
          left={selectionPopoverPos.left}
          top={selectionPopoverPos.top}
          locale={locale}
          onQuote={() => quoteSelectionToChat(editorSelection)}
          onSideAsk={() => sideAskSelection(editorSelection)}
          onCopy={() => {
            copyToClipboard(editorSelection.text);
            setSelectionPopoverPos(null);
          }}
        />
      )}

      {editorCtxMenu && currentRelPath && (
        <EditorContextMenu
          left={editorCtxMenu.left}
          top={editorCtxMenu.top}
          locale={locale}
          relPath={currentRelPath}
          absPath={currentAbsPath}
          selection={editorSelection}
          isElectron={Boolean(getDesktopClient().isElectron)}
          onClose={() => setEditorCtxMenu(null)}
          onQuoteSelection={
            editorSelection ? () => quoteSelectionToChat(editorSelection) : undefined
          }
          onSideAskSelection={
            editorSelection ? () => sideAskSelection(editorSelection) : undefined
          }
          onCopySelection={
            editorSelection ? () => copyToClipboard(editorSelection.text) : undefined
          }
          onCopyLocation={
            editorSelection ? () => copyToClipboard(editorSelection.locationLabel) : undefined
          }
          onInsertFileMention={() => {
            if (mentionTarget) {
              setComposerAttachments((prev) => appendMentionAttachment(prev, mentionTarget));
            }
          }}
          onCopyFilePath={() => copyToClipboard(currentAbsPath || currentRelPath)}
          onRevealInFolder={currentAbsPath ? handleRevealInFolder : undefined}
          onOpenInExternalIde={
            externalIdeSupported && (currentAbsPath || currentRelPath)
              ? () => handleOpenInExternalIde()
              : undefined
          }
          externalIdeLabel={activeIde?.label ?? null}
          onOpenSystemDefault={currentAbsPath ? handleOpenSystemDefault : undefined}
        />
      )}
    </div>
  );
};
