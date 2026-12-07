import React from "react";
import type { SlashCommandItem } from "@shared/protocol";
import { createTranslator, type Locale, useT } from "../../lib/i18n";

function toSlashLocale(localeOrIsZh: boolean | Locale): Locale {
  if (localeOrIsZh === "en" || localeOrIsZh === false) return "en";
  return "zh";
}

/** 生成内置斜杠命令清单 */
export function getBuiltinSlashCommands(localeOrIsZh: boolean | Locale): SlashCommandItem[] {
  const t = createTranslator(toSlashLocale(localeOrIsZh));
  return [
    {
      name: "code-review",
      description: t("ccs.composer.slashCodeReview"),
      source: "builtin"
    },
    {
      name: "ultrareview",
      description: t("ccs.composer.slashUltrareview"),
      source: "builtin"
    },
    {
      name: "compact",
      description: t("ccs.composer.slashCompact"),
      source: "builtin"
    },
    {
      name: "plan",
      description: t("ccs.composer.slashPlan"),
      source: "builtin"
    },
    {
      name: "swarm",
      description: t("ccs.composer.slashSwarm"),
      source: "builtin"
    }
  ];
}

export type ParsedSwarmSlashCommand =
  | { matched: false }
  | { matched: true; openOnly: boolean; promptText: string; promptPrefix?: string };

/**
 * 解析输入框中的 `/swarm` 斜杠指令：
 * - 纯 `/swarm` 仅打开 Swarm 蜂巢面板；
 * - `/swarm <任务描述>` 自动打开 Swarm UI 并注入多智能体小蜜蜂编排提示触发协作。
 */
export function parseSwarmSlashCommand(rawText: string, localeOrIsZh: boolean | Locale): ParsedSwarmSlashCommand {
  const trimmed = rawText.trim();
  const match = /^\/swarm(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return { matched: false };

  const taskText = (match[1] ?? "").trim();
  if (!taskText) {
    return { matched: true, openOnly: true, promptText: "" };
  }

  const promptPrefix = createTranslator(toSlashLocale(localeOrIsZh))("ccs.composer.swarmPromptPrefix");

  return {
    matched: true,
    openOnly: false,
    promptText: taskText,
    promptPrefix
  };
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
  const t = useT(locale);
  if (!open) return null;

  return (
    <div
      className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <div className="max-h-56 overflow-y-auto p-1">
        {commands.length === 0 ? (
          <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
            {t("noMatches")}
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
