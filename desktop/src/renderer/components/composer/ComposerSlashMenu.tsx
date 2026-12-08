import React, { useEffect, useRef } from "react";
import type { SlashCommandItem } from "@shared/protocol";
import { createTranslator, type Locale, useT } from "../../lib/i18n";
import { wrapPromptInstruction } from "@shared/prompt-instruction";
import { SlashCommandIcon } from "./SlashCommandPill";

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
      name: "btw",
      description: t("ccs.composer.slashBtw"),
      source: "builtin"
    },
    {
      name: "learn",
      description: t("ccs.composer.slashLearn"),
      source: "builtin"
    },
    {
      name: "grill-me",
      description: t("ccs.composer.slashGrillMe"),
      source: "builtin"
    },
    {
      name: "swarm",
      description: t("ccs.composer.slashSwarm"),
      source: "builtin"
    }
  ];
}

export type ParsedBuiltinActionSlashCommand =
  | { matched: false }
  | { matched: true; kind: "plan"; taskText: string; displayText: string; promptPrefix?: string }
  | { matched: true; kind: "btw"; question: string }
  | { matched: true; kind: "learn" | "grill_me"; promptText: string; displayText: string; promptPrefix: string };

/**
 * 解析 `/plan`、`/btw`、`/learn`、`/grill-me` 等扩展斜杠命令：
 * 保留用户输入原文 `displayText` 用于对话框所见即所得展示，后台模板封装进隐藏 `promptPrefix`。
 */
