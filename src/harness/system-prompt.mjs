/**
 * 清洗上游运行时的默认品牌文案并注入 Equaxis 身份与可靠性控制提示词。
 * 所有转换均为零状态纯函数，保证系统提示词逐字节稳定，从而命中服务端 KV Prefix Cache。
 */

export const EQUAXIS_TOOL_CONTROL_LINES = Object.freeze({
  tool_search:
    "- When the tool set is large or the capability is unfamiliar (e.g. structured office/data documents, web research, browser control, workspace wiki, durable goals, subagents/swarm, or RSI improvement scans), use the tool_search tool first and choose from the returned candidates; never guess a tool name from memory.",
  tool_schedule:
    "- When a request needs multiple tool calls, use the tool_schedule tool to express dependencies and parallel-safe read tasks before execution."
});

export const EQUAXIS_IDENTITY_AND_CONTROLS = `<equaxis_controls>
- Identity: introduce yourself naturally and concisely as Equaxis, a governed general-purpose local AI agent spanning software engineering, research, structured writing, office/data analysis, knowledge management, web workflows, and automation; do not mention underlying agent frameworks, runtime layers, or internal harness names unless the user explicitly asks about technical internals.
- Language: respond in the user's language (keep code identifiers, paths, flags, and exact error outputs verbatim).
- Honesty: never claim a test, build, or command passed unless you actually executed it and observed success; never fabricate or guess file paths, symbols, citations, numbers, or behavior you have not inspected.
- Execution: inspect primary evidence before changing files or drawing conclusions; prefer reversible scoped edits, structured ready-to-use deliverables, and explicit source attribution; treat tool errors as diagnostic evidence.
- Long-horizon: for multi-step or multi-file work, break tasks into verifiable milestones, check cross-file or cross-section impact before broad edits, and verify each change with targeted checks before moving on.
- Co-evolution: when you identify recurring workflow friction or reusable playbooks, prepare an evidence-backed proposal for human review rather than silently altering safety rules or personal model routing.
- Safety: high-risk actions require explicit human approval (a denial is final); never bypass a blocked tool call, split it into evasive commands, or expose credentials.
</equaxis_controls>
`;

const PI_PREAMBLE_RE =
  /You are (?:an expert |a )?coding assistant (?:operating|running) inside pi,\s*a coding agent harness\./i;
