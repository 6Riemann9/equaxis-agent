import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileTreeNode } from "@shared/protocol";
import { isHtmlFilePath, joinWorkspaceAbsPath } from "../../lib/chat-file-links";
import { getDesktopClient } from "../../lib/client";
import { canOpenInExternalIde, openTargetInExternalIde, useExternalIdes } from "../../lib/external-ide";
import { useT } from "../../lib/i18n";
import { inferLanguageFromPath } from "../../lib/shiki";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { storeEpochs } from "../../store/slices/types";
import { useDesktopStore } from "../../store/useDesktopStore";
import { usePaneHeaderSlot } from "../workspace/PaneHeaderSlotContext";
import {
  buildCursorLineQuote,
  buildRichPreviewSelectionQuote,
  getParentDirectoryPath,
  mergeTreeChildren,
  type EditorSelectionQuote
} from "./EditorSelectionActions";
import {
  mentionFileInChatAndFocusComposer,
  quoteToChatAndFocusComposer
} from "./editor-chat-link";
import type { EquaxisCodeEditorHandle } from "./EquaxisCodeEditor";
import { detectDualModePreviewKind } from "./FileRichPreview";
import {
  computeDraftSizeKb,
  computeFallbackLineCount,
  computeMoreMenuPosition,
  cycleFileTreePosition,
  extractPathBaseName,
  readFilesEditorPrefs,
  resolveExternalTreeTargetRoot,
  resolvePickedFolderOpenTarget,
  writeFilesEditorPrefs,
  type FileTreePosition
} from "./files-editor-helpers";

