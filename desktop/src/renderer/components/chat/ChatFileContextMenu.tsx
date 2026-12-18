import React from "react";
import {
  AtSign,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  Globe
} from "lucide-react";
import { appendMentionAttachment } from "../../lib/composer-attachments";
import { getDesktopClient } from "../../lib/client";
import { openTargetInExternalIde } from "../../lib/external-ide";
import { useT, type Locale } from "../../lib/i18n";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { useDesktopStore } from "../../store/useDesktopStore";

export interface ChatContextMenuFileTarget {
  relPath: string;
  absPath: string;
  displayText: string;
  isHtml: boolean;
  isExternal: boolean;
  line?: number;
}

export interface ChatFileContextMenuActions {
  onPreviewInPane: (target: ChatContextMenuFileTarget) => void;
  onOpenAppPreview?: (target: ChatContextMenuFileTarget) => void;
  onRevealInFolder?: (target: ChatContextMenuFileTarget) => void;
  onOpenInIde?: (target: ChatContextMenuFileTarget) => void;
  onOpenSystemDefault?: (target: ChatContextMenuFileTarget) => void;
  onInsertMention: (target: ChatContextMenuFileTarget) => void;
  onCopyPath: (text: string) => void;
}

/** 构造对话内文件右键菜单共享执行器，统一处理剪贴板、@引用 与 Electron 失败反馈 */
export function buildDefaultChatFileMenuActions(
  copyText: (text: string) => void
): ChatFileContextMenuActions {
  return {
    onPreviewInPane: (target) => {
      void useDesktopStore
        .getState()
        .openFileEditor(target.relPath, { absPath: target.absPath || undefined, line: target.line });
    },
    onOpenAppPreview: (target) => {
      if (target.isHtml && !target.isExternal) {
        void useDesktopStore.getState().openPreviewTarget(target.relPath).catch((err) => {
          useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
        });
      }
    },
    onRevealInFolder: (target) => {
      const api = getDesktopClient();
      if (!api.isElectron || !target.absPath || typeof api.openPath !== "function") return;
      void api.openPath(target.absPath, { mode: "reveal" }).catch((err) => {
        useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
      });
    },
    onOpenInIde: (target) => {
      const targetPath = target.absPath || target.relPath;
      if (!targetPath) return;
      void openTargetInExternalIde({ path: targetPath, line: target.line });
    },
    onOpenSystemDefault: (target) => {
      const api = getDesktopClient();
      if (!api.isElectron || !target.absPath || typeof api.openPath !== "function") return;
      void api.openPath(target.absPath, { mode: "open" }).catch((err) => {
        useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
      });
    },
    onInsertMention: (target) => {
      const mentionPath = target.isExternal && target.absPath ? target.absPath : target.relPath;
      useDesktopStore.getState().setComposerAttachments((prev) => appendMentionAttachment(prev, mentionPath));
    },
    onCopyPath: copyText
  };
}

function getDisplayBasename(target: ChatContextMenuFileTarget): string {
  const source = target.absPath || target.relPath || target.displayText;
  const parts = source.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || source;
}

/**
 * 对话消息内文件链接的专属右键上下文菜单。
 */
export const ChatFileContextMenu: React.FC<{
  target: ChatContextMenuFileTarget;
  left: number;
  top: number;
  locale: Locale;
  isElectron?: boolean;
  menuRef?: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  actions: ChatFileContextMenuActions;
}> = ({ target, left, top, locale, isElectron, menuRef, onClose, actions }) => {
  const t = useT(locale);
  const canUseElectronOpen = Boolean(
    (isElectron ?? (typeof window !== "undefined" && Boolean(getDesktopClient().isElectron))) &&
      target.absPath
  );
  const basename = getDisplayBasename(target);
  const itemCls =
    "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]";

  return (
    <div
      ref={menuRef}
      role="menu"
      data-testid="chat-file-context-menu"
      style={{
        position: "fixed",
        left: `${left}px`,
        top: `${top}px`,
        boxShadow: "var(--shadow-popover)"
      }}
      className="z-50 w-[272px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-primary)]"
    >
      <div className="mb-1 border-b border-[var(--border-subtle)] px-2.5 pt-1 pb-1.5">
        <div className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
          {basename}
        </div>
        {target.isExternal && target.absPath && (
          <div
            title={target.absPath}
            className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]"
          >
            {target.absPath}
          </div>
        )}
      </div>

      <button
        type="button"
        role="menuitem"
        data-testid="chat-file-ctx-preview"
        onClick={() => {
          actions.onPreviewInPane(target);
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <Eye className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("ccs.chat.fileCtxPreviewInPane")}</span>
        </span>
      </button>

      {target.isHtml && !target.isExternal && actions.onOpenAppPreview && (
        <button
          type="button"
          role="menuitem"
          data-testid="chat-file-ctx-app-preview"
          onClick={() => {
            actions.onOpenAppPreview!(target);
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <Globe className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("ccs.chat.fileCtxOpenAppPreview")}</span>
          </span>
        </button>
      )}

      {canUseElectronOpen && actions.onRevealInFolder && (
        <button
          type="button"
          role="menuitem"
          data-testid="chat-file-ctx-reveal"
          onClick={() => {
            actions.onRevealInFolder!(target);
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <FolderOpen className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("ccs.chat.fileCtxRevealInFolder")}</span>
          </span>
        </button>
      )}

      {canUseElectronOpen && actions.onOpenInIde && (
        <button
          type="button"
          role="menuitem"
          data-testid="chat-file-ctx-open-ide"
          onClick={() => {
            actions.onOpenInIde!(target);
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <Code2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("ccs.chat.fileCtxOpenInIde")}</span>
          </span>
        </button>
      )}

      {canUseElectronOpen && actions.onOpenSystemDefault && (
        <button
          type="button"
          role="menuitem"
          data-testid="chat-file-ctx-open-default"
          onClick={() => {
            actions.onOpenSystemDefault!(target);
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <ExternalLink className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("ccs.chat.fileCtxOpenSystemDefault")}</span>
          </span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        data-testid="chat-file-ctx-mention"
        onClick={() => {
          actions.onInsertMention(target);
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <AtSign className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("ccs.chat.fileCtxInsertMention")}</span>
        </span>
        <span className="font-mono text-[11px] text-[var(--text-muted)]">@</span>
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      {target.absPath && (
        <button
          type="button"
          role="menuitem"
          data-testid="chat-file-ctx-copy-abs"
          onClick={() => {
            actions.onCopyPath(target.absPath);
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("ccs.chat.fileCtxCopyAbsPath")}</span>
          </span>
        </button>
      )}

      {!target.isExternal && target.relPath && (
        <button
          type="button"
          role="menuitem"
          data-testid="chat-file-ctx-copy-rel"
          onClick={() => {
            actions.onCopyPath(target.relPath);
            onClose();
          }}
          className={itemCls}
        >
          <span className="flex items-center gap-2">
            <Copy className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("ccs.chat.fileCtxCopyRelPath")}</span>
          </span>
        </button>
      )}
    </div>
  );
};