export function parseBuiltinActionSlashCommand(
  rawText: string,
  localeOrIsZh: boolean | Locale
): ParsedBuiltinActionSlashCommand {
  const trimmed = rawText.trim();
  const planMatch = /^\/plan(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (planMatch) {
    return {
      matched: true,
      kind: "plan",
      taskText: (planMatch[1] ?? "").trim(),
      displayText: trimmed
    };
  }

  const btwMatch = /^\/btw(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (btwMatch) {
    return {
      matched: true,
      kind: "btw",
      question: (btwMatch[1] ?? "").trim()
    };
  }

  const t = createTranslator(toSlashLocale(localeOrIsZh));
  const learnMatch = /^\/learn(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (learnMatch) {
    const extra = (learnMatch[1] ?? "").trim();
    const base = t("ccs.composer.learnPromptTemplate");
    const promptText = extra ? `${base}\n\n${extra}` : base;
    return {
      matched: true,
      kind: "learn",
      promptText,
      displayText: trimmed,
      promptPrefix: wrapPromptInstruction(promptText)
    };
  }

  const grillMatch = /^\/grill-me(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (grillMatch) {
    const extra = (grillMatch[1] ?? "").trim();
    const base = t("ccs.composer.grillMePromptTemplate");
    const promptText = extra ? `${base}\n\n${extra}` : base;
    return {
      matched: true,
      kind: "grill_me",
      promptText,
      displayText: trimmed,
      promptPrefix: wrapPromptInstruction(promptText)
    };
  }

  return { matched: false };
}

export type ParsedSwarmSlashCommand =
  | { matched: false }
  | { matched: true; openOnly: true; promptText: "" }
  | { matched: true; openOnly: false; promptText: string; displayText: string; promptPrefix?: string };

/**
 * 解析输入框中的 `/swarm` 斜杠指令：
 * - 纯 `/swarm` 仅打开 Swarm 蜂巢面板；
 * - `/swarm <任务描述>` 自动打开 Swarm UI 并注入隐藏 `<equaxis_command_instruction>` 编排提示触发协作。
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
    displayText: trimmed,
    promptPrefix: wrapPromptInstruction(promptPrefix)
  };
}

const LEADING_SLASH_COMMAND_RE = /^\/([a-zA-Z][a-zA-Z0-9_.:-]*)(?=\s|$)\s*/;

/**
 * 从文本开头连续提取合法前导斜杠命令与剩余正文；
 * 严格要求命令后为空白或结尾，避免把 `/usr/local/bin` 误拆为命令。
 */
export function extractLeadingSlashCommands(rawText: string): {
  commands: string[];
  body: string;
} {
  if (typeof rawText !== "string" || !rawText) {
    return { commands: [], body: "" };
  }
  const commands: string[] = [];
  let rest = rawText.trimStart();
  while (true) {
    const match = LEADING_SLASH_COMMAND_RE.exec(rest);
    if (!match) break;
    commands.push(match[1]);
    rest = rest.slice(match[0].length);
  }
  return {
    commands,
    body: rest.trim()
  };
}

export interface CompositeSlashCommandResult {
  commands: string[];
  body: string;
  displayText: string;
  isCompactOnly: boolean;
  isBtw: boolean;
  btwQuestion: string;
  switchToPlan: boolean;
  switchPlanOnly: boolean;
  openSwarm: boolean;
  openSwarmOnly: boolean;
  promptPrefix?: string;
}

/**
 * 组合解析任意 1 个或多个前导斜杠命令与正文（兼容多命令叠加与所有内置命令动作）。
 */
export function parseCompositeSlashCommands(
  rawText: string,
  localeOrIsZh: boolean | Locale
): CompositeSlashCommandResult {
  const { commands, body } = extractLeadingSlashCommands(rawText);
  const displayText = [...commands.map((c) => `/${c}`), body].filter(Boolean).join(" ").trim();
  const lowers = commands.map((c) => c.toLowerCase());
  const onlySingle = (name: string) =>
    commands.length === 1 && lowers[0] === name && body.length === 0;

  const isCompactOnly = onlySingle("compact");
  const isBtw = lowers.includes("btw");
  const nonBtwCommands = commands.filter((c) => c.toLowerCase() !== "btw").map((c) => `/${c}`);
  const btwQuestion = [...nonBtwCommands, body].filter(Boolean).join(" ").trim();

  const switchToPlan = lowers.includes("plan");
  const switchPlanOnly = onlySingle("plan");
  const openSwarm = lowers.includes("swarm");
  const openSwarmOnly = onlySingle("swarm");

  const t = createTranslator(toSlashLocale(localeOrIsZh));
  const prefixParts: string[] = [];
  const seenPrefixKinds = new Set<string>();
  for (const lower of lowers) {
    if (seenPrefixKinds.has(lower)) continue;
    if (lower === "swarm") {
      seenPrefixKinds.add(lower);
      prefixParts.push(wrapPromptInstruction(t("ccs.composer.swarmPromptPrefix")));
    } else if (lower === "learn") {
      seenPrefixKinds.add(lower);
      const base = t("ccs.composer.learnPromptTemplate");
      prefixParts.push(wrapPromptInstruction(body ? `${base}\n\n${body}` : base));
    } else if (lower === "grill-me") {
      seenPrefixKinds.add(lower);
      const base = t("ccs.composer.grillMePromptTemplate");
      prefixParts.push(wrapPromptInstruction(body ? `${base}\n\n${body}` : base));
    }
  }

  return {
    commands,
    body,
    displayText,
    isCompactOnly,
    isBtw,
    btwQuestion,
    switchToPlan,
    switchPlanOnly,
    openSwarm,
    openSwarmOnly,
    ...(prefixParts.length > 0 ? { promptPrefix: prefixParts.join("\n\n") } : {})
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

/** 按关键字过滤斜杠命令：空查询返回全部命令，非空时按名称前缀/名称包含/描述包含排序 */
export function filterSlashCommands(
  commands: SlashCommandItem[],
  query: string
): SlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];
  return commands
    .map((cmd, idx) => {
      const name = cmd.name.toLowerCase();
      const desc = cmd.description.toLowerCase();
      const rank = name.startsWith(q)
        ? 0
        : name.includes(q)
          ? 1
          : desc.includes(q)
            ? 2
            : -1;
      return { cmd, idx, rank };
    })
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map((entry) => entry.cmd);
}

export interface ComposerSlashMenuProps {
  open: boolean;
  commands: SlashCommandItem[];
  selectedIdx: number;
  locale: Locale;
  query?: string;
  totalCount?: number;
  onSelectCommand: (name: string) => void;
}

/** / 触发的斜杠命令选择弹层 */
export const ComposerSlashMenu: React.FC<ComposerSlashMenuProps> = ({
  open,
  commands,
  selectedIdx,
  locale,
  query,
  totalCount,
  onSelectCommand
}) => {
  const t = useT(locale);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (!open) return;
    const activeEl = itemRefs.current[selectedIdx];
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, selectedIdx, commands.length]);
  if (!open) return null;

  const trimmedQuery = (query ?? "").trim();
  const countLabel =
    typeof totalCount === "number" && totalCount > commands.length
      ? t("ccs.composer.slashCommandsFilteredCount", {
          matched: commands.length,
          total: totalCount
        })
      : t("ccs.composer.slashCommandsCount", { count: commands.length });

  return (
    <div
      role="listbox"
      className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
        <span className="truncate font-mono text-[var(--text-primary)]">
          {trimmedQuery ? `/${trimmedQuery}` : t("ccs.composer.slashCommands")}
        </span>
        <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-[var(--accent-primary)]">
          {countLabel}
        </span>
      </div>
      <div className="max-h-[min(320px,45vh)] overflow-y-auto p-1">
        {commands.length === 0 ? (
          <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
            {t("noMatches")}
          </div>
        ) : (
          commands.map((cmd, idx) => (
            <button
              key={cmd.name}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              data-selected={idx === selectedIdx ? "true" : undefined}
              onClick={() => onSelectCommand(cmd.name)}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                idx === selectedIdx
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <SlashCommandIcon name={cmd.name} className="h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                    /{cmd.name}
                  </div>
                  <div className="truncate text-[11px] text-[var(--text-muted)]">
                    {cmd.description}
                  </div>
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
