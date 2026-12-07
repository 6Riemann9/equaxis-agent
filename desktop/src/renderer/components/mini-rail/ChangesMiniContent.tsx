import React from "react";
import type { GitDiffFile } from "@shared/protocol";
import { splitPathDisplay } from "../../lib/mini-pane-layout";

export const ChangesMiniContent: React.FC<{
  files: GitDiffFile[];
  addedCount: number;
  removedCount: number;
  isZh: boolean;
  expandedPath: string | null;
  onToggleExpandPath: (filePath: string) => void;
  onRestore: () => void;
}> = ({
  files,
  addedCount,
  removedCount,
  isZh,
  expandedPath,
  onToggleExpandPath,
  onRestore
}) => {
  const statusTag = (status: GitDiffFile["status"]) => {
    switch (status) {
      case "added":
        return { letter: "A", cls: "text-[var(--diff-add-text)]" };
      case "deleted":
        return { letter: "D", cls: "text-[var(--diff-del-text)]" };
      case "renamed":
        return { letter: "R", cls: "text-[var(--accent-primary)]" };
      default:
        return { letter: "M", cls: "text-[var(--status-warn)]" };
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col p-2 text-[11px]">
      {files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[var(--text-muted)]">
          {isZh ? "工作区干净，暂无未提交改动" : "Working tree clean"}
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
          {files.map((file) => {
            const { name, dir } = splitPathDisplay(file.path);
            const tag = statusTag(file.status);
            const isExpanded = expandedPath === file.path;
            const snippetLines = isExpanded
              ? file.hunks.flatMap((h) => h.lines).slice(0, 10)
              : [];

            return (
              <div key={file.path} className="space-y-1">
                <button
                  type="button"
                  onClick={() => onToggleExpandPath(file.path)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left transition-colors ${
                    isExpanded
                      ? "bg-[var(--bg-active)]"
                      : "bg-[var(--bg-surface)]/80 hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className={`shrink-0 font-mono text-[10px] font-semibold ${tag.cls}`}>
                      {tag.letter}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-1.5">
                        <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                          {name}
                        </span>
                        {dir && (
                          <span className="truncate font-mono text-[9.5px] text-[var(--text-muted)]">
                            {dir}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] tabular-nums">
                    <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                    <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                  </span>
                </button>

                {isExpanded && (
                  <div className="overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px]">
                    {file.binary ? (
                      <div className="px-2 py-1.5 text-[var(--text-muted)]">
                        {isZh ? "二进制文件，请展开 Diff 查看" : "Binary file — open full diff"}
                      </div>
                    ) : snippetLines.length === 0 ? (
                      <div className="px-2 py-1.5 text-[var(--text-muted)]">
                        {isZh ? "暂无内联片段预览" : "No inline hunk lines"}
                      </div>
                    ) : (
                      <div className="max-h-[118px] overflow-x-auto overflow-y-auto py-0.5 font-mono leading-[1.4]">
                        {snippetLines.map((line, idx) => {
                          const rowBg =
                            line.type === "add"
                              ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]"
                              : line.type === "del"
                                ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]"
                                : "text-[var(--text-secondary)]";
                          const marker = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                          const lineNo = line.newLine ?? line.oldLine ?? "";
                          return (
                            <div key={idx} className={`flex whitespace-pre px-1.5 ${rowBg}`}>
                              <span className="mr-1.5 w-6 shrink-0 select-none text-right text-[9.5px] text-[var(--text-muted)]">
                                {lineNo}
                              </span>
                              <span className="mr-1 select-none">{marker}</span>
                              <span className="min-w-0 flex-1">{line.content}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div className="flex items-center justify-end border-t border-[var(--border-subtle)]/70 px-2 py-0.5">
                      <button
                        type="button"
                        onClick={onRestore}
                        className="text-[10px] font-medium text-[var(--accent-primary)] hover:underline"
                      >
                        {isZh ? "在 Diff 中查看" : "Open in Diff"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-1.5 flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/60 pt-1 text-[10.5px] text-[var(--text-muted)]">
        <span className="truncate font-mono tabular-nums">
          {isZh ? `${files.length} 文件` : `${files.length} files`} ·{" "}
          <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
          <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
        </span>
        <button
          type="button"
          onClick={onRestore}
          className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline"
        >
          {isZh ? "展开 Diff" : "Full diff"}
        </button>
      </div>
    </div>
  );
};