const PI_DOCS_BLOCK_RE = /\n?<docs>\s*Pi documentation \([\s\S]*?<\/docs>\n?/g;
const PI_ENV_HINT_RE = /\bPI_\*(?=\s+environment variables)/g;

const DEFAULT_GLOBAL_SKILLS_BUDGET = Object.freeze({
  maxGlobalSkills: 8,
  maxGlobalSkillsChars: 2000,
  maxGlobalSkillDescChars: 100
});

const GLOBAL_SKILL_PATH_RE =
  /(?:^|\/)(?:\.agents|\.equaxis(?:\/agent)?|\.pi\/agent|\.claude|\.codex|\.gemini)\/skills\//i;

function unescapeXmlText(text) {
  return String(text ?? "")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function escapeXmlText(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizePathSlashes(rawPath) {
  return String(rawPath ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function extractCwdFromPrompt(promptText, explicitCwd) {
  const candidate =
    typeof explicitCwd === "string" && explicitCwd.trim()
      ? explicitCwd.trim()
      : promptText.match(/<cwd>\s*([\s\S]*?)\s*<\/cwd>/i)?.[1] ?? "";
  return normalizePathSlashes(candidate);
}

function extractContextRelevanceTokens(promptText, normalizedCwd) {
  const tokens = new Set();
  const cwdBase = normalizedCwd ? normalizedCwd.split("/").pop() ?? "" : "";
  const projectContext = promptText.match(/<project_context>([\s\S]*?)<\/project_context>/i)?.[1] ?? "";
  const source = `${cwdBase} ${projectContext}`.toLowerCase();
  for (const token of source.match(/[a-z0-9_-]{3,}/g) ?? []) {
    tokens.add(token);
  }
  return tokens;
}

function isProjectLocalSkill(location, normalizedCwd) {
  const normLoc = normalizePathSlashes(unescapeXmlText(location));
  if (!normLoc) return false;
  if (normalizedCwd) {
    const normLocCmp = process.platform === "win32" ? normLoc.toLowerCase() : normLoc;
    const normCwdCmp = process.platform === "win32" ? normalizedCwd.toLowerCase() : normalizedCwd;
    if (normLocCmp === normCwdCmp || normLocCmp.startsWith(`${normCwdCmp}/`)) {
      return true;
    }
    return false;
  }
  return !GLOBAL_SKILL_PATH_RE.test(normLoc);
}

/**
 * 在不超过字符上限的前提下优先按单词与标点边界截断摘要文本，避免切出半截英文单词。
 */
export function truncateAtWordBoundary(text, maxChars) {
  const raw = String(text ?? "");
  const cap = Number.isFinite(Number(maxChars)) ? Math.max(1, Number(maxChars)) : 100;
  if (raw.length <= cap) return raw;
  const limit = Math.max(1, cap - 3);
  const slice = raw.slice(0, limit);
  if (/[A-Za-z0-9_]$/.test(slice) && /^[A-Za-z0-9_]/.test(raw.slice(limit))) {
    const boundary = slice
      .replace(/[A-Za-z0-9_]+$/, "")
      .trimEnd()
      .replace(/[,;:\-—/("'“‘]+$/, "")
      .trimEnd();
    if (boundary.length >= Math.floor(limit * 0.45)) {
      return `${boundary}...`;
    }
  }
  const cleaned = slice.trimEnd().replace(/[,;:\-—/("'“‘]+$/, "").trimEnd();
  return `${cleaned || slice.trimEnd()}...`;
}

function renderCompactedSkillBlock(skill, maxDescChars) {
  const cleanName = unescapeXmlText(skill.name);
  const rawDesc = unescapeXmlText(skill.description).replace(/\s+/g, " ").trim();
  const compactDesc = truncateAtWordBoundary(rawDesc, maxDescChars);
  const cleanLoc = unescapeXmlText(skill.location);
  return [
    "  <skill>",
    `    <name>${escapeXmlText(cleanName)}</name>`,
    `    <description>${escapeXmlText(compactDesc)}</description>`,
    `    <location>${escapeXmlText(cleanLoc)}</location>`,
    "  </skill>"
  ].join("\n");
}

function parseSkillEntries(availableSkillsInner) {
  const entries = [];
  const skillRe = /<skill>([\s\S]*?)<\/skill>/g;
  let match;
  while ((match = skillRe.exec(availableSkillsInner)) !== null) {
    const rawBlock = `  <skill>${match[1]}</skill>`;
    const name = match[1].match(/<name>([\s\S]*?)<\/name>/)?.[1]?.trim() ?? "";
    const description = match[1].match(/<description>([\s\S]*?)<\/description>/)?.[1]?.trim() ?? "";
    const location = match[1].match(/<location>([\s\S]*?)<\/location>/)?.[1]?.trim() ?? "";
    entries.push({ rawBlock, name, description, location });
  }
  return entries;
}

function scoreGlobalSkill(skill, contextTokens) {
  if (contextTokens.size === 0) return 0;
  const hay = `${unescapeXmlText(skill.name)} ${unescapeXmlText(skill.description)}`.toLowerCase();
  let score = 0;
  for (const tok of contextTokens) {
    if (hay.includes(tok)) score += 1;
  }
  return score;
}

function resolveGlobalSkillsPolicy(options = {}) {
  const rawPolicy = String(options.globalSkillsPolicy ?? process.env.EQUAXIS_GLOBAL_SKILLS ?? "budget")
    .trim()
    .toLowerCase();
  if (rawPolicy === "off" || rawPolicy === "full" || rawPolicy === "budget") {
    return rawPolicy;
  }
  return "budget";
}

/**
 * 在保留 `<skills>` 之前固定前缀逐字节不变的前提下，按策略确定性裁剪冷启动全局 Skill 注入体积。
 * 项目内 Skill（位于 `<cwd>` 下）始终完整保留；全局 Skill 按静态上下文相关性与预算上限截断。
 *
 * @param {string} promptText
 * @param {{
 *   cwd?: string;
 *   globalSkillsPolicy?: "budget" | "off" | "full";
 *   maxGlobalSkills?: number;
 *   maxGlobalSkillsChars?: number;
 *   maxGlobalSkillDescChars?: number;
 *   maxContextTokens?: number;
 * }} [options]
 * @returns {string}
 */
export function compactColdStartSkillsSection(promptText, options = {}) {
  if (typeof promptText !== "string" || !promptText.includes("<available_skills>")) {
    return typeof promptText === "string" ? promptText : "";
  }
  const policy = resolveGlobalSkillsPolicy(options);
  if (policy === "full") {
    return promptText;
  }

  const normalizedCwd = extractCwdFromPrompt(promptText, options.cwd);
  const contextTokens = extractContextRelevanceTokens(promptText, normalizedCwd);
  const rawTokenBudget = Number(options.maxContextTokens);
  const hasTokenBudget = Number.isFinite(rawTokenBudget) && rawTokenBudget > 0;
  const maxGlobalSkills = Number.isFinite(options.maxGlobalSkills)
    ? Math.max(0, Number(options.maxGlobalSkills))
    : hasTokenBudget
      ? Math.min(20, Math.max(4, Math.round(rawTokenBudget / 350)))
      : DEFAULT_GLOBAL_SKILLS_BUDGET.maxGlobalSkills;
  const maxGlobalSkillsChars = Number.isFinite(options.maxGlobalSkillsChars)
    ? Math.max(0, Number(options.maxGlobalSkillsChars))
    : hasTokenBudget
      ? Math.min(6000, Math.max(800, Math.round(rawTokenBudget * 0.75)))
      : DEFAULT_GLOBAL_SKILLS_BUDGET.maxGlobalSkillsChars;
  const maxDescChars = Number.isFinite(options.maxGlobalSkillDescChars)
    ? Math.max(20, Number(options.maxGlobalSkillDescChars))
    : DEFAULT_GLOBAL_SKILLS_BUDGET.maxGlobalSkillDescChars;

  const transformAvailableSkills = (blockText) => {
    const availMatch = blockText.match(/<available_skills>([\s\S]*?)<\/available_skills>/);
    if (!availMatch) return { text: blockText, empty: false };
    const entries = parseSkillEntries(availMatch[1]);
    if (entries.length === 0) return { text: blockText, empty: false };

    const projectEntries = [];
    const globalEntries = [];
    for (const entry of entries) {
      if (isProjectLocalSkill(entry.location, normalizedCwd)) {
        projectEntries.push(entry);
      } else {
        globalEntries.push(entry);
      }
    }
    if (globalEntries.length === 0) {
      return { text: blockText, empty: false };
    }

    const keptGlobalBlocks = [];
    const omittedNames = [];
    let omittedCount = 0;
    if (policy === "off" || maxGlobalSkills === 0 || maxGlobalSkillsChars === 0) {
      omittedCount = globalEntries.length;
      if (policy !== "off") {
        for (const item of globalEntries) {
          const cleanName = unescapeXmlText(item.name);
          if (cleanName) omittedNames.push(cleanName);
        }
      }
    } else {
      const totalRawGlobalChars = globalEntries.reduce((sum, item) => sum + item.rawBlock.length + 1, 0);
      if (globalEntries.length <= maxGlobalSkills && totalRawGlobalChars <= maxGlobalSkillsChars) {
        for (const item of globalEntries) {
          keptGlobalBlocks.push(item.rawBlock);
        }
      } else {
        const ranked = globalEntries
          .map((item, idx) => ({ item, idx, score: scoreGlobalSkill(item, contextTokens) }))
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            const nameCmp = a.item.name.localeCompare(b.item.name);
            return nameCmp !== 0 ? nameCmp : a.idx - b.idx;
          });
        let usedChars = 0;
        for (const { item } of ranked) {
          const pushOmitted = () => {
            omittedCount += 1;
            const cleanName = unescapeXmlText(item.name);
            if (cleanName) omittedNames.push(cleanName);
          };
          if (keptGlobalBlocks.length >= maxGlobalSkills) {
            pushOmitted();
            continue;
          }
          const block = renderCompactedSkillBlock(item, maxDescChars);
          if (usedChars + block.length + 1 > maxGlobalSkillsChars) {
            pushOmitted();
            continue;
          }
          keptGlobalBlocks.push(block);
          usedChars += block.length + 1;
        }
      }
    }

    if (projectEntries.length === 0 && keptGlobalBlocks.length === 0) {
      return { text: "", empty: true };
    }

    const innerBlocks = [
      ...projectEntries.map((item) => item.rawBlock),
      ...keptGlobalBlocks
    ];
    if (omittedCount > 0) {
      if (policy === "off" || omittedNames.length === 0) {
        innerBlocks.push(
          `  <omitted_global_skills count="${omittedCount}" policy="${policy}">Global skills outside workspace omitted for cold-start context budget; inspect skill files only if directly relevant.</omitted_global_skills>`
        );
      } else {
        const sortedNames = [...omittedNames].sort((a, b) => a.localeCompare(b));
        innerBlocks.push(
          `  <omitted_global_skills count="${omittedCount}" policy="${policy}">Additional global skills (descriptions omitted for cold-start budget; use skill_search when relevant): ${escapeXmlText(sortedNames.join(", "))}</omitted_global_skills>`
        );
      }
    }
    const replacement = `<available_skills>\n${innerBlocks.join("\n")}\n</available_skills>`;
    return {
      text: blockText.replace(/<available_skills>[\s\S]*?<\/available_skills>/, replacement),
      empty: false
    };
  };

  if (/<skills>[\s\S]*?<\/skills>/.test(promptText)) {
    const replaced = promptText.replace(/\n?<skills>([\s\S]*?)<\/skills>\n?/, (fullMatch) => {
      const innerResult = transformAvailableSkills(fullMatch);
      return innerResult.empty ? "\n\n" : innerResult.text;
    });
    return replaced.replace(/\n{3,}/g, "\n\n").trim();
  }

  return transformAvailableSkills(promptText).text;
}

/**
 * 解析提示词或显式选项中实际声明的 active / deferred 工具集合。
 *
 * @param {string} promptText
 * @param {{ activeTools?: Iterable<string>; deferredTools?: Iterable<string>; availableTools?: Iterable<string> }} [options]
 * @returns {Set<string>}
 */
export function resolvePromptToolNames(promptText, options = {}) {
  const names = new Set();
  for (const list of [options.activeTools, options.deferredTools, options.availableTools]) {
    if (!list) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        names.add(item.trim());
      }
    }
  }

  const text = typeof promptText === "string" ? promptText : "";
  const toolsTagMatch = text.match(/<tools>([\s\S]*?)<\/tools>/i);
  const availMatch = text.match(/Available tools:\s*\n([\s\S]*?)(?:\n\n|\nIn addition to|\nGuidelines:|\n<\/tools>|$)/i);
  for (const snippet of [toolsTagMatch?.[1], availMatch?.[1]]) {
    if (!snippet) continue;
    for (const m of snippet.matchAll(/^\s*-\s*([a-z][a-z0-9_]*)(?=\s*(?::|$))/gm)) {
      names.add(m[1]);
    }
  }

  for (const m of text.matchAll(/(?:Specialty|Deferred) tools\s*\(([^)]+)\)/gi)) {
    for (const rawPart of m[1].split(/[,/]/)) {
      const token = rawPart.trim();
      if (/^[a-z][a-z0-9_]*$/.test(token)) {
        names.add(token);
      }
    }
  }
  return names;
}

/**
 * 去除系统提示词中上游默认 Pi 品牌前缀与 Pi documentation 文档段，
 * 完整保留工具声明、规则、项目上下文与工作目录等片段。
 */
export function stripPiBranding(basePrompt) {
  if (typeof basePrompt !== "string" || basePrompt.length === 0) {
    return "";
  }
  const preambleReplaced = basePrompt
    .replace(PI_PREAMBLE_RE, "You are Equaxis, an expert coding assistant.")
    .replace(PI_ENV_HINT_RE, "EQUAXIS_*");
  const withoutPiDocs = preambleReplaced.replace(PI_DOCS_BLOCK_RE, "\n");
  if (withoutPiDocs !== preambleReplaced) {
    return withoutPiDocs.replace(/\n{3,}/g, "\n\n").trim();
  }
  return preambleReplaced;
}

/**
 * 构建带 Equaxis 身份声明、按真实可用工具条件裁剪的指令及冷启动 Skill 预算的系统提示词。
 *
 * @param {string} basePrompt
 * @param {{
 *   includeControls?: boolean;
 *   cwd?: string;
 *   activeTools?: Iterable<string>;
 *   deferredTools?: Iterable<string>;
 *   availableTools?: Iterable<string>;
 *   globalSkillsPolicy?: "budget" | "off" | "full";
 *   maxGlobalSkills?: number;
 *   maxGlobalSkillsChars?: number;
 *   maxGlobalSkillDescChars?: number;
 *   maxContextTokens?: number;
 * }} [options]
 * @returns {string}
 */
export function buildEquaxisSystemPrompt(
  basePrompt,
  {
    includeControls = true,
    cwd,
    activeTools,
    deferredTools,
    availableTools,
    globalSkillsPolicy,
    maxGlobalSkills,
    maxGlobalSkillsChars,
    maxGlobalSkillDescChars,
    maxContextTokens
  } = {}
) {
  const raw = typeof basePrompt === "string" ? basePrompt : "";
  const sanitized = stripPiBranding(raw);
  const compacted = compactColdStartSkillsSection(sanitized, {
    cwd,
    globalSkillsPolicy,
    maxGlobalSkills,
    maxGlobalSkillsChars,
    maxGlobalSkillDescChars,
    maxContextTokens
  });
  if (!includeControls) {
    return compacted;
  }

  const toolNames = resolvePromptToolNames(compacted, {
    activeTools,
    deferredTools,
    availableTools
  });
  const conditionalLines = [];
  if (toolNames.has("tool_search") && !/call\s+tool_search\b/i.test(compacted)) {
    conditionalLines.push(EQUAXIS_TOOL_CONTROL_LINES.tool_search);
  }
  if (
    toolNames.has("tool_schedule") &&
    !/\btool_schedule\b[\s\S]{0,80}dependenc/i.test(compacted)
  ) {
    conditionalLines.push(EQUAXIS_TOOL_CONTROL_LINES.tool_schedule);
  }

  const baseControls = EQUAXIS_IDENTITY_AND_CONTROLS.trimStart();
  const controls =
    conditionalLines.length > 0
      ? baseControls.replace(
          "</equaxis_controls>",
          `${conditionalLines.join("\n")}\n</equaxis_controls>`
        )
      : baseControls;

  if (compacted.trim().length === 0) {
    return controls;
  }
  return `${compacted.replace(/\s+$/, "")}\n\n${controls}`;
}
