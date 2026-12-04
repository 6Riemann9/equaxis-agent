import React from "react";
import type { SlashCommandItem } from "@shared/protocol";
import { type Locale, translate } from "../../lib/i18n";

/** 生成内置斜杠命令清单 */
export function getBuiltinSlashCommands(isZh: boolean): SlashCommandItem[] {
  return [
    {
      name: "code-review",
      description: isZh ? "审查工作区 Git 变更并提出改进建议" : "Review workspace Git diff",
      source: "builtin"
    },
    {
      name: "ultrareview",
      description: isZh
        ? "深度多维度代码审查（逻辑、并发、安全与性能）"
        : "Deep multi-angle review for bugs, security & performance",
      source: "builtin"
    },
    {
      name: "compact",
      description: isZh
        ? "压缩当前会话历史释放上下文窗口"
        : "Compact active conversation context",
      source: "builtin"
    },
    {
      name: "plan",
      description: isZh ? "切换到只读规划模式" : "Switch to read-only Plan mode",
      source: "builtin"
    }
  ];
}

/** 合并内置与运行时斜杠命令（按名称去重） */
export function mergeSlashCommands(
  builtin: SlashCommandItem[],
  custom: SlashCommandItem[]
): SlashCommandItem[] {
  const merged = [...builtin];
  for (const cmd of custom) {
    if (!merged.some((b) => b.name === cmd.name)) {
      merged.push(cmd);
    }
  }
  return merged;
}

/** 按关键字过滤斜杠命令（最多返回 10 条） */
export function filterSlashCommands(
  commands: SlashCommandItem[],
  query: string
): SlashCommandItem[] {
  const q = query.toLowerCase();
  return commands
    .filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
    .slice(0, 10);
}

export interface ComposerSlashMenuProps {
  open: boolean;
  commands: SlashCommandItem[];
  selectedIdx: number;
  locale: Locale;
  onSelectCommand: (name: string) => void;
}

/** / 触发的斜杠命令选择弹层 */
export const ComposerSlashMenu: React.FC<ComposerSlashMenuProps> = ({
  open,
  commands,
  selectedIdx,
  locale,
  onSelectCommand
}) => {
  if (!open) return null;

  return (
    <div
      className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <div className="max-h-56 overflow-y-auto p-1">
        {commands.length === 0 ? (
          <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
            {translate(locale, "noMatches")}
          </div>
        ) : (
          commands.map((cmd, idx) => (
            <button
              key={cmd.name}
              type="button"
              onClick={() => onSelectCommand(cmd.name)}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                idx === selectedIdx
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="min-w-0">
                <div className="font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                  /{cmd.name}
                </div>
                <div className="truncate text-[11px] text-[var(--text-muted)]">
                  {cmd.description}
                </div>
              </div>
              <span className="shrink-0 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                {cmd.source}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  );
};
