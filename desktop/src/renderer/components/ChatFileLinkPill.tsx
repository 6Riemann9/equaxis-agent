import React from "react";
import { FileCode2, Globe } from "lucide-react";
import type { ChatFileTarget } from "../lib/chat-file-links";
import { useDesktopStore } from "../store/useDesktopStore";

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
      <span className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-[var(--accent-primary)]/35 bg-[var(--bg-elevated)] align-middle font-mono text-[12px]">
        <button
          type="button"
          onClick={() => void openPreviewTarget(target.relPath).catch(() => undefined)}
          title={isZh ? `在 Preview 中预览 ${target.relPath}` : `Preview ${target.relPath}`}
          className="inline-flex min-w-0 items-center gap-1 px-1.5 py-0.5 text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
        >
          <Globe className="h-3 w-3 shrink-0" />
          <span className="truncate">{label ?? target.displayText}</span>
        </button>
        <button
          type="button"
          onClick={() => void openFileEditor(target.relPath)}
          title={isZh ? `在 Files 编辑器中打开 ${target.relPath}` : `Open ${target.relPath} in Files`}
          className="inline-flex shrink-0 items-center border-l border-[var(--border-subtle)] px-1 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <FileCode2 className="h-3 w-3" />
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void openFileEditor(target.relPath)}
      title={isZh ? `在 Files 中打开 ${target.relPath}` : `Open ${target.relPath} in Files`}
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 align-middle font-mono text-[12px] text-[var(--accent-primary)] transition-colors hover:border-[var(--accent-primary)]/45 hover:bg-[var(--accent-soft)]"
    >
      <FileCode2 className="h-3 w-3 shrink-0" />
      <span className="truncate">{label ?? target.displayText}</span>
    </button>
  );
};
