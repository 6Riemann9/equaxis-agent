import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartText, isBeforeAgentStartUserRun, stripEquaxisControlBlocks } from "../../src/pi-event-utils.mjs";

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
    regex: "\\b(ultrawork|ulw)\\b",
    inject: "Mode: ULTRAWORK. Work autonomously through the full task before reporting; batch related steps; do not stop for confirmation on low-risk steps.",
    description: "Autonomous deep-work mode"
  },
  {
    regex: "\\b(quick|fast|brief)\\b",
    inject: "Mode: QUICK. Prefer the smallest correct change; skip elaborate planning and verbose reporting.",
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
    const last = ctx?.sessionManager?.getBranch?.().slice().reverse().find((e) => e.type === "custom" && e.customType === "equaxis-staged");
    stagedMode = last?.type === "custom" ? (last.data as { enabled?: boolean }).enabled : undefined;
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
    if (!compiled.length || !isBeforeAgentStartUserRun(event)) return;
    const prompt = stripEquaxisControlBlocks(beforeAgentStartText(event)).slice(0, 20000); // bound regex work
    const hits = compiled.filter(({ regex, inject }) => inject === staged.inject ? (stagedMode ?? regex.test(prompt)) : regex.test(prompt));
    if (stagedMode && !hits.some(h => h.inject === staged.inject)) hits.push({ regex: /./, inject: staged.inject });
    if (!hits.length) return;
    const blocks = hits.map(({ inject }) => inject).join("\n");
    trace(ctx, "intent_gate_injected", { hits: hits.length, promptChars: prompt.length });
    // 将每轮意图模式指令挂载为动态消息而非重写 systemPrompt，保护供应商 KV Prefix Cache 稳定前缀
    return {
      message: {
        customType: "equaxis-intent-gate",
        content: blocks,
        display: false,
        details: { hits: hits.length }
      }
    };
  });
}
