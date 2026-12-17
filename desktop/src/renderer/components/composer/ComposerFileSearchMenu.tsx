import React, { useEffect, useRef } from "react";
import type { FileSearchMatch } from "@shared/protocol";
import { type Locale, translate } from "../../lib/i18n";
import { NerdFileIcon } from "../NerdIcons";

export interface ComposerFileSearchMenuProps {
  open: boolean;
  query: string;
  matches: FileSearchMatch[];
  elapsedMs: number;
  selectedIdx: number;
  locale: Locale;
  loading?: boolean;
  onSelectMatch: (relPath: string) => void;
}

/** @ 触发的 Rust 模糊文件检索弹层 */
export const ComposerFileSearchMenu: React.FC<ComposerFileSearchMenuProps> = ({
  open,
  query,
  matches,
  elapsedMs,
  selectedIdx,
  locale,
  loading = false,
  onSelectMatch
}) => {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (!open) return;
    const activeEl = itemRefs.current[selectedIdx];
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, selectedIdx, matches.length]);
  if (!open) return null;

  return (
    <div
      role="listbox"
      className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-xl overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
        <span className="font-mono text-[var(--text-primary)]">@{query || "..."}</span>
        <span className="tabular-nums font-mono text-[10.5px] text-[var(--accent-primary)]">
          {translate(locale, "rustSearchTiming")}: {elapsedMs.toFixed(1)}ms · {matches.length}{" "}
          {translate(locale, "matchesCount")}
        </span>
      </div>
      <div className="max-h-56 overflow-y-auto p-1">
        {matches.length === 0 ? (
          <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
            {loading ? translate(locale, "ccs.composer.loading") : translate(locale, "noMatches")}
          </div>
        ) : (
          matches.map((m, idx) => (
            <button
              key={m.relPath}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              data-selected={idx === selectedIdx ? "true" : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelectMatch(m.relPath)}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-mono text-[11.5px] transition-colors ${
                idx === selectedIdx
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="flex items-center gap-2 truncate">
                <NerdFileIcon fileName={m.relPath} className="h-3.5 w-3.5" />
                <span className="truncate">{m.relPath}</span>
              </span>
              <span className="tabular-nums ml-2 shrink-0 text-[10px] text-[var(--text-muted)]">
                {Number(m.score).toFixed(1)}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  );
};
