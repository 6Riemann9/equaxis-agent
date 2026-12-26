import { joinWorkspaceAbsPath } from "../../lib/chat-file-links";

export const FILES_EDITOR_PREFS_STORAGE_KEY = "equaxis.desktop.filesEditorPrefs.v1";

export type FileTreePosition = "auto" | "left" | "right";

export interface FilesEditorPrefs {
  showFileTree: boolean;
  fileTreePos: FileTreePosition;
  wordWrap: boolean;
  autoSave: boolean;
  tabSize: 2 | 4;
}

export function readFilesEditorPrefs(): FilesEditorPrefs {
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
      fileTreePos:
        p.fileTreePos === "left" || p.fileTreePos === "right" || p.fileTreePos === "auto"
          ? p.fileTreePos
          : "auto",
      wordWrap: Boolean(p.wordWrap),
      autoSave: Boolean(p.autoSave),
      tabSize: p.tabSize === 4 ? 4 : 2
    };
  } catch {
    return defaults;
  }
}

export function writeFilesEditorPrefs(prefs: FilesEditorPrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(FILES_EDITOR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // catch-ok: 忽略 localStorage 存储配额或隐私模式受限异常，编辑器偏好仅保持内存生效
  }
}

export function cycleFileTreePosition(prev: FileTreePosition): FileTreePosition {
  return prev === "auto" ? "left" : prev === "left" ? "right" : "auto";
}

export function extractPathBaseName(targetPath: string | null | undefined): string {
  const clean = String(targetPath ?? "").trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

export function resolveExternalTreeTargetRoot(
  isReadOnlyExternal: boolean,
  resolvedRoot: string | undefined,
  activeTreeRoot: string | null | undefined
): string | null {
  if (!isReadOnlyExternal || !resolvedRoot) return null;
  const resolvedNorm = resolvedRoot.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const activeNorm = String(activeTreeRoot ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return resolvedNorm && resolvedNorm !== activeNorm ? resolvedRoot : null;
}

export function resolvePickedFolderOpenTarget(
  pickedDir: string,
  currentRelPath: string,
  activeEditorAbsPath: string | null
): { relPath: string; absPath: string } {
  const pickedSlash = pickedDir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const absSlash = (activeEditorAbsPath || "").trim().replace(/\\/g, "/");
  const isWinPicked = /^[A-Za-z]:\//.test(pickedSlash);
  const absInsidePicked = Boolean(
    absSlash &&
      (isWinPicked
        ? absSlash.toLowerCase().startsWith(`${pickedSlash.toLowerCase()}/`)
        : absSlash.startsWith(`${pickedSlash}/`))
  );
  if (absInsidePicked && activeEditorAbsPath) {
    return { relPath: currentRelPath, absPath: activeEditorAbsPath };
  }
  const cleanRel = currentRelPath.replace(/^[\\/]+/, "");
  const isAbsRel = /^[A-Za-z]:[/\\]/.test(currentRelPath) || currentRelPath.startsWith("/");
  const effectiveRel = isAbsRel ? cleanRel.split(/[/\\]/).filter(Boolean).pop() || cleanRel : cleanRel;
  return {
    relPath: effectiveRel,
    absPath: joinWorkspaceAbsPath(pickedDir, effectiveRel)
  };
}

export function computeMoreMenuPosition(
  rect: { bottom: number; right: number },
  winW: number,
  winH: number
): { top: number; left: number } {
  return {
    top: Math.max(8, Math.min(rect.bottom + 6, winH - 260)),
    left: Math.max(8, Math.min(rect.right - 240, winW - 248))
  };
}

export function computeFallbackLineCount(content: string): number {
  return content ? content.split("\n").length : 1;
}

export function computeDraftSizeKb(content: string): string {
  return (new TextEncoder().encode(content).length / 1024).toFixed(1);
}

export interface EditorDraftFlushLiveState {
  cwd: string;
  activeEditorPath: string | null;
  previewFile: { relPath: string } | null;
  previewFileLoading: boolean;
  editorDrafts: Record<string, string>;
  editorDirty: Record<string, boolean>;
}

/** 判定编辑器防抖/卸载草稿回写是否应生效，拦截跨工作区串写与 discardGitFile 后的脏稿复活 */
export function shouldAcceptEditorDraftFlush(params: {
  boundPath: string;
  boundCwd?: string | null;
  liveState: EditorDraftFlushLiveState;
}): boolean {
  const { boundPath, boundCwd, liveState } = params;
  if (!boundPath) return false;
  if (boundCwd && liveState.cwd !== boundCwd) return false;
  const normBound = boundPath.replace(/\\/g, "/");
  const normActive = liveState.activeEditorPath?.replace(/\\/g, "/") ?? "";
  const isDiscardedActiveFile =
    normActive === normBound &&
    liveState.previewFile === null &&
    !liveState.previewFileLoading &&
    liveState.editorDrafts[boundPath] === undefined &&
    !liveState.editorDirty[boundPath];
  return !isDiscardedActiveFile;
}
