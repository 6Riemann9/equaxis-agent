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
// 仅保留用户显式下达的工作流模式词；移除会误导模型的通用关键词/后缀正则（如 .csv/报告/调研），把复杂度与工具选择交还模型与真实文件 JIT 感知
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
