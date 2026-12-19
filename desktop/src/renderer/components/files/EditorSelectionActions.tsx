import React, { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { AtSign, Code2, Copy, ExternalLink, FolderOpen, MessageSquarePlus, Quote } from "lucide-react";
import type { FileTreeNode } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { clampFloatingPosition } from "../../lib/chat-interactions";
import { type Locale, useT } from "../../lib/i18n";

export interface EditorSelectionQuote {
  text: string;
  startLine: number | null;
  endLine: number | null;
  lineRangeLabel: string | null;
  locationLabel: string;
  quoteText: string;
}

function countLinesBefore(segment: string): number {
  let count = 0;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * 基于文本选区计算精确行号范围并生成带文件路径定位的代码引用块。
 */
export function buildEditorSelectionQuote(params: {
  fullText: string;
  selectionStart: number;
  selectionEnd: number;
  filePath: string;
  lang?: string;
}): EditorSelectionQuote | null {
  const full = String(params.fullText ?? "");
  const start = Math.max(0, Math.min(params.selectionStart, params.selectionEnd));
  const end = Math.max(start, Math.min(full.length, Math.max(params.selectionStart, params.selectionEnd)));
  if (start === end) return null;

  const rawSlice = full.slice(start, end);
  if (!rawSlice.trim()) return null;

  const leadingNewlines = rawSlice.match(/^(?:\r?\n)+/)?.[0] ?? "";
  const effectiveStart = start + leadingNewlines.length;
  const body = rawSlice.slice(leadingNewlines.length).replace(/(?:\r?\n)+$/, "");
  if (!body.trim()) return null;

  const startLine = countLinesBefore(full.slice(0, effectiveStart)) + 1;
  const endLine = startLine + countLinesBefore(body);
  const lineRangeLabel = startLine === endLine ? String(startLine) : `${startLine}-${endLine}`;
  const cleanFilePath = String(params.filePath ?? "").trim() || "file";
  const locationLabel = `${cleanFilePath}:${lineRangeLabel}`;
  const fence = body.includes("```") ? "````" : "```";
  const cleanLang = String(params.lang ?? "").replace(/[^a-zA-Z0-9_+-]/g, "");

  return {
    text: body,
    startLine,
    endLine,
    lineRangeLabel,
    locationLabel,
    quoteText: `${locationLabel}\n${fence}${cleanLang}\n${body}\n${fence}`
  };
}

/**
 * 无选区时按当前 1-based 光标行号捕获整行内容，生成精确 `path:L<n>` 代码引用块。
 */
export function buildCursorLineQuote(params: {
  fullText: string;
  line: number;
  filePath: string;
  lang?: string;
}): EditorSelectionQuote | null {
  const full = String(params.fullText ?? "").replace(/\r\n/g, "\n");
  if (!full || !Number.isFinite(params.line)) return null;
  const lineNo = Math.floor(params.line);
  if (lineNo < 1) return null;

  const lines = full.split("\n");
  if (lineNo > lines.length) return null;

  const body = lines[lineNo - 1] ?? "";
  if (!body.trim()) return null;

  const lineRangeLabel = String(lineNo);
  const cleanFilePath = String(params.filePath ?? "").trim() || "file";
  const locationLabel = `${cleanFilePath}:L${lineNo}`;
  const fence = body.includes("```") ? "````" : "```";
  const cleanLang = String(params.lang ?? "").replace(/[^a-zA-Z0-9_+-]/g, "");

  return {
    text: body,
    startLine: lineNo,
    endLine: lineNo,
    lineRangeLabel,
    locationLabel,
    quoteText: `${locationLabel}\n${fence}${cleanLang}\n${body}\n${fence}`
  };
}

/**
 * 为富文本预览（Markdown / CSV）选区生成带来源文件路径的引用块。
 */
export function buildRichPreviewSelectionQuote(
  selectedText: string,
  filePath: string
): EditorSelectionQuote | null {
  const text = String(selectedText ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return null;
  const cleanFilePath = String(filePath ?? "").trim() || "file";
  const quoted = text.includes("\n")
    ? `${cleanFilePath}\n> ${text.replace(/\n/g, "\n> ")}`
    : `${cleanFilePath}\n> ${text}`;
  return {
    text,
    startLine: null,
    endLine: null,
    lineRangeLabel: null,
    locationLabel: cleanFilePath,
    quoteText: quoted
  };
}

/**
 * 解析目录的上一级父目录路径（兼容 Windows 盘符与 POSIX 路径，根目录返回 null）。
 */
export function getParentDirectoryPath(dirPath: string | null | undefined): string | null {
  const raw = String(dirPath ?? "").trim();
  if (!raw) return null;
  const isWin = /^[A-Za-z]:/.test(raw) || raw.includes("\\");
  const normalized = raw.replace(/[\\/]+$/, "");
  if (!normalized || normalized === "/") return null;
  if (/^[A-Za-z]:$/.test(normalized)) return null;

  const slash = normalized.replace(/\\/g, "/");
  const idx = slash.lastIndexOf("/");
  if (idx < 0) return null;
  if (idx === 0) return "/";
  let parent = slash.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) {
    parent = `${parent}/`;
  }
  return isWin ? parent.replace(/\//g, "\\") : parent;
}

/**
 * 将懒加载得到的子目录节点列表不可变合并到现有文件树指定 `targetRelPath` 下。
 */
export function mergeTreeChildren(
  nodes: readonly FileTreeNode[],
  targetRelPath: string,
  children: readonly FileTreeNode[]
): FileTreeNode[] {
  const targetNorm = String(targetRelPath ?? "").replace(/\\/g, "/");
  return nodes.map((node) => {
    if (node.kind === "dir" && node.relPath.replace(/\\/g, "/") === targetNorm) {
      return { ...node, children: [...children] };
    }
    if (node.kind === "dir" && node.children && node.children.length > 0) {
      return { ...node, children: mergeTreeChildren(node.children, targetNorm, children) };
    }
    return node;
  });
}

function getBasenameLabel(filePath: string): string {
  const parts = String(filePath ?? "").split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

export interface EditorSelectionPopoverProps {
  selection: EditorSelectionQuote;
  left: number;
  top: number;
  locale: Locale;
  onQuote: () => void;
  onSideAsk: () => void;
  onCopy: () => void;
}

/**
 * 文件面板代码/预览选区悬浮工具栏：支持一键引用到对话、旁路提问与复制。
 */
export const EditorSelectionPopover: React.FC<EditorSelectionPopoverProps> = ({
  selection,
  left,
  top,
  locale,
  onQuote,
  onSideAsk,
  onCopy
}) => {
  const t = useT(locale);
  const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
  const winH = typeof window !== "undefined" ? window.innerHeight : 800;
  const pos = clampFloatingPosition({ x: left, y: top }, { width: 320, height: 36 }, { width: winW, height: winH });
  const quoteLabel = selection.lineRangeLabel
    ? t("ccs.files.quoteSelectionLines", { range: selection.lineRangeLabel })
    : t("ccs.files.quoteSelection");

  const node = (
    <div
      role="toolbar"
      aria-label={quoteLabel}
      data-testid="files-selection-popover"
      onMouseDown={(e) => e.preventDefault()}
      style={{
        position: "fixed",
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        boxShadow: "var(--shadow-popover)"
      }}
      className="z-50 inline-flex items-center overflow-hidden rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[11.5px] text-[var(--text-primary)]"
    >
      <button
        type="button"
        data-testid="files-selection-quote-btn"
        onClick={onQuote}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--bg-hover)]"
      >
        <Quote className="h-3 w-3" />
        <span>{quoteLabel}</span>
        <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
          {formatShortcutForDisplay("Mod+L")}
        </kbd>
      </button>
      <span className="h-4 w-px bg-[var(--border-subtle)]" />
      <button
        type="button"
        data-testid="files-selection-side-ask-btn"
        onClick={onSideAsk}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 transition-colors hover:bg-[var(--bg-hover)]"
      >
        <MessageSquarePlus className="h-3 w-3 text-[var(--text-secondary)]" />
        <span>{t("ccs.files.sideAskSelection")}</span>
        <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
          {formatShortcutForDisplay("Mod+E")}
        </kbd>
      </button>
      <span className="h-4 w-px bg-[var(--border-subtle)]" />
      <button
        type="button"
        data-testid="files-selection-copy-btn"
        onClick={onCopy}
        className="inline-flex items-center gap-1 px-2.5 py-1 transition-colors hover:bg-[var(--bg-hover)]"
      >
        <Copy className="h-3 w-3 text-[var(--text-secondary)]" />
        <span>{t("ccs.files.copySelection")}</span>
      </button>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(node, document.body);
  }
  return node;
};

export interface EditorContextMenuProps {
  left: number;
  top: number;
  locale: Locale;
  relPath: string;
  absPath: string | null;
  selection: EditorSelectionQuote | null;
  isElectron?: boolean;
  onClose: () => void;
  onQuoteSelection?: () => void;
  onSideAskSelection?: () => void;
  onCopySelection?: () => void;
  onCopyLocation?: () => void;
  onInsertFileMention: () => void;
  onCopyFilePath: () => void;
  onRevealInFolder?: () => void;
  onOpenInExternalIde?: () => void;
  externalIdeLabel?: string | null;
  onOpenSystemDefault?: () => void;
}

/**
 * 右侧文件编辑器与预览区的专属右键上下文菜单（支持引用选区、旁路提问、@引用、路径复制及系统打开）。
 */
export const EditorContextMenu: React.FC<EditorContextMenuProps> = ({
  left,
  top,
  locale,
  relPath,
  absPath,
  selection,
  isElectron,
  onClose,
  onQuoteSelection,
  onSideAskSelection,
  onCopySelection,
  onCopyLocation,
  onInsertFileMention,
  onCopyFilePath,
  onRevealInFolder,
  onOpenInExternalIde,
  externalIdeLabel,
  onOpenSystemDefault
}) => {
  const t = useT(locale);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useMenuNavigation(menuRef, true, onClose);
  const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
  const winH = typeof window !== "undefined" ? window.innerHeight : 800;
  const pos = clampFloatingPosition(
    { x: left, y: top },
    { width: 256, height: selection ? 280 : 180 },
    { width: winW, height: winH }
  );

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [onClose]);

  const itemCls =
    "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]";
  const headerName = getBasenameLabel(absPath || relPath);
  const headerLabel = selection?.lineRangeLabel ? `${headerName}:${selection.lineRangeLabel}` : headerName;
  const canElectronOpen = Boolean(isElectron && absPath);

  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={headerLabel}
      data-testid="files-editor-context-menu"
      style={{
        position: "fixed",
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        boxShadow: "var(--shadow-popover)"
      }}
      className="z-50 w-64 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-primary)]"
    >
      <div className="mb-1 border-b border-[var(--border-subtle)] px-2.5 pt-1 pb-1.5">
        <div className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
          {headerLabel}
        </div>
      </div>

      {selection && (
        <>
          {onQuoteSelection && (
            <button
              type="button"
              role="menuitem"
              data-testid="files-ctx-quote"
              onClick={() => {
                onQuoteSelection();
                onClose();
              }}
              className={itemCls}
            >
              <span className="flex items-center gap-2">
                <Quote className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>
                  {selection.lineRangeLabel
                    ? t("ccs.files.quoteSelectionLines", { range: selection.lineRangeLabel })
                    : t("ccs.files.quoteSelection")}
                </span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {formatShortcutForDisplay("Mod+L")}
              </span>
            </button>
          )}
          {onSideAskSelection && (
            <button
              type="button"
              role="menuitem"
              data-testid="files-ctx-side-ask"
              onClick={() => {
                onSideAskSelection();
                onClose();
              }}
              className={itemCls}
            >
              <span className="flex items-center gap-2">
                <MessageSquarePlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{t("ccs.files.sideAskSelection")}</span>
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {formatShortcutForDisplay("Mod+E")}
              </span>
            </button>
          )}
          {onCopySelection && (
            <button
              type="button"
              role="menuitem"
              data-testid="files-ctx-copy-selection"
              onClick={() => {
                onCopySelection();
                onClose();
              }}
              className={itemCls}
            >
              <span className="flex items-center gap-2">
                <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{t("ccs.files.copySelection")}</span>
              </span>
            </button>
          )}
          {onCopyLocation && (
            <button
              type="button"
              role="menuitem"
              data-testid="files-ctx-copy-loc"
              onClick={() => {
                onCopyLocation();
                onClose();
              }}
              className={itemCls}
            >
              <span className="flex items-center gap-2">
                <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>
                  {selection.lineRangeLabel ? t("ccs.files.copyPathWithLines") : t("ccs.files.copyFilePath")}
                </span>
              </span>
            </button>
          )}
          <div className="my-1 border-t border-[var(--border-subtle)]" />
        </>
      )}

      <button
        type="button"
        role="menuitem"
        data-testid="files-ctx-mention-file"
        onClick={() => {
          onInsertFileMention();
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <AtSign className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("ccs.chat.fileCtxInsertMention")}</span>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="files-ctx-copy-path"
        onClick={() => {
          onCopyFilePath();
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
          <span>{t("ccs.files.copyFilePath")}</span>
        </span>
      </button>

      {canElectronOpen && onRevealInFolder && (
        <button
          type="button"
          role="menuitem"
          data-testid="files-ctx-reveal"
          onClick={() => {
            onRevealInFolder();
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <FolderOpen className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("ccs.files.revealInFolder")}</span>
          </span>
        </button>
      )}

      {canElectronOpen && onOpenInExternalIde && (
        <button
          type="button"
          role="menuitem"
          data-testid="files-ctx-open-ide"
          onClick={() => {
            onOpenInExternalIde();
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <Code2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>
              {externalIdeLabel
                ? t("ccs.files.openInIdeNamed", { ide: externalIdeLabel })
                : t("ccs.chat.fileCtxOpenInIde")}
            </span>
          </span>
        </button>
      )}

      {canElectronOpen && onOpenSystemDefault && (
        <button
          type="button"
          role="menuitem"
          data-testid="files-ctx-open-default"
          onClick={() => {
            onOpenSystemDefault();
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <ExternalLink className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("ccs.files.openSystemDefault")}</span>
          </span>
        </button>
      )}
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(menuNode, document.body);
  }
  return menuNode;
};
