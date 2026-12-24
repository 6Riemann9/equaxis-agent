import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import {
  buildBeforeAgentStartMessageResult,
  extractBeforeAgentStartUserPrompt,
  findLatestBranchCustomEntry
} from "../../src/pi-kernel-adapter.mjs";

/**
 * IntentGate — lightweight regex keyword → mode-instruction injection
 * (oh-my-opencode inspiration: IntentGate injects mode directives on
 * keyword hits; non-semantic, zero model cost).
 *
 * When the user's prompt matches a configured regex, the matching mode
 * instruction is appended to the system prompt for that agent run.
 * Purely declarative: patterns are regexes, injections are plain text.
 * A miss is harmless; a hit only adds context.
 */

interface IntentPattern {
  regex: string;
  inject: string;
  description?: string;
}

interface IntentGateConfig {
  enabled: boolean;
  patterns: IntentPattern[];
}

const staged = {
  regex: "\\b(staged|pilot|sample[- ]?first|trial[- ]?edit)\\b|先试改|先改一个|样板确认|分阶段确认|小步确认",
  inject: "STAGED. Compare at most two approaches in three lines or edit one representative sample file and show its diff. Before widening scope, ask_user to choose continue, adjust sample, or roll back and stop.",
  description: "Sample first"
};
const DEFAULT_PATTERNS: IntentPattern[] = [
  staged,
  {
    regex: "\\b(ultrawork|ulw|mega\\s+cooking)\\b",
    inject: "Mode: ULTRAWORK. Work autonomously through the full task before reporting; batch related steps; verify concrete evidence before concluding; do not stop for confirmation on low-risk steps.",
    description: "Autonomous deep-work mode"
  },
  {
    regex: "^\\s*(?:quick|fast|brief)\\b|\\b(?:quick\\s+fix|brief\\s+answer|keep\\s+it\\s+brief)\\b|简短回答|一句话总结",
    inject: "Mode: QUICK. Prefer the most concise direct answer or smallest correct change; skip elaborate planning and verbose reporting.",
    description: "Brevity mode"
  },
  {
    regex: "\\b(deep\\s+research|literature\\s+review|competitive\\s+analysis|market\\s+research|fact[- ]?check)\\b|深度调研|竞品分析|行业研究|文献综述|资料调研|交叉核证",
    inject: "Domain: DEEP RESEARCH. Cross-check multiple primary sources (use web_search/web_crawl, wiki_search, or researcher subagents when appropriate), separate verified facts from inferences, cite exact URLs or file paths, and structure output as an executive-ready brief.",
    description: "Deep research and citation synthesis"
  },
  {
    regex: "\\b(write\\s+(?:a\\s+)?(?:report|proposal|prd|rfc|memo|article|essay|whitepaper|outline)|draft\\s+(?:a\\s+)?(?:doc|report|spec))\\b|写一份?(?:报告|方案|文档|文章|PRD|计划书|总结|简报|大纲)|撰写(?:报告|方案|文档|文章)",
    inject: "Domain: STRUCTURED WRITING. Tailor tone and depth to the target audience, open with clear thesis/conclusions, organize into scannable sections with concrete specifics instead of filler, and save or present a ready-to-use deliverable.",
    description: "Structured writing and deliverable drafting"
  },
  {
    regex: "\\.(?:csv|tsv|xlsx|docx|pptx|pdf)\\b|\\b(?:spreadsheet|excel|pivot|aggregate|csv\\s+analysis|pdf\\s+extract|data\\s+analysis)\\b|分析(?:表格|数据|报表|财报|CSV|Excel|PDF)|统计(?:数据|分布|指标)|解析(?:PDF|Word|Excel|PPT)",
    inject: "Domain: DATA & DOCUMENT ANALYSIS. Prefer tool_search -> document_inspect / document_query for CSV/TSV/XLSX/DOCX/PPTX/PDF instead of dumping raw files into context; state exact row counts, definitions, and observed calculations.",
    description: "Office document and tabular data analysis"
  },
  {
    regex: "\\b(self[- ]?improv|recursive\\s+self|rsi\\b|friction\\s+audit|refine\\s+proposal)\\b|人机协同\\s*rsi|自我(?:优化|进化|改进)|摩擦(?:分析|巡检)|改进提案|复盘优化",
    inject: "Domain: HUMAN-IN-THE-LOOP RSI. Inspect concrete telemetry/memory evidence via tool_search -> rsi_scan first; draft concrete, reversible, evidence-backed proposals via refine_propose for human approval rather than silently mutating rules or bypassing review.",
    description: "Human-in-the-loop RSI co-evolution"
  },
  {
    regex: "\\b(long[- ]?horizon|lifetime\\s+goal|milestone\\s+plan)\\b|长期目标|跨天推进|阶段里程碑",
    inject: "Domain: LONG-HORIZON GOAL. Check or update durable project state via tool_search -> goal_status / goal_manage and track active milestones in todo_write with verifiable completion criteria.",
    description: "Long-horizon goal coordination"
  }
];