export function useFilesEditorController() {
  const locale = useDesktopStore((s) => s.locale);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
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
  const openSideChatWithQuote = useDesktopStore((s) => s.openSideChatWithQuote);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const t = useT(locale);
  const headerSlot = usePaneHeaderSlot();
  const externalIdeSupported = canOpenInExternalIde();
  const { activeIde } = useExternalIdes(externalIdeSupported);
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
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [localDirtyPath, setLocalDirtyPath] = useState<string | null>(null);
  const [liveDocMetrics, setLiveDocMetrics] = useState<{ lineCount: number; charCount: number } | null>(null);
  const [viewModeByPath, setViewModeByPath] = useState<Record<string, "preview" | "source">>({});
  const [browseRootState, setBrowseRootState] = useState<{ cwd: string; root: string } | null>(null);
  const [showAllOverride, setShowAllOverride] = useState<boolean | null>(null);
  const [customTreeState, setCustomTreeState] = useState<{
    cwd: string;
    root: string;
    showAll: boolean;
    nodes: FileTreeNode[];
  } | null>(null);
  const [customTreeLoading, setCustomTreeLoading] = useState(false);
  const [editorSelection, setEditorSelection] = useState<EditorSelectionQuote | null>(null);
  const [selectionPopoverPos, setSelectionPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const [editorCtxMenu, setEditorCtxMenu] = useState<{ left: number; top: number } | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const cmEditorRef = useRef<EquaxisCodeEditorHandle>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const justSavedTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const treeOpSeqRef = useRef(0);
  const expandSeqByPathRef = useRef<Map<string, number>>(new Map());

  const browseRoot = browseRootState && browseRootState.cwd === cwd ? browseRootState.root : null;
  const setBrowseRoot = (nextRoot: string | null) => {
    setBrowseRootState(nextRoot ? { cwd, root: nextRoot } : null);
  };

  useEffect(() => {
    writeFilesEditorPrefs({ showFileTree, fileTreePos, wordWrap, autoSave, tabSize });
  }, [showFileTree, fileTreePos, wordWrap, autoSave, tabSize]);

  useEffect(() => {
    mountedRef.current = true;
    const expandSeqMap = expandSeqByPathRef.current;
    return () => {
      mountedRef.current = false;
      treeOpSeqRef.current += 1;
      expandSeqMap.clear();
      if (justSavedTimerRef.current !== null) {
        window.clearTimeout(justSavedTimerRef.current);
      }
    };
  }, []);

  const isZenMode = permissionMode === "zen";
  const effectiveShowAll = showAllOverride ?? isZenMode;
  const activeTreeRoot = browseRoot || cwd;
  const usingCustomTree = Boolean(browseRoot || effectiveShowAll);
  const customTree =
    customTreeState &&
    customTreeState.cwd === cwd &&
    customTreeState.root === activeTreeRoot &&
    customTreeState.showAll === effectiveShowAll
      ? customTreeState.nodes
      : null;
  const displayedTreeNodes = usingCustomTree ? (customTree ?? fileTree) : fileTree;
  const parentTreeDir = useMemo(() => getParentDirectoryPath(activeTreeRoot), [activeTreeRoot]);

  const activeTreeRootRef = useRef(activeTreeRoot);
  activeTreeRootRef.current = activeTreeRoot;
  const usingCustomTreeRef = useRef(usingCustomTree);
  usingCustomTreeRef.current = usingCustomTree;
  const effectiveShowAllRef = useRef(effectiveShowAll);
  effectiveShowAllRef.current = effectiveShowAll;

  useEffect(() => {
    treeOpSeqRef.current += 1;
    expandSeqByPathRef.current.clear();
    setBrowseRootState(null);
    setCustomTreeState(null);
    setCustomTreeLoading(false);
  }, [cwd]);

  useEffect(() => {
    const reqSeq = ++treeOpSeqRef.current;
    const expandSeqMap = expandSeqByPathRef.current;
    expandSeqMap.clear();
    const cleanup = () => {
      treeOpSeqRef.current += 1;
      expandSeqMap.clear();
    };
    if (!usingCustomTree || !activeTreeRoot) {
      setCustomTreeState(null);
      setCustomTreeLoading(false);
      return cleanup;
    }
    const api = getDesktopClient();
    if (typeof api.fsTree !== "function") {
      setCustomTreeLoading(false);
      return cleanup;
    }
    const reqCwd = cwd;
    const reqRoot = activeTreeRoot;
    const reqShowAll = effectiveShowAll;
    const reqWorkspaceEpoch = storeEpochs.workspace;
    setCustomTreeLoading(true);
    void api
      .fsTree({
        root: reqRoot,
        depth: 3,
        includeAll: reqShowAll
      })
      .then((nodes) => {
        if (
          !mountedRef.current ||
          treeOpSeqRef.current !== reqSeq ||
          storeEpochs.workspace !== reqWorkspaceEpoch ||
          useDesktopStore.getState().cwd !== reqCwd ||
          activeTreeRootRef.current !== reqRoot ||
          effectiveShowAllRef.current !== reqShowAll
        ) {
          return;
        }
        setCustomTreeState({
          cwd: reqCwd,
          root: reqRoot,
          showAll: reqShowAll,
          nodes
        });
        setCustomTreeLoading(false);
      })
      .catch(() => {
        // catch-ok: 全量或跨目录文件树枚举失败时恢复加载状态
        if (mountedRef.current && treeOpSeqRef.current === reqSeq) {
          setCustomTreeLoading(false);
        }
      });
    return () => {
      treeOpSeqRef.current += 1;
      expandSeqMap.clear();
    };
  }, [usingCustomTree, activeTreeRoot, effectiveShowAll, cwd]);

  const currentRelPath = activeEditorPath;
  const treeVisible = narrow ? !currentRelPath || browseOnly : showFileTree;
  const toggleTree = () => (narrow ? setBrowseOnly((v) => !v) : setShowFileTree((v) => !v));

  useEffect(() => {
    setBrowseOnly(false);
  }, [currentRelPath, narrow]);

  const hasMemoryDraft = Boolean(currentRelPath && typeof editorDrafts[currentRelPath] === "string");
  const hasLoadFailure = Boolean(
    currentRelPath &&
      !previewFileLoading &&
      !hasMemoryDraft &&
      (editorLoadError || previewFile?.relPath !== currentRelPath)
  );
  const currentDraft =
    hasMemoryDraft && currentRelPath
      ? editorDrafts[currentRelPath]
      : previewFile && previewFile.relPath === currentRelPath
        ? previewFile.content
        : "";

  const isDirty = Boolean(
    currentRelPath && (editorDirty[currentRelPath] || localDirtyPath === currentRelPath)
  );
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
  const fallbackLineCount = useMemo(() => computeFallbackLineCount(currentDraft), [currentDraft]);
  const lineCount = liveDocMetrics?.lineCount ?? fallbackLineCount;
  const draftSizeKb = useMemo(() => computeDraftSizeKb(currentDraft), [currentDraft]);

  const currentLang = currentRelPath ? inferLanguageFromPath(currentRelPath) : undefined;
  const isCurrentHtml = Boolean(currentRelPath && isHtmlFilePath(currentRelPath));
  const canPreviewHtml = Boolean(isCurrentHtml && !isReadOnlyExternal);
  const editorDocKey = `${cwd ?? ""}::${currentAbsPath ?? currentRelPath ?? ""}`;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!menuRef.current?.contains(target) && !menuPopoverRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        moreBtnRef.current?.focus({ preventScroll: true });
      }
    };
    const onResize = () => {
      if (moreBtnRef.current) {
        const rect = moreBtnRef.current.getBoundingClientRect();
        setMenuPos(computeMoreMenuPosition(rect, window.innerWidth, window.innerHeight));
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

  const flashJustSaved = useCallback((durationMs: number) => {
    if (!mountedRef.current) return;
    setJustSaved(true);
    if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
    justSavedTimerRef.current = window.setTimeout(() => {
      justSavedTimerRef.current = null;
      if (mountedRef.current) setJustSaved(false);
    }, durationMs);
  }, []);

  const runEditorSave = useCallback(
    async (targetPath: string, opts?: { force?: boolean; flashMs?: number }) => {
      cmEditorRef.current?.flushDraft();
      const ok = await saveFileEditor(targetPath, opts?.force ? { force: true } : undefined);
      if (!mountedRef.current) return ok;
      if (ok) {
        setLocalDirtyPath((cur) => (cur === targetPath ? null : cur));
        if (opts?.flashMs) flashJustSaved(opts.flashMs);
      }
      return ok;
    },
    [flashJustSaved, saveFileEditor]
  );

  // 自动保存防抖（开启 Auto save 且未发生磁盘冲突时生效，避免冲突后每 800ms 死循环重试）
  useEffect(() => {
    if (!autoSave || !currentRelPath || !isDirty || isReadOnlyFile || editorSaving || hasConflict) return;
    const targetPath = currentRelPath;
    const timer = window.setTimeout(() => void runEditorSave(targetPath, { flashMs: 1200 }), 800);
    return () => window.clearTimeout(timer);
  }, [autoSave, currentDraft, currentRelPath, editorSaving, hasConflict, isDirty, isReadOnlyFile, runEditorSave]);

  const storeDirtyForCurrent = Boolean(currentRelPath && editorDirty[currentRelPath]);
  const prevStoreDirtyRef = useRef<{ path: string | null; dirty: boolean }>({
    path: currentRelPath,
    dirty: storeDirtyForCurrent
  });
  useEffect(() => {
    const prev = prevStoreDirtyRef.current;
    prevStoreDirtyRef.current = { path: currentRelPath, dirty: storeDirtyForCurrent };
    if (currentRelPath && prev.path === currentRelPath && prev.dirty && !storeDirtyForCurrent) {
      setLocalDirtyPath((cur) => (cur === currentRelPath ? null : cur));
    }
  }, [currentRelPath, storeDirtyForCurrent]);

  useEffect(() => {
    setEditorSelection(null);
    setSelectionPopoverPos(null);
    setEditorCtxMenu(null);
    setLocalDirtyPath(null);
    setLiveDocMetrics(null);
  }, [currentRelPath]);

  const handleSave = async () => {
    if (!currentRelPath || isReadOnlyFile || editorSaving) return;
    await runEditorSave(currentRelPath, { flashMs: 1400 });
  };

  const handleReloadFromDisk = async () => {
    if (!currentRelPath) return;
    const targetPath = currentRelPath;
    cmEditorRef.current?.discardPendingDraft();
    setLocalDirtyPath((cur) => (cur === targetPath ? null : cur));
    await openFileEditor(targetPath, {
      ...(activeEditorAbsPath ? { absPath: activeEditorAbsPath } : {}),
      discardDirty: true
    });
    if (mountedRef.current) {
      setReloadEpoch((v) => v + 1);
    }
  };

  const handleForceOverwrite = async () => {
    if (!currentRelPath || isReadOnlyFile || editorSaving) return;
    await runEditorSave(currentRelPath, { force: true, flashMs: 1400 });
  };

  const handlePreviewHtml = async () => {
    if (!currentRelPath || !canPreviewHtml) return;
    const targetPath = currentRelPath;
    if (isDirty && !isReadOnlyFile && !editorSaving) {
      await runEditorSave(targetPath);
    } else {
      cmEditorRef.current?.flushDraft();
    }
    await openPreviewTarget(targetPath).catch(() => undefined);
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
    const cursor = cmEditorRef.current?.getCursorPosition();
    const line =
      explicitLine ??
      editorSelection?.startLine ??
      (cursor && cursor.line > 1 ? cursor.line : activeEditorTargetLine ?? cursor?.line ?? undefined);
    const column =
      explicitLine === undefined && !editorSelection && cursor && cursor.column > 1
        ? cursor.column
        : undefined;
    void openTargetInExternalIde({ path: target, line, column });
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
    const target = resolvePickedFolderOpenTarget(picked, currentRelPath, activeEditorAbsPath);
    await openFileEditor(target.relPath, { absPath: target.absPath });
  };

  const copyToClipboard = (text: string) => {
    if (!text) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
  };

  const quoteSelectionToChat = (sel: EditorSelectionQuote) => {
    quoteToChatAndFocusComposer(sel.quoteText, { reason: "editor-quote" });
    setSelectionPopoverPos(null);
  };

  const handleQuoteCurrentLine = () => {
    if (!currentRelPath) return;
    const fullText = cmEditorRef.current?.getDocText() ?? currentDraft;
    const cursor = cmEditorRef.current?.getCursorPosition();
    const line = cursor?.line ?? activeEditorTargetLine ?? 1;
    const quote = buildCursorLineQuote({
      fullText,
      line,
      filePath: mentionTarget || currentRelPath,
      lang: currentLang
    });
    if (quote) {
      quoteSelectionToChat(quote);
    }
  };

  const sideAskSelection = (sel: EditorSelectionQuote) => {
    openSideChatWithQuote?.(sel.quoteText);
    setSelectionPopoverPos(null);
  };

  const syncDomPreviewSelection = (clientX?: number, clientY?: number) => {
    if (typeof window === "undefined" || !currentRelPath) return;
    const sel = window.getSelection();
    if (
      !sel ||
      sel.isCollapsed ||
      !previewRef.current?.contains(sel.anchorNode) ||
      !previewRef.current.contains(sel.focusNode)
    ) {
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
    const reqSeq = treeOpSeqRef.current;
    const reqCwd = cwd;
    const reqRoot = activeTreeRoot;
    const reqUsingCustom = usingCustomTree;
    const reqShowAll = effectiveShowAll;
    const reqWorkspaceEpoch = storeEpochs.workspace;
    const reqFileTreeEpoch = storeEpochs.fileTreeRefresh;
    const normRelPath = relPath.replace(/\\/g, "/");
    const pathSeq = (expandSeqByPathRef.current.get(normRelPath) ?? 0) + 1;
    expandSeqByPathRef.current.set(normRelPath, pathSeq);

    void api
      .fsTree({
        root: reqRoot,
        relPath,
        depth: 2,
        includeAll: reqShowAll
      })
      .then((children) => {
        if (
          !mountedRef.current ||
          treeOpSeqRef.current !== reqSeq ||
          expandSeqByPathRef.current.get(normRelPath) !== pathSeq ||
          storeEpochs.workspace !== reqWorkspaceEpoch ||
          (!reqUsingCustom && storeEpochs.fileTreeRefresh !== reqFileTreeEpoch) ||
          useDesktopStore.getState().cwd !== reqCwd ||
          activeTreeRootRef.current !== reqRoot ||
          usingCustomTreeRef.current !== reqUsingCustom ||
          effectiveShowAllRef.current !== reqShowAll
        ) {
          return;
        }
        if (reqUsingCustom) {
          setCustomTreeState((prev) => {
            const baseNodes =
              prev && prev.cwd === reqCwd && prev.root === reqRoot && prev.showAll === reqShowAll
                ? prev.nodes
                : useDesktopStore.getState().fileTree;
            return {
              cwd: reqCwd,
              root: reqRoot,
              showAll: reqShowAll,
              nodes: mergeTreeChildren(baseNodes, relPath, children)
            };
          });
        } else {
          useDesktopStore.setState((state) => {
            if (state.cwd !== reqCwd) return state;
            return {
              fileTree: mergeTreeChildren(state.fileTree, relPath, children)
            };
          });
        }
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

  const handleRefreshTree = () => {
    const reqSeq = ++treeOpSeqRef.current;
    expandSeqByPathRef.current.clear();
    if (usingCustomTree && activeTreeRoot) {
      const api = getDesktopClient();
      if (typeof api.fsTree !== "function") return;
      const reqCwd = cwd;
      const reqRoot = activeTreeRoot;
      const reqShowAll = effectiveShowAll;
      const reqWorkspaceEpoch = storeEpochs.workspace;
      setCustomTreeLoading(true);
      void api
        .fsTree({ root: reqRoot, depth: 3, includeAll: reqShowAll })
        .then((nodes) => {
          if (
            !mountedRef.current ||
            treeOpSeqRef.current !== reqSeq ||
            storeEpochs.workspace !== reqWorkspaceEpoch ||
            useDesktopStore.getState().cwd !== reqCwd ||
            activeTreeRootRef.current !== reqRoot ||
            effectiveShowAllRef.current !== reqShowAll
          ) {
            return;
          }
          setCustomTreeState({
            cwd: reqCwd,
            root: reqRoot,
            showAll: reqShowAll,
            nodes
          });
          setCustomTreeLoading(false);
        })
        .catch(() => {
          // catch-ok: 刷新目录失败时清除加载中状态
          if (mountedRef.current && treeOpSeqRef.current === reqSeq) {
            setCustomTreeLoading(false);
          }
        });
    } else {
      void refreshFileTree();
    }
  };

  const treeRootBaseName = useMemo(() => extractPathBaseName(activeTreeRoot), [activeTreeRoot]);

  const externalTreeTargetRoot = useMemo(
    () => resolveExternalTreeTargetRoot(isReadOnlyExternal, previewFile?.resolvedRoot, activeTreeRoot),
    [isReadOnlyExternal, previewFile?.resolvedRoot, activeTreeRoot]
  );

  const externalTreeBaseName = useMemo(
    () => extractPathBaseName(externalTreeTargetRoot),
    [externalTreeTargetRoot]
  );

  const cycleTreePos = () => {
    setFileTreePos(cycleFileTreePosition);
  };

  const toggleMoreMenu = (rect: { bottom: number; right: number }) => {
    if (menuOpen) {
      setMenuOpen(false);
    } else {
      const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
      const winH = typeof window !== "undefined" ? window.innerHeight : 800;
      setMenuPos(computeMoreMenuPosition(rect, winW, winH));
      setMenuOpen(true);
    }
  };

  return {
    locale, brandTheme, shortcuts, cwd, t, headerSlot, externalIdeSupported, activeIde,
    filesRoot, narrow, treeFilter, setTreeFilter, fileTreePos,
    wordWrap, setWordWrap, autoSave, setAutoSave, tabSize, setTabSize,
    collapseEpoch, setCollapseEpoch, reloadEpoch, menuOpen, setMenuOpen, menuPos, justSaved,
    setLocalDirtyPath, setLiveDocMetrics, setViewModeByPath, browseRoot, setBrowseRoot, setShowAllOverride,
    editorSelection, setEditorSelection, selectionPopoverPos, setSelectionPopoverPos, editorCtxMenu, setEditorCtxMenu,
    menuRef, menuPopoverRef, moreBtnRef, cmEditorRef, previewRef,
    isZenMode, effectiveShowAll, activeTreeRoot, displayedTreeNodes, parentTreeDir,
    treeLoading, customTreeLoading, editorDirty, editorSaving, editorLoadError, editorLoadErrorKind,
    activeEditorAbsPath, activeEditorTargetLine, activeEditorJumpEpoch, previewFile, previewFileLoading,
    currentRelPath, treeVisible, toggleTree, hasLoadFailure, currentDraft, isDirty, hasConflict,
    isBinary, isTruncated, isReadOnlyExternal, hasRichMedia, dualModeKind, viewMode, isReadOnlyFile,
    currentAbsPath, mentionTarget, lineCount, draftSizeKb, currentLang, canPreviewHtml, editorDocKey,
    treeRootBaseName, externalTreeTargetRoot, externalTreeBaseName,
    openFileEditor, setEditorDraft, saveFileEditor, setCommandPaletteOpen, openSettingsAt,
    mentionFileInChatAndFocusComposer, handleSave, handleReloadFromDisk, handleForceOverwrite, handlePreviewHtml,
    handleRevealInFolder, handleOpenSystemDefault, handleOpenInExternalIde, handleOneClickAuthorizeAndOpen,
    handlePickFolderAndOpen, copyToClipboard, quoteSelectionToChat, handleQuoteCurrentLine, sideAskSelection,
    syncDomPreviewSelection, handleExpandTreeDir, handleSelectTreeFile, handleRefreshTree, cycleTreePos, toggleMoreMenu
  };
}
