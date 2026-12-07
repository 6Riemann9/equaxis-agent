import React from "react";
import type { ChatFileTarget } from "../lib/chat-file-links";
import { translate } from "../lib/i18n";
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
  const isZh = locale === "zh";

  if (target.isHtml) {
    return (
      <span className="inline-flex max-w-full items-center overflow-hidden rounded-md bg-[var(--bg-elevated)]/85 align-middle font-mono text-[12px]">
        <button
          type="button"
          onClick={() => void openPreviewTarget(target.relPath).catch(() => undefined)}
          title={isZh ? `在 Preview 中预览 ${target.relPath}` : `Preview ${target.relPath}`}
          className="inline-flex min-w-0 items-center gap-1.5 px-1.5 py-0.5 text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
        >
          <NerdPreviewGlobeIcon className="h-3 w-3 shrink-0" />
          <span className="truncate">{label ?? target.displayText}</span>
        </button>
        <button
          type="button"
          onClick={() => void openFileEditor(target.relPath)}
          aria-label={translate(locale, "a11y.openFileInFiles", { path: target.relPath })}
          title={translate(locale, "a11y.openFileInFiles", { path: target.relPath })}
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
      onClick={() => void openFileEditor(target.relPath)}
      title={isZh ? `在 Files 中打开 ${target.relPath}` : `Open ${target.relPath} in Files`}
      className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-[var(--bg-elevated)]/85 px-1.5 py-0.5 align-middle font-mono text-[12px] text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
    >
      <NerdFileIcon fileName={target.relPath} className="h-3 w-3 shrink-0" />
      <span className="truncate">{label ?? target.displayText}</span>
    </button>
  );
};