export default function equaxisIntentGate(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "intent-gate", pi });

  function compilePatterns(cfg: IntentGateConfig | undefined): Array<{ regex: RegExp; inject: string }> {
    return (cfg?.patterns?.length ? cfg.patterns : DEFAULT_PATTERNS)
      .filter((pattern) => cfg?.enabled !== false && pattern?.regex && pattern?.inject)
      // Bounded: regex length cap plus prompt-length cap keep pathological
      // user patterns (catastrophic backtracking) from stalling a turn.
      .filter((pattern) => pattern.regex.length <= 512 && pattern.inject.length <= 2000)
      .map((pattern) => {
        try {
          return { regex: new RegExp(pattern.regex, "i"), inject: pattern.inject };
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { regex: RegExp; inject: string } => entry !== null);
  }

  let compiled = compilePatterns(services.config.intentGate as IntentGateConfig | undefined);

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  let stagedMode: boolean | undefined;
  function syncStagedFromBranch(ctx?: Pick<ExtensionContext, "sessionManager">): void {
    const last = findLatestBranchCustomEntry<{ enabled?: boolean }>(ctx, "equaxis-staged");
    stagedMode = last?.data?.enabled;
  }

  if (typeof pi.registerCommand === "function") pi.registerCommand("staged", {
    description: "Confirm a sample before broad changes [on|off|status]",
    async handler(args, ctx) {
      const action = args.trim().toLowerCase();
      if (action === "on" || action === "off") {
        stagedMode = action === "on";
        pi.appendEntry?.("equaxis-staged", { enabled: stagedMode });
      }
      ctx.ui.notify("Staged " + (stagedMode === undefined ? "auto" : stagedMode ? "on" : "off"), "info");
    }
  });
  pi.on("session_start", (_event, ctx) => {
    syncStagedFromBranch(ctx);
    if (ctx?.cwd) {
      services.configure(ctx.cwd);
      compiled = compilePatterns(services.config.intentGate as IntentGateConfig | undefined);
    }
  });
  pi.on("session_tree", (_event, ctx) => {
    syncStagedFromBranch(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!compiled.length) return;
    const { isUserRun, text: prompt } = extractBeforeAgentStartUserPrompt(event, { maxChars: 20000 });
    if (!isUserRun) return;
    const hits = compiled.filter(({ regex, inject }) => inject === staged.inject ? (stagedMode ?? regex.test(prompt)) : regex.test(prompt));
    if (stagedMode && !hits.some(h => h.inject === staged.inject)) hits.push({ regex: /./, inject: staged.inject });
    if (!hits.length) return;
    const blocks = hits.map(({ inject }) => inject).join("\n");
    trace(ctx, "intent_gate_injected", { hits: hits.length, promptChars: prompt.length });
    // 通过 Pi 防腐适配层构造隐式动态消息，绝不返回旧版 { systemPrompt } 击穿 KV Prefix Cache
    return buildBeforeAgentStartMessageResult("equaxis-intent-gate", blocks, { hits: hits.length });
  });
}
