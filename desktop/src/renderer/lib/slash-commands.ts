import { createTranslator, type Locale } from "./i18n";
import { wrapPromptInstruction } from "@shared/prompt-instruction";

export function toSlashLocale(localeOrIsZh: boolean | Locale): Locale {
  if (localeOrIsZh === "en" || localeOrIsZh === false) return "en";
  return "zh";
}

export const LEADING_SLASH_COMMAND_RE = /^\/([a-zA-Z][a-zA-Z0-9_.:-]*)(?=\s|$)\s*/;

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
