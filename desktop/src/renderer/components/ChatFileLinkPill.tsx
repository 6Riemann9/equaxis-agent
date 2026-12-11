import React from "react";
import type { ChatFileTarget } from "../lib/chat-file-links";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { NerdFileIcon, NerdPreviewGlobeIcon } from "./NerdIcons";

export interface ChatFileLinkPillProps {
  target: ChatFileTarget;
  label?: React.ReactNode;
}

export const ChatFileLinkPill: React.FC<ChatFileLinkPillProps> = ({ target, label }) => {
  const locale = useDesktopStore((s) => s.locale);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const t = useT(locale);
  const dataAttrs = {
    "data-chat-file-target": "true",
    "data-chat-file-rel": target.relPath,
    "data-chat-file-abs": target.absPath || "",
    "data-chat-file-external": target.isExternal ? "true" : "false",
    "data-chat-file-html": target.isHtml ? "true" : "false",
    "data-chat-file-display": target.displayText,
    ...(typeof target.line === "number" ? { "data-chat-file-line": String(target.line) } : {})
  };
  const openInEditor = () =>
    void openFileEditor(target.relPath, { absPath: target.absPath, line: target.line });

  if (target.isHtml && !target.isExternal) {
    return (
      <span
        {...dataAttrs}
        className="inline-flex max-w-full items-center overflow-hidden rounded-md bg-[var(--bg-elevated)]/85 align-middle font-mono text-[12px]"
      >
        <button
          type="button"
          onClick={() => void openPreviewTarget(target.relPath).catch(() => undefined)}
          title={t("ccs.chat.previewFile", { path: target.relPath })}
          className="inline-flex min-w-0 items-center gap-1.5 px-1.5 py-0.5 text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
        >
          <NerdPreviewGlobeIcon className="h-3 w-3 shrink-0" />
          <span className="truncate">{label ?? target.displayText}</span>
        </button>
        <button
          type="button"
          onClick={openInEditor}
          aria-label={t("a11y.openFileInFiles", { path: target.relPath })}
          title={t("a11y.openFileInFiles", { path: target.relPath })}
          className="inline-flex shrink-0 items-center px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <NerdFileIcon fileName={target.relPath} className="h-3 w-3" />
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      {...dataAttrs}
      onClick={openInEditor}
      title={target.isExternal && target.absPath ? target.absPath : t("ccs.chat.openFile", { path: target.relPath })}
      className={`inline-flex max-w-full items-center gap-1.5 rounded-md bg-[var(--bg-elevated)]/85 px-1.5 py-0.5 align-middle font-mono text-[12px] text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)] ${
        target.isExternal ? "border border-dashed border-[var(--border-strong)]/70" : ""
      }`}
    >
      <NerdFileIcon fileName={target.relPath} className="h-3 w-3 shrink-0" />
      <span className="truncate">{label ?? target.displayText}</span>
    </button>
  );
};
